import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDiscussionRunner, type DiscussionRunner } from "../discussions/runner.ts";
import {
  createDiscussion,
  type Discussion,
  getDiscussion,
  updateDiscussion,
} from "../discussions/store.ts";
import type { AgentAdapter, AgentRunOptions, AgentRunResult } from "../engine/adapters/types.ts";
import { runGit } from "../engine/git.ts";
import { computeRunHash } from "../engine/run-id.ts";
import { createInitialState, readStateFile, writeStateAtomic } from "../engine/runner.ts";
import { createUiActionDispatcher } from "./actions.ts";
import { createUiDiscussionsController, type UiDiscussionsController } from "./discussions.ts";
import { createUiEventHub, type DiscussionSsePayload, type UiEventHub } from "./events.ts";
import { UiApiError } from "./runs.ts";

const RUN_ID = "20270101-101010-add-widgets";

let tmp: string;
let repo: string;
let otherRepo: string;
let dir: string;
let runsRoot: string;
let globalConfigPath: string;
let hub: UiEventHub;
let events: Array<{ event: string; data: DiscussionSsePayload }>;
let runner: DiscussionRunner;
let controller: UiDiscussionsController;
/** Shell script that stands in for the next Pi process. */
let piScript: string;

const REPLY = `cat >/dev/null; echo '${JSON.stringify({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta: "Cache widgets." },
})}'`;
const HANG = "cat >/dev/null; exec sleep 30";

async function initRepo(path: string): Promise<void> {
  mkdirSync(path, { recursive: true });
  for (const args of [
    ["init", "-b", "trunk"],
    ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-m", "init"],
  ]) {
    expect((await runGit(args, path)).exitCode).toBe(0);
  }
}

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "pato-ui-discussions-")));
  repo = join(tmp, "roots", "widget-repo");
  otherRepo = join(tmp, "elsewhere", "gadget-repo");
  dir = join(tmp, "discussions");
  runsRoot = join(tmp, "runs");
  await initRepo(repo);
  await initRepo(otherRepo);
  globalConfigPath = join(tmp, "config.yaml");
  writeFileSync(globalConfigPath, `repo_roots:\n  - ${join(tmp, "roots")}\n`);
  hub = createUiEventHub();
  events = [];
  hub.subscribe((event, data) => events.push({ event, data }));
  piScript = REPLY;
  runner = createDiscussionRunner({
    discussionsDir: dir,
    runsRoot,
    hub,
    globalConfigPath,
    spawnPi: (_args, options) => spawn("sh", ["-c", piScript], options),
  });
  const adapter: AgentAdapter = {
    name: "fake",
    async run({ prompt }) {
      const rawOutput = prompt.includes("Revise Plan") ? "Split task two." : "# Widget plan";
      return { rawOutput, exitCode: 0, timedOut: false };
    },
  };
  controller = createUiDiscussionsController({
    discussionsDir: dir,
    runsRoot,
    runner,
    hub,
    globalConfigPath,
    adapter,
  });
});

afterEach(async () => {
  await runner.abortAll();
  rmSync(tmp, { recursive: true, force: true });
});

function writeRun(repoPath: string): void {
  const runDir = join(runsRoot, RUN_ID);
  mkdirSync(runDir, { recursive: true });
  writeStateAtomic(
    join(runDir, "state.json"),
    createInitialState({
      run_id: RUN_ID,
      base_branch: "trunk",
      feature_branch: `feat/${RUN_ID}`,
      repos: {
        default: { path: repoPath, base_branch: "trunk", feature_branch: `feat/${RUN_ID}` },
      },
      tasks: [],
    }),
  );
}

const create = (body: object) =>
  controller.create(JSON.stringify(body)).body as unknown as Discussion;

async function waitForIdle(id: string): Promise<Discussion> {
  while (getDiscussion(dir, id)!.status === "running") await Bun.sleep(10);
  return getDiscussion(dir, id)!;
}

async function expectApiError(action: () => unknown, status: number, code: string): Promise<void> {
  const err = await Promise.resolve()
    .then(action)
    .then(
      () => null,
      (error: unknown) => error,
    );
  expect(err).toBeInstanceOf(UiApiError);
  expect(err).toMatchObject({ status, code });
}

