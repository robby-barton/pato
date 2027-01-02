import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDiscussion,
  type Discussion,
  getDiscussion,
  listDiscussions,
  updateDiscussion,
} from "../src/discussions/store.ts";
import { PiAdapter } from "../src/engine/adapters/pi.ts";
import type { AgentAdapter } from "../src/engine/adapters/types.ts";
import { runGit } from "../src/engine/git.ts";
import { createInitialState, readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import type { PushNotificationPayload } from "../src/ui/push.ts";
import { startUiServer, type UiServerHandle } from "../src/ui/server.ts";

const RUN_ID = "20270101-101010-add-widgets";

let tmp: string;
let repo: string;
let dir: string;
let runsRoot: string;
/** While this file is missing, a `GATED` turn stays in flight. */
let gate: string;
/** Shell script that stands in for the next Pi process. */
let piScript: string;
let piArgs: string[][];
let pushed: PushNotificationPayload[];
let handles: UiServerHandle[];
let streams: AbortController;

const line = (value: object) => `echo '${JSON.stringify(value)}'`;

const delta = (text: string) =>
  line({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } });

const REPLY = `cat >/dev/null; ${delta("Cache widgets.")}`;
const HANG = `cat >/dev/null; ${delta("Partial.")}; exec sleep 30`;

const gated = () =>
  [
    "cat >/dev/null",
    delta("Reading."),
    line({
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "read",
      args: { path: "src/widget.ts" },
    }),
    line({ type: "tool_execution_end", toolCallId: "call-1", isError: false }),
    `while [ ! -f '${gate}' ]; do sleep 0.02; done`,
  ].join("; ");

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "pato-ui-discussions-server-")));
  repo = join(tmp, "roots", "widget-repo");
  dir = join(tmp, "discussions");
  runsRoot = join(tmp, "runs");
  gate = join(tmp, "gate");
  mkdirSync(repo, { recursive: true });
  for (const args of [
    ["init", "-b", "trunk"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "init"],
  ]) {
    expect((await runGit(args, repo)).exitCode).toBe(0);
  }
  writeFileSync(join(tmp, "config.yaml"), "roles:\n  planner:\n    model: test/planner-model\n");
  piScript = REPLY;
  piArgs = [];
  pushed = [];
  handles = [];
  streams = new AbortController();
});

afterEach(async () => {
  streams.abort();
  for (const handle of handles) handle.stop();
  // Stopping aborts the turns in the background.
  await waitFor(() => listDiscussions(dir, {}).every(({ status }) => status !== "running"));
  rmSync(tmp, { recursive: true, force: true });
});

async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

const cannedSynthesis: AgentAdapter = {
  name: "fake",
  async run({ prompt }) {
    const revise = prompt.includes("Revise Plan");
    const rawOutput = revise ? "Split task two." : "# Widget plan\n\n## Goal\nCache.";
    return { rawOutput, exitCode: 0, timedOut: false };
  },
};

function start(synthesizeAdapter: AgentAdapter = cannedSynthesis): UiServerHandle {
  const handle = startUiServer({
    port: 0,
    host: "127.0.0.1",
    runsDir: runsRoot,
    cwd: tmp,
    globalConfigPath: join(tmp, "config.yaml"),
    discussionsDir: dir,
    discussions: {
      spawnPi: (args, options) => {
        piArgs.push(args);
        return spawn("sh", ["-c", piScript], options);
      },
      synthesizeAdapter,
      repoRoots: [join(tmp, "roots")],
      hardKillGraceMs: 200,
    },
    actions: { plan: async () => ({}) as never },
    push: {
      vapidPath: join(tmp, "push-vapid.json"),
      subscriptionsPath: join(tmp, "push-subscriptions.json"),
      sendNotification: async (_subscription, payload) => {
        pushed.push(JSON.parse(payload));
      },
    },
  });
  handles.push(handle);
  return handle;
}

interface ApiResponse {
  status: number;
  // biome-ignore lint/suspicious/noExplicitAny: assertions check the response shapes.
  body: any;
}