describe("create", () => {
  test("creates a repo discussion for a repo under repo_roots", () => {
    const response = controller.create(
      JSON.stringify({ scope: "repo", repoPath: repo, title: "Caching" }),
    );
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      scope: "repo",
      repoPath: repo,
      title: "Caching",
      status: "idle",
      messages: [],
    });
  });

  test("creates a general discussion even when no repository matches repo_roots", async () => {
    writeFileSync(globalConfigPath, "repo_roots: []\n");

    const plain = controller.create(JSON.stringify({ scope: "general" }));
    expect(plain.status).toBe(201);
    expect(plain.body).toMatchObject({
      scope: "general",
      title: "New chat",
      status: "idle",
      messages: [],
    });

    const asked = create({
      scope: "general",
      title: "Naming",
      initialMessage: "What should we call it?",
    });
    expect(asked).toMatchObject({ scope: "general", title: "Naming", status: "running" });
    for (const discussion of [plain.body, asked]) {
      expect(discussion).not.toHaveProperty("repoPath");
      expect(discussion).not.toHaveProperty("runId");
    }
    const done = await waitForIdle(asked.id);
    expect(done.messages.map((message) => message.content)).toEqual([
      "What should we call it?",
      "Cache widgets.",
    ]);
  });

  test("rejects a repoPath or runId on a general discussion", async () => {
    writeRun(repo);
    for (const [field, value] of [
      ["repoPath", repo],
      ["runId", RUN_ID],
    ] as const) {
      const body = { scope: "general", [field]: value };
      await expectApiError(() => create(body), 400, "INVALID_BODY");
      expect(() => create(body)).toThrow(`${field}: Not allowed when scope is "general"`);
    }
    expect(existsSync(dir)).toBe(false);
  });

  test("rejects invalid bodies and repositories outside repo_roots", async () => {
    await expectApiError(
      () => create({ scope: "repo", repoPath: otherRepo }),
      400,
      "REPO_NOT_ALLOWED",
    );
    await expectApiError(() => create({ scope: "repo" }), 400, "INVALID_BODY");
    await expectApiError(() => create({ scope: "run", repoPath: repo }), 400, "INVALID_BODY");
    await expectApiError(() => create({ scope: "run", runId: "nope" }), 404, "NOT_FOUND");
    expect(existsSync(dir)).toBe(false);
  });

  test("resolves a short run ID, derives the repo and starts the first turn", async () => {
    // A run's repository is allowed even when it is outside repo_roots.
    writeRun(otherRepo);
    const discussion = create({
      scope: "run",
      runId: computeRunHash(RUN_ID).slice(0, 7),
      initialMessage: "Why did it fail?",
    });
    expect(discussion).toMatchObject({
      runId: RUN_ID,
      repoPath: otherRepo,
      title: "Why did it fail?",
      status: "running",
    });
    expect(discussion.messages.map((message) => message.content)).toEqual(["Why did it fail?"]);
    const done = await waitForIdle(discussion.id);
    expect(done.messages.at(-1)).toMatchObject({ role: "assistant", content: "Cache widgets." });
  });

  test("rejects a repoPath that does not belong to the run", async () => {
    writeRun(otherRepo);
    await expectApiError(
      () => create({ scope: "run", runId: RUN_ID, repoPath: repo }),
      400,
      "INVALID_REPO",
    );
  });
});

describe("list and get", () => {
  test("filters by repoPath, runId and scope, newest first", async () => {
    writeRun(otherRepo);
    const first = create({ scope: "repo", repoPath: repo, title: "first" });
    await Bun.sleep(5);
    const second = create({ scope: "run", runId: RUN_ID, title: "second" });
    await Bun.sleep(5);
    const third = create({ scope: "repo", repoPath: repo, title: "third" });
    await Bun.sleep(5);
    const fourth = create({ scope: "general", title: "fourth" });
    await Bun.sleep(5);
    updateDiscussion(dir, first.id, { title: "first again" });

    const ids = (query: Parameters<UiDiscussionsController["list"]>[0]) =>
      (controller.list(query).body as { discussions: Discussion[] }).discussions.map(
        (discussion) => discussion.id,
      );
    expect(ids({})).toEqual([first.id, fourth.id, third.id, second.id]);
    expect(ids({ repoPath: repo })).toEqual([first.id, third.id]);
    expect(ids({ runId: RUN_ID })).toEqual([second.id]);
    expect(ids({ scope: "run" })).toEqual([second.id]);
    expect(ids({ scope: "repo" })).toEqual([first.id, third.id]);
    expect(ids({ scope: "general" })).toEqual([fourth.id]);
    await expectApiError(() => controller.list({ scope: "task" }), 400, "INVALID_QUERY");
  });

  test("returns the discussion or 404", async () => {
    const discussion = create({ scope: "repo", repoPath: repo });
    expect(controller.get(discussion.id).body).toEqual(discussion);
    await expectApiError(() => controller.get("missing"), 404, "NOT_FOUND");
  });
});

describe("patch and remove", () => {
  test("renames with a trimmed title and emits discussion.updated", async () => {
    const { id } = create({ scope: "repo", repoPath: repo });
    controller.patch(id, '{"title":"  Renamed  "}');
    expect(getDiscussion(dir, id)!.title).toBe("Renamed");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      event: "discussion.updated",
      data: { discussionId: id, discussion: { title: "Renamed" } },
    });
    await expectApiError(() => controller.patch(id, '{"title":"   "}'), 400, "INVALID_BODY");
    await expectApiError(() => controller.patch("missing", '{"title":"x"}'), 404, "NOT_FOUND");
  });

  test("aborts the running turn before deleting the discussion files", async () => {
    piScript = HANG;
    const { id, piSessionPath } = create({ scope: "repo", repoPath: repo, initialMessage: "Hi" });
    writeFileSync(piSessionPath, "{}\n");

    expect(await controller.remove(id)).toEqual({ status: 200, body: { ok: true } });
    expect(events.map(({ event }) => event)).toContain("discussion.done");
    expect(readdirSync(dir)).toEqual([]);
    await expectApiError(() => controller.remove(id), 404, "NOT_FOUND");
  });
});

describe("messages, abort and synthesize", () => {
  test("starts a turn, rejects a concurrent one and aborts it", async () => {
    piScript = HANG;
    const { id } = create({ scope: "repo", repoPath: repo });
    const response = controller.sendMessage(id, '{"content":"How to cache?"}');
    expect(response).toMatchObject({
      status: 202,
      body: {
        ok: true,
        discussion_id: id,
        status: "running",
        message: { role: "user", content: "How to cache?" },
      },
    });
    await expectApiError(() => controller.sendMessage(id, '{"content":"again"}'), 409, "CONFLICT");

    expect((await controller.abort(id)).body).toEqual({ ok: true, aborted: true });
    expect(getDiscussion(dir, id)!.status).toBe("idle");
    expect((await controller.abort(id)).body).toEqual({ ok: true, aborted: false });
    await expectApiError(() => controller.abort("missing"), 404, "NOT_FOUND");
  });

  test("synthesizes a plan prompt and revision feedback", async () => {
    const { id } = create({ scope: "repo", repoPath: repo, initialMessage: "Plan widgets" });
    await waitForIdle(id);
    expect((await controller.synthesize(id, '{"target":"plan"}')).body).toEqual({
      prompt: "# Widget plan",
      title: "Widget plan",
    });
    expect((await controller.synthesize(id, '{"target":"revise"}')).body).toMatchObject({
      prompt: "Split task two.",
    });
    await expectApiError(() => controller.synthesize(id, '{"target":"ship"}'), 400, "INVALID_BODY");
  });
});