/** A `body` is sent as JSON; without one no `Content-Type` header is set. */
async function api(
  handle: UiServerHandle,
  method: string,
  path: string,
  body?: object,
): Promise<ApiResponse> {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    ...(body ? { headers: { "Content-Type": "application/json" } } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function createRepoDiscussion(handle: UiServerHandle, extra: object = {}) {
  const body = { scope: "repo", repoPath: repo, ...extra };
  const res = await api(handle, "POST", "/api/discussions", body);
  expect(res.status).toBe(201);
  return res.body as Discussion;
}

const waitForIdle = (id: string) => waitFor(() => getDiscussion(dir, id)?.status === "idle");

function writeRun(): void {
  const runDir = join(runsRoot, RUN_ID);
  mkdirSync(runDir, { recursive: true });
  const branches = { base_branch: "trunk", feature_branch: `feat/${RUN_ID}` };
  writeStateAtomic(
    join(runDir, "state.json"),
    createInitialState({
      run_id: RUN_ID,
      ...branches,
      repos: { default: { path: repo, ...branches } },
      tasks: [],
    }),
  );
}

interface SseEvent {
  event: string;
  // biome-ignore lint/suspicious/noExplicitAny: assertions check the payload shapes.
  data: any;
}

/** Subscribes to `/api/events`, resolving once the server has registered the stream. */
async function openEvents(handle: UiServerHandle, query = "") {
  const res = await fetch(`${handle.url}/api/events${query}`, { signal: streams.signal });
  expect(res.status).toBe(200);
  const events: SseEvent[] = [];
  const read = async () => {
    const decoder = new TextDecoder();
    let pending = "";
    for await (const chunk of res.body!) {
      const frames = (pending + decoder.decode(chunk, { stream: true })).split("\n\n");
      pending = frames.pop()!;
      for (const frame of frames) {
        const match = /^event: (.+)\ndata: (.+)$/.exec(frame);
        if (match) events.push({ event: match[1]!, data: JSON.parse(match[2]!) });
      }
    }
  };
  // Reading ends with an error when the test aborts the stream.
  read().catch(() => {});
  await waitFor(() => events.some(({ event }) => event === "connected"));
  const discussionEvents = () => events.filter(({ event }) => event.startsWith("discussion."));
  const has = (name: string) => events.some(({ event }) => event === name);
  return { discussionEvents, has };
}

describe("discussion CRUD routes", () => {
  test("creates repo and run discussions with and without an initial message", async () => {
    writeRun();
    const handle = start();

    const plain = await createRepoDiscussion(handle, { title: "Caching" });
    expect(plain).toMatchObject({
      scope: "repo",
      repoPath: repo,
      title: "Caching",
      status: "idle",
      messages: [],
    });
    const run = await api(handle, "POST", "/api/discussions", { scope: "run", runId: RUN_ID });
    expect(run.status).toBe(201);
    expect(run.body).toMatchObject({ runId: RUN_ID, repoPath: repo, status: "idle" });
    expect(piArgs).toEqual([]);

    const repoAsked = await createRepoDiscussion(handle, { initialMessage: "How to cache?" });
    const runAsked = await api(handle, "POST", "/api/discussions", {
      scope: "run",
      runId: RUN_ID,
      initialMessage: "Why did it fail?",
    });
    expect(runAsked.status).toBe(201);
    for (const [discussion, question] of [
      [repoAsked, "How to cache?"],
      [runAsked.body as Discussion, "Why did it fail?"],
    ] as const) {
      expect(discussion).toMatchObject({ title: question, status: "running" });
      await waitForIdle(discussion.id);
      const stored = await api(handle, "GET", `/api/discussions/${discussion.id}`);
      expect(stored.status).toBe(200);
      expect(stored.body.spawnedRunIds).toEqual([]);
      expect(stored.body.messages).toMatchObject([
        { role: "user", content: question },
        { role: "assistant", content: "Cache widgets." },
      ]);
    }
  });

  test("lists newest first with filters and renames with PATCH", async () => {
    writeRun();
    const handle = start();
    const first = await createRepoDiscussion(handle, { title: "first" });
    await Bun.sleep(5);
    const second = (await api(handle, "POST", "/api/discussions", { scope: "run", runId: RUN_ID }))
      .body;
    await Bun.sleep(5);
    const renamed = await api(handle, "PATCH", `/api/discussions/${first.id}`, {
      title: "first again",
    });
    expect([renamed.status, renamed.body.title]).toEqual([200, "first again"]);

    const ids = async (query: string) => {
      const res = await api(handle, "GET", `/api/discussions${query}`);
      expect(res.status).toBe(200);
      return res.body.discussions.map(({ id }: Discussion) => id);
    };
    expect(await ids("")).toEqual([first.id, second.id]);
    expect(await ids(`?repoPath=${encodeURIComponent(repo)}`)).toEqual([first.id, second.id]);
    expect(await ids(`?repoPath=${encodeURIComponent(tmp)}`)).toEqual([]);
    expect(await ids(`?runId=${RUN_ID}`)).toEqual([second.id]);
    expect(await ids("?scope=repo")).toEqual([first.id]);
    expect((await api(handle, "GET", "/api/discussions?scope=task")).status).toBe(400);
  });

  test("rejects bad methods, media types, bodies and unknown discussions", async () => {
    const handle = start();
    const { id } = await createRepoDiscussion(handle);
    const one = `/api/discussions/${id}`;

    for (const [method, path, allow] of [
      ["PUT", "/api/discussions", "GET, POST"],
      ["DELETE", "/api/discussions", "GET, POST"],
      ["POST", one, "GET, PATCH, DELETE"],
      ["GET", `${one}/messages`, "POST"],
      ["GET", `${one}/abort`, "POST"],
      ["DELETE", `${one}/synthesize`, "POST"],
    ] as const) {
      const res = await fetch(`${handle.url}${path}`, { method });
      expect([method, path, res.status, res.headers.get("allow")]).toEqual([
        method,
        path,
        405,
        allow,
      ]);
    }
    for (const [method, path] of [
      ["POST", "/api/discussions"],
      ["PATCH", one],
      ["POST", `${one}/messages`],
      ["POST", `${one}/abort`],
      ["POST", `${one}/synthesize`],
    ] as const) {
      expect([path, (await api(handle, method, path)).status]).toEqual([path, 415]);
    }
    for (const [method, path, body] of [
      ["GET", "/api/discussions/missing", undefined],
      ["PATCH", "/api/discussions/missing", { title: "x" }],
      ["DELETE", "/api/discussions/missing", undefined],
      ["POST", "/api/discussions/missing/messages", { content: "x" }],
      ["POST", "/api/discussions/missing/abort", {}],
      ["POST", "/api/discussions/missing/synthesize", { target: "plan" }],
      ["GET", `${one}/nope`, undefined],
      ["POST", `${one}/nope`, {}],
    ] as const) {
      expect([path, (await api(handle, method, path, body)).status]).toEqual([path, 404]);
    }
    expect((await api(handle, "POST", "/api/discussions", { scope: "repo" })).status).toBe(400);
    expect((await api(handle, "PATCH", one, { title: " " })).status).toBe(400);
    expect((await api(handle, "POST", `${one}/messages`, {})).status).toBe(400);
    expect((await api(handle, "GET", "/api/events?discussionId=-flag")).status).toBe(400);
  });
});

describe("discussion turns", () => {
  test("streams a turn over SSE, rejects a concurrent one and sends a push", async () => {
    const handle = start();
    const subscribed = await api(handle, "POST", "/api/push/subscribe", {
      endpoint: "https://push.example.com/send/phone",
      keys: { p256dh: "public", auth: "secret" },
    });
    expect(subscribed.status).toBe(201);
    const { id } = await createRepoDiscussion(handle, { title: "Widgets" });
    const other = await createRepoDiscussion(handle, { title: "Gadgets" });
    const all = await openEvents(handle);
    const filtered = await openEvents(handle, `?discussionId=${id}`);
    const otherOnly = await openEvents(handle, `?discussionId=${other.id}`);

    piScript = gated();
    const path = `/api/discussions/${id}/messages`;
    const sent = await api(handle, "POST", path, { content: "Where are widgets?" });
    expect(sent.status).toBe(202);
    expect(sent.body).toMatchObject({
      ok: true,
      discussion_id: id,
      status: "running",
      message: { role: "user", content: "Where are widgets?" },
    });

    // Delta and tool events arrive while the turn is still running.
    const toolEvents = () =>
      filtered.discussionEvents().filter(({ event }) => event === "discussion.tool");
    await waitFor(() => toolEvents().length === 2);
    expect(toolEvents().map(({ data }) => [data.tool.summary, data.tool.status])).toEqual([
      ["read src/widget.ts", "running"],
      ["read src/widget.ts", "done"],
    ]);
    expect(filtered.has("discussion.delta")).toBe(true);
    expect(filtered.has("discussion.done")).toBe(false);
    expect((await api(handle, "POST", path, { content: "again" })).status).toBe(409);
    const early = await api(handle, "POST", `/api/discussions/${id}/synthesize`, {
      target: "plan",
    });
    expect(early.status).toBe(409);
    expect(pushed).toEqual([]);

    writeFileSync(gate, "");
    for (const stream of [all, filtered]) {
      await waitFor(() => stream.discussionEvents().at(-1)?.data.discussion?.status === "idle");
      expect(stream.discussionEvents().map(({ event }) => event)).toEqual([
        "discussion.updated",
        "discussion.delta",
        "discussion.tool",
        "discussion.tool",
        "discussion.done",
        "discussion.updated",
      ]);
    }
    expect(otherOnly.discussionEvents()).toEqual([]);
    await waitFor(() => pushed.length === 1);
    expect(pushed[0]).toEqual({
      title: "Chat reply ready",
      body: "Widgets",
      url: `/#/chats/${id}`,
      tag: `pato-discussion-${id}`,
    });
    expect(piArgs[0]![piArgs[0]!.indexOf("--tools") + 1]).toBe("read,grep,find,ls");
  });

  test("aborts an in-flight turn", async () => {
    const handle = start();
    const { id } = await createRepoDiscussion(handle);
    const events = await openEvents(handle);
    piScript = HANG;
    await api(handle, "POST", `/api/discussions/${id}/messages`, { content: "Research" });
    await waitFor(() => events.has("discussion.delta"));

    const aborted = await api(handle, "POST", `/api/discussions/${id}/abort`, {});
    expect(aborted).toEqual({ status: 200, body: { ok: true, aborted: true } });
    const stored = getDiscussion(dir, id)!;
    expect(stored.status).toBe("idle");
    expect(stored.messages.at(-1)).toMatchObject({ role: "assistant", content: "Partial." });
    const again = await api(handle, "POST", `/api/discussions/${id}/abort`, {});
    expect(again.body).toEqual({ ok: true, aborted: false });
  });

  test("synthesizes a plan prompt and revision feedback", async () => {
    const handle = start();
    const { id } = await createRepoDiscussion(handle, { initialMessage: "Plan widgets" });
    await waitForIdle(id);
    const synthesize = (target: string) =>
      api(handle, "POST", `/api/discussions/${id}/synthesize`, { target });

    expect(await synthesize("plan")).toEqual({
      status: 200,
      body: { prompt: "# Widget plan\n\n## Goal\nCache.", title: "Widget plan" },
    });
    expect((await synthesize("revise")).body.prompt).toBe("Split task two.");
    expect((await synthesize("ship")).status).toBe(400);
  });

  test("deletes a running discussion without a Content-Type header", async () => {
    const handle = start();
    const { id } = await createRepoDiscussion(handle);
    const events = await openEvents(handle);
    piScript = HANG;
    await api(handle, "POST", `/api/discussions/${id}/messages`, { content: "Research" });
    await waitFor(() => events.has("discussion.delta"));
    writeFileSync(getDiscussion(dir, id)!.piSessionPath, "{}\n");

    const deleted = await api(handle, "DELETE", `/api/discussions/${id}`);
    expect(deleted).toEqual({ status: 200, body: { ok: true } });
    await waitFor(() => events.has("discussion.done"));
    expect(readdirSync(dir)).toEqual([]);
    expect((await api(handle, "GET", `/api/discussions/${id}`)).status).toBe(404);
  });

  test("aborts running turns when the server stops", async () => {
    const handle = start();
    piScript = HANG;
    const { id } = await createRepoDiscussion(handle, { initialMessage: "Research" });

    handle.stop();

    await waitForIdle(id);
    expect(getDiscussion(dir, id)!.lastError).toBeUndefined();
  });
});

/** A real Pi adapter around a shell script standing in for the `pi` executable. */
function fakePi(script: string): PiAdapter {
  const executable = join(tmp, "fake-pi");
  writeFileSync(executable, `#!/bin/sh\ncat > /dev/null\n${script}\n`);
  chmodSync(executable, 0o755);
  return new PiAdapter({ executable, hardKillGraceMs: 200 });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("synthesis streaming", () => {
  const thinking = line({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_start" },
  });

  const requestSynthesis = (
    handle: UiServerHandle,
    id: string,
    { body = { target: "plan" }, accept = "text/event-stream", signal = streams.signal } = {},
  ) =>
    fetch(`${handle.url}/api/discussions/${id}/synthesize`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: accept },
      body: JSON.stringify(body),
      signal,
    });

  const frames = (text: string): SseEvent[] =>
    text
      .split("\n\n")
      .filter(Boolean)
      .map((frame) => {
        const match = /^event: (.+)\ndata: (.+)$/.exec(frame)!;
        return { event: match[1]!, data: JSON.parse(match[2]!) };
      });

  /** A synthesis that writes some text and then hangs, with a child of its own. */
  async function hangingSynthesis() {
    const pidsFile = join(tmp, "pids");
    const handle = start(
      fakePi(`sleep 30 &\necho "$$ $!" > '${pidsFile}'\n${delta("Partial.")}\nwait`),
    );
    const { id } = await createRepoDiscussion(handle, { initialMessage: "Plan widgets" });
    await waitForIdle(id);
    const pids = () =>
      existsSync(pidsFile)
        ? readFileSync(pidsFile, "utf-8").trim().split(" ").filter(Boolean).map(Number)
        : [];
    const waitForExit = async () => {
      expect(pids()).toHaveLength(2);
      await waitFor(() => !pids().some(isAlive));
    };
    return { handle, id, pids, waitForExit };
  }

  /** Reads until the first delta frame, so the agent is known to be running. */
  async function readUntilDelta(res: Response): Promise<void> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: delta")) {
      const { done, value } = await reader.read();
      expect(done).toBe(false);
      text += decoder.decode(value, { stream: true });
    }
    reader.releaseLock();
  }

  test("streams status, delta and done frames when the client accepts SSE", async () => {
    const handle = start(fakePi([thinking, delta("# Cache"), delta(" widgets")].join("\n")));
    const { id } = await createRepoDiscussion(handle, { initialMessage: "Plan widgets" });
    await waitForIdle(id);

    const res = await requestSynthesis(handle, id, { accept: "Text/Event-Stream, */*" });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-cache");
    expect(frames(await res.text())).toEqual([
      { event: "status", data: { phase: "starting" } },
      { event: "status", data: { phase: "thinking" } },
      { event: "status", data: { phase: "writing" } },
      { event: "delta", data: { delta: "# Cache" } },
      { event: "delta", data: { delta: " widgets" } },
      { event: "done", data: { prompt: "# Cache widgets", title: "Cache widgets" } },
    ]);

    const json = await requestSynthesis(handle, id, { accept: "application/json" });
    expect(json.headers.get("content-type")).toStartWith("application/json");
    expect(await json.json()).toEqual({ prompt: "# Cache widgets", title: "Cache widgets" });
  });

  test("ends the stream with an error frame when synthesis fails", async () => {
    const failure = line({
      type: "message_end",
      message: { role: "assistant", content: "", stopReason: "error", errorMessage: "529 busy" },
    });
    const handle = start(fakePi(`${delta("Partial.")}\n${failure}`));
    const { id } = await createRepoDiscussion(handle, { initialMessage: "Plan widgets" });
    await waitForIdle(id);

    const res = await requestSynthesis(handle, id);

    expect(res.status).toBe(200);
    expect(frames(await res.text()).slice(-2)).toEqual([
      { event: "delta", data: { delta: "Partial." } },
      { event: "error", data: { error: "Synthesis failed: 529 busy" } },
    ]);
  });

  test("answers invalid requests with JSON errors even when SSE is accepted", async () => {
    const handle = start();
    const empty = await createRepoDiscussion(handle);
    const busy = await createRepoDiscussion(handle);
    piScript = HANG;
    await api(handle, "POST", `/api/discussions/${busy.id}/messages`, { content: "Research" });

    for (const [id, target, status] of [
      ["missing", "plan", 404],
      [busy.id, "plan", 409],
      [empty.id, "plan", 400],
      [empty.id, "ship", 400],
    ] as const) {
      const res = await requestSynthesis(handle, id, { body: { target } });
      expect(res.status).toBe(status);
      expect(res.headers.get("content-type")).toStartWith("application/json");
      expect(await res.json()).toEqual({ error: expect.any(String) });
    }
  });

  test("terminates the Pi process group when the client aborts a stream", async () => {
    const { handle, id, waitForExit } = await hangingSynthesis();
    const client = new AbortController();

    await readUntilDelta(await requestSynthesis(handle, id, { signal: client.signal }));
    client.abort();

    await waitForExit();
  });

  test("terminates the Pi process group when the client aborts a JSON request", async () => {
    const { handle, id, pids, waitForExit } = await hangingSynthesis();
    const client = new AbortController();

    const request = requestSynthesis(handle, id, {
      accept: "application/json",
      signal: client.signal,
    }).catch((err: Error) => err.name);
    await waitFor(() => pids().length === 2);
    client.abort();

    expect(await request).toBe("AbortError");
    await waitForExit();
  });

  test("terminates the Pi process group when the server stops", async () => {
    for (const accept of ["text/event-stream", "application/json"]) {
      rmSync(join(tmp, "pids"), { force: true });
      const { handle, id, pids, waitForExit } = await hangingSynthesis();

      const request = requestSynthesis(handle, id, { accept })
        .then((res) => res.text())
        .catch(() => {});
      await waitFor(() => pids().length === 2);
      handle.stop();

      await waitForExit();
      await request;
    }
  });
});