describe("synthesis streaming and cancellation", () => {
  /** A controller whose synthesis agent stays in flight until the test finishes it. */
  function deferredSynthesis() {
    const started = Promise.withResolvers<AgentRunOptions>();
    const finished = Promise.withResolvers<AgentRunResult>();
    const deferred = createUiDiscussionsController({
      discussionsDir: dir,
      runsRoot,
      runner,
      hub,
      globalConfigPath,
      adapter: {
        name: "deferred",
        run(opts) {
          started.resolve(opts);
          return finished.promise;
        },
      },
    });
    const finish = (rawOutput: string) =>
      finished.resolve({ rawOutput, exitCode: 0, timedOut: false });
    return { deferred, started: started.promise, finish, fail: finished.reject };
  }

  const textDelta = (delta: string) => ({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta },
  });

  const frame = (event: string, data: object) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  async function discussed(): Promise<string> {
    const { id } = create({ scope: "repo", repoPath: repo, initialMessage: "Plan widgets" });
    await waitForIdle(id);
    return id;
  }

  test("throws pre-flight errors synchronously instead of streaming them", async () => {
    const { id } = create({ scope: "repo", repoPath: repo });
    const plan = '{"target":"plan"}';
    expect(() => controller.synthesizeStream("missing", plan)).toThrow("Discussion not found");
    expect(() => controller.synthesizeStream(id, plan)).toThrow("no messages");
    expect(() => controller.synthesizeStream(id, '{"target":"ship"}')).toThrow(
      "Invalid request body",
    );
    piScript = HANG;
    controller.sendMessage(id, '{"content":"How to cache?"}');
    await expectApiError(() => controller.synthesizeStream(id, plan), 409, "TURN_IN_PROGRESS");
  });

  test("streams status, delta and done frames", async () => {
    const id = await discussed();
    const { deferred, started, finish } = deferredSynthesis();
    const signal = new AbortController().signal;

    const response = deferred.synthesizeStream(id, '{"target":"plan"}', { signal });
    const { onEvent } = await started;
    onEvent!(textDelta("# Cache"));
    finish("# Cache");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(response.headers.get("connection")).toBe("keep-alive");
    expect(await response.text()).toBe(
      [
        frame("status", { phase: "starting" }),
        frame("status", { phase: "writing" }),
        frame("delta", { delta: "# Cache" }),
        frame("done", { prompt: "# Cache", title: "Cache" }),
      ].join(""),
    );
  });

  test("does not expose unexpected errors in the error frame", async () => {
    const id = await discussed();
    const { deferred, started, fail } = deferredSynthesis();

    const response = deferred.synthesizeStream(id, '{"target":"plan"}');
    await started;
    fail(new Error("spawn /secret/pi ENOENT"));

    expect(await response.text()).toBe(
      frame("status", { phase: "starting" }) + frame("error", { error: "Internal server error" }),
    );
  });

  test("aborts the agent and ignores later events when the stream is cancelled", async () => {
    const id = await discussed();
    const { deferred, started, finish } = deferredSynthesis();

    const response = deferred.synthesizeStream(id, '{"target":"plan"}');
    const opts = await started;
    expect(opts.signal!.aborted).toBe(false);
    await response.body!.cancel();

    expect(opts.signal!.aborted).toBe(true);
    expect(() => opts.onEvent!(textDelta("late"))).not.toThrow();
    finish("late");
  });

  test("closes without an error frame when the request signal aborts", async () => {
    const id = await discussed();
    const { deferred, started, finish } = deferredSynthesis();
    const client = new AbortController();

    const response = deferred.synthesizeStream(id, '{"target":"plan"}', { signal: client.signal });
    const opts = await started;
    client.abort();
    expect(opts.signal!.aborted).toBe(true);
    finish("ignored");

    expect(await response.text()).toBe(frame("status", { phase: "starting" }));
  });

  test("forwards the request signal to the JSON synthesis", async () => {
    const id = await discussed();
    const { deferred, started, finish } = deferredSynthesis();
    const client = new AbortController();

    const response = deferred.synthesize(id, '{"target":"plan"}', { signal: client.signal });
    const opts = await started;
    client.abort();
    expect(opts.signal!.aborted).toBe(true);
    finish("ignored");

    await expectApiError(() => response, 500, "SYNTHESIS_FAILED");
  });
});

describe("planning from a discussion", () => {
  function dispatcher(updated: Discussion[] = []) {
    return createUiActionDispatcher({
      runsRoot,
      cwd: tmp,
      globalConfigPath,
      discussionsDir: dir,
      onDiscussionUpdated: (discussion) => updated.push(discussion),
      actions: { plan: async () => ({}) as never },
    });
  }

  const planBody = (discussionId?: string) =>
    JSON.stringify({ prompt: "Add widgets", repo, autoApprove: false, discussionId });

  test("links the new run and the discussion", async () => {
    const { id } = createDiscussion(dir, { scope: "repo", repoPath: repo });
    const updated: Discussion[] = [];
    const response = await dispatcher(updated).plan(planBody(id));

    const runId = response.body.run_id as string;
    expect(response.status).toBe(202);
    expect(response.body.discussion_id).toBe(id);
    expect(readStateFile(join(runsRoot, runId, "state.json")).discussion_id).toBe(id);
    expect(getDiscussion(dir, id)!.spawnedRunIds).toEqual([runId]);
    expect(updated.map((discussion) => discussion.spawnedRunIds)).toEqual([[runId]]);
  });

  test("synthesizes a general discussion and links the planned run to it", async () => {
    const { id } = create({ scope: "general", initialMessage: "Plan widgets" });
    await waitForIdle(id);
    const synthesized = await controller.synthesize(id, '{"target":"plan"}');
    expect(synthesized.body).toEqual({ prompt: "# Widget plan", title: "Widget plan" });

    const response = await dispatcher().plan(planBody(id));

    const runId = response.body.run_id as string;
    expect(response.body.discussion_id).toBe(id);
    expect(readStateFile(join(runsRoot, runId, "state.json")).discussion_id).toBe(id);
    expect(getDiscussion(dir, id)).toMatchObject({ scope: "general", spawnedRunIds: [runId] });
  });

  test("rejects an unknown discussion before creating a run directory", async () => {
    await expectApiError(() => dispatcher().plan(planBody("missing")), 404, "NOT_FOUND");
    expect(existsSync(runsRoot)).toBe(false);
  });

  test("leaves discussions alone without a discussionId", async () => {
    const discussion = createDiscussion(dir, { scope: "repo", repoPath: repo });
    const response = await dispatcher().plan(planBody());
    expect(response.body).not.toHaveProperty("discussion_id");
    expect(getDiscussion(dir, discussion.id)).toEqual(discussion);
  });
});