describe("general discussions", () => {
  test("serves the full lifecycle of a discussion without a repository", async () => {
    const handle = start();
    const repoScoped = await createRepoDiscussion(handle, { title: "Repo talk" });
    const events = await openEvents(handle);

    const created = await api(handle, "POST", "/api/discussions", {
      scope: "general",
      initialMessage: "What is a good cache?",
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      scope: "general",
      title: "What is a good cache?",
      status: "running",
    });
    expect(created.body).not.toHaveProperty("repoPath");
    expect(created.body).not.toHaveProperty("runId");
    const id = created.body.id as string;
    const one = `/api/discussions/${id}`;
    await waitForIdle(id);

    const sent = await api(handle, "POST", `${one}/messages`, { content: "And eviction?" });
    expect(sent.status).toBe(202);
    await waitForIdle(id);
    expect(piArgs).toHaveLength(2);
    for (const args of piArgs) {
      expect(args).toContain("--no-tools");
      expect(args).not.toContain("--tools");
    }
    const turn = [
      "discussion.updated",
      "discussion.delta",
      "discussion.done",
      "discussion.updated",
    ];
    await waitFor(() => events.discussionEvents().length === 2 * turn.length);
    expect(events.discussionEvents().map(({ event }) => event)).toEqual([...turn, ...turn]);
    expect(events.discussionEvents().every(({ data }) => data.discussionId === id)).toBe(true);

    const listed = await api(handle, "GET", "/api/discussions?scope=general");
    expect(listed.status).toBe(200);
    expect(listed.body.discussions.map((entry: Discussion) => entry.id)).toEqual([id]);
    const repoListed = await api(handle, "GET", "/api/discussions?scope=repo");
    expect(repoListed.body.discussions.map((entry: Discussion) => entry.id)).toEqual([
      repoScoped.id,
    ]);

    const renamed = await api(handle, "PATCH", one, { title: "Cache design" });
    expect([renamed.status, renamed.body.title]).toEqual([200, "Cache design"]);

    expect(await api(handle, "POST", `${one}/synthesize`, { target: "plan" })).toEqual({
      status: 200,
      body: { prompt: "# Widget plan\n\n## Goal\nCache.", title: "Widget plan" },
    });

    const planned = await api(handle, "POST", "/api/runs/plan", {
      prompt: "Add a cache",
      repo,
      autoApprove: false,
      discussionId: id,
    });
    expect(planned.status).toBe(202);
    const runId = planned.body.run_id as string;
    expect(readStateFile(join(runsRoot, runId, "state.json")).discussion_id).toBe(id);
    expect((await api(handle, "GET", one)).body.spawnedRunIds).toEqual([runId]);

    expect(await api(handle, "DELETE", one)).toEqual({ status: 200, body: { ok: true } });
    expect((await api(handle, "GET", one)).status).toBe(404);
  });

  test("rejects a repoPath, a runId and an unknown scope filter", async () => {
    writeRun();
    const handle = start();

    for (const [field, value] of [
      ["repoPath", repo],
      ["runId", RUN_ID],
    ] as const) {
      const body = { scope: "general", [field]: value };
      const res = await api(handle, "POST", "/api/discussions", body);
      expect(res.status).toBe(400);
      expect(res.body.error).toContain(`${field}: Not allowed when scope is "general"`);
    }
    expect(existsSync(dir)).toBe(false);
    const filtered = await api(handle, "GET", "/api/discussions?scope=global");
    expect(filtered).toEqual({
      status: 400,
      body: { error: 'scope must be "general", "repo", or "run"' },
    });
  });
});

describe("server wiring", () => {
  test("links a planned run to its discussion", async () => {
    const handle = start();
    const { id } = await createRepoDiscussion(handle);
    const events = await openEvents(handle, `?discussionId=${id}`);

    const planned = await api(handle, "POST", "/api/runs/plan", {
      prompt: "Add widgets",
      repo,
      autoApprove: false,
      discussionId: id,
    });

    expect(planned.status).toBe(202);
    const runId = planned.body.run_id as string;
    expect(readStateFile(join(runsRoot, runId, "state.json")).discussion_id).toBe(id);
    const stored = await api(handle, "GET", `/api/discussions/${id}`);
    expect(stored.body.spawnedRunIds).toEqual([runId]);
    await waitFor(() => events.has("discussion.updated"));
    expect(events.discussionEvents()[0]!.data.discussion.spawnedRunIds).toEqual([runId]);
  });

  test("recovers a discussion left running by a previous server", async () => {
    const { id } = createDiscussion(dir, { scope: "repo", repoPath: repo });
    updateDiscussion(dir, id, { status: "running" });

    const handle = start();

    const recovered = { status: "idle", lastError: "Server restarted during turn" };
    expect(getDiscussion(dir, id)).toMatchObject(recovered);
    expect((await api(handle, "GET", `/api/discussions/${id}`)).body).toMatchObject(recovered);
    expect(existsSync(getDiscussion(dir, id)!.piSessionPath)).toBe(false);
  });
});
