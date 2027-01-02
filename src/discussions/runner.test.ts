import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";
import { runGit } from "../engine/git.ts";
import { createUiEventHub, type DiscussionSsePayload, type UiEventHub } from "../ui/events.ts";
import type { PushNotificationPayload } from "../ui/push.ts";
import { UiApiError } from "../ui/runs.ts";
import {
  buildDiscussionPiArgs,
  createDiscussionRunner,
  type DiscussionRunnerOptions,
  READ_ONLY_DISCUSSION_TOOLS,
} from "./runner.ts";
import { createDiscussion, type Discussion, getDiscussion, updateDiscussion } from "./store.ts";

let tmp: string;
let repo: string;
let dir: string;
let configPath: string;
let hub: UiEventHub;
let events: Array<{ event: string; data: DiscussionSsePayload }>;
let notifications: PushNotificationPayload[];

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "pato-runner-")));
  repo = join(tmp, "gadget-repo");
  dir = join(tmp, "discussions");
  mkdirSync(repo);
  expect((await runGit(["init", "-b", "trunk"], repo)).exitCode).toBe(0);
  configPath = join(tmp, "config.yaml");
  writeFileSync(
    configPath,
    [
      "roles:",
      "  planner:",
      "    model: test/planner-model",
      "    thinking: high",
      "    tools: [read, write, edit, bash]",
      "  builder:",
      "    model: test/builder-model",
      "",
    ].join("\n"),
  );
  hub = createUiEventHub();
  events = [];
  notifications = [];
  hub.subscribe((event, data) => events.push({ event, data }));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** A scripted stand-in for the Pi process; it has no PID, so signals go to `kill()`. */
class FakePi extends ChildProcess {
  override stdin = new PassThrough();
  override stdout = new PassThrough();
  override stderr = new PassThrough();
  readonly signals: string[] = [];
  ignoreSigterm = false;
  prompt = "";
  private exited = false;

  constructor(
    readonly args: string[],
    readonly options: SpawnOptions,
  ) {
    super();
    this.stdin.on("data", (chunk) => {
      this.prompt += chunk;
    });
  }

  override kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(String(signal));
    if (signal === "SIGKILL" || !this.ignoreSigterm) void this.exit(null, String(signal));
    return true;
  }

  print(...lines: unknown[]): void {
    for (const line of lines) this.stdout.write(`${JSON.stringify(line)}\n`);
  }

  async exit(code: number | null = 0, signal: string | null = null): Promise<void> {
    if (this.exited) return;
    this.exited = true;
    this.stdout.end();
    this.stderr.end();
    await Promise.all([finished(this.stdout), finished(this.stderr)]);
    this.emit("close", code, signal);
  }
}

function setup(options: Partial<DiscussionRunnerOptions> = {}) {
  const spawned: FakePi[] = [];
  let onSpawn: (child: FakePi) => void = () => {};
  const runner = createDiscussionRunner({
    discussionsDir: dir,
    runsRoot: join(tmp, "runs"),
    hub,
    globalConfigPath: configPath,
    onNotify: (payload) => notifications.push(payload),
    spawnPi: (args, spawnOptions) => {
      const child = new FakePi(args, spawnOptions);
      spawned.push(child);
      onSpawn(child);
      return child;
    },
    ...options,
  });
  const nextPi = () =>
    new Promise<FakePi>((resolve) => {
      onSpawn = resolve;
    });
  return { runner, spawned, nextPi };
}

function newDiscussion(title?: string): Discussion {
  return createDiscussion(dir, { scope: "repo", repoPath: repo, title });
}

const delta = (text: string) => ({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta: text },
});
const messageEnd = (extra: Record<string, unknown> = {}) => ({
  type: "message_end",
  message: { role: "assistant", content: [], stopReason: "stop", ...extra },
});
const toolStart = (toolCallId: string, toolName: string, args: unknown) => ({
  type: "tool_execution_start",
  toolCallId,
  toolName,
  args,
});
const toolEnd = (toolCallId: string, isError = false) => ({
  type: "tool_execution_end",
  toolCallId,
  result: {},
  isError,
});

const eventNames = () => events.map((entry) => entry.event);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("buildDiscussionPiArgs", () => {
  test("builds a read-only, resumable invocation", () => {
    const args = buildDiscussionPiArgs({
      piSessionPath: "/d/abc.pi.jsonl",
      model: "m/one",
      systemPromptPath: "/d/abc.system.md",
    });
    expect(args).toEqual([
      "-p",
      "--mode",
      "json",
      "--session",
      "/d/abc.pi.jsonl",
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
      "--no-mcp",
      "--model",
      "m/one",
      "--tools",
      "read,grep,find,ls",
      "--system-prompt",
      "/d/abc.system.md",
    ]);
    expect([...READ_ONLY_DISCUSSION_TOOLS]).toEqual(["read", "grep", "find", "ls"]);
  });

  test("disables tools when given an empty list", () => {
    const args = buildDiscussionPiArgs({
      piSessionPath: "s",
      model: "m",
      systemPromptPath: "p",
      tools: [],
    });
    expect(args).toContain("--no-tools");
    expect(args).not.toContain("--tools");
  });

  test("passes the thinking level when set", () => {
    const args = buildDiscussionPiArgs({
      piSessionPath: "s",
      model: "m",
      thinking: "low",
      systemPromptPath: "p",
    });
    expect(args[args.indexOf("--thinking") + 1]).toBe("low");
  });
});

describe("createDiscussionRunner", () => {
  test("sends the prompt over stdin with the planner model and read-only tools", async () => {
    const { runner, nextPi } = setup();
    const { id, piSessionPath } = newDiscussion();
    const spawning = nextPi();
    const turn = runner.startTurn(id, "How does the gadget work?");
    expect(turn.discussion.status).toBe("running");
    expect(turn.message).toMatchObject({ role: "user", content: "How does the gadget work?" });

    const pi = await spawning;
    await pi.exit();
    await turn.done;

    expect(pi.prompt).toBe("How does the gadget work?");
    expect(pi.args.join(" ")).not.toContain("How does");
    expect(pi.args[pi.args.indexOf("--session") + 1]).toBe(piSessionPath);
    expect(pi.args[pi.args.indexOf("--model") + 1]).toBe("test/planner-model");
    expect(pi.args[pi.args.indexOf("--thinking") + 1]).toBe("high");
    expect(pi.args[pi.args.indexOf("--tools") + 1]).toBe("read,grep,find,ls");
    for (const forbidden of ["write", "edit", "bash", "--no-session"]) {
      expect(pi.args.join(" ").split(/[ ,]/)).not.toContain(forbidden);
    }
    const promptPath = pi.args[pi.args.indexOf("--system-prompt") + 1]!;
    expect(promptPath).toBe(join(dir, `${id}.system.md`));
    expect(readFileSync(promptPath, "utf-8")).toContain(`- Path: ${repo}`);
    expect(pi.options.cwd).toBe(repo);
  });

  test("runs a general discussion without tools, using only the global config", async () => {
    mkdirSync(join(repo, ".pato"));
    writeFileSync(
      join(repo, ".pato", "gates.yaml"),
      "roles:\n  planner:\n    model: test/cwd-model\n",
    );
    const { id } = createDiscussion(dir, { scope: "general" });
    const originalCwd = process.cwd();
    process.chdir(repo);
    try {
      const { runner, nextPi } = setup();
      const spawning = nextPi();
      const turn = runner.startTurn(id, "Brainstorm");
      const pi = await spawning;
      pi.print(delta("An idea."));
      await pi.exit();

      expect(await turn.done).toMatchObject({
        status: "idle",
        messages: [{ content: "Brainstorm" }, { content: "An idea." }],
      });
      expect(pi.args).toContain("--no-tools");
      expect(pi.args).not.toContain("--tools");
      expect(pi.args[pi.args.indexOf("--model") + 1]).toBe("test/planner-model");
      expect(pi.options.cwd).toBe(dir);
      expect(readFileSync(join(dir, `${id}.system.md`), "utf-8")).toContain(
        "not attached to a repository",
      );
      expect(eventNames()).toContain("discussion.delta");

      const failing = nextPi();
      const failed = runner.startTurn(id, "Again");
      const second = await failing;
      second.stderr.write("no credits");
      await second.exit(1);
      expect(await failed.done).toMatchObject({
        status: "error",
        lastError: "Pi exited with code 1: no credits",
      });
    } finally {
      process.chdir(originalCwd);
    }
  });

  test("prefers the option overrides over the planner config", async () => {
    const { runner, nextPi } = setup({ model: "test/override", thinking: "minimal" });
    const spawning = nextPi();
    const turn = runner.startTurn(newDiscussion().id, "Hi");
    const pi = await spawning;
    await pi.exit();
    await turn.done;
    expect(pi.args[pi.args.indexOf("--model") + 1]).toBe("test/override");
    expect(pi.args[pi.args.indexOf("--thinking") + 1]).toBe("minimal");
  });

  test("uses the merged chats config over the planner, but not chats.promote", async () => {
    appendFileSync(
      configPath,
      "chats:\n  model: test/chat-model\n  idle_timeout_sec: 90\n  promote:\n    model: test/promote-model\n",
    );
    mkdirSync(join(repo, ".pato"));
    writeFileSync(join(repo, ".pato", "gates.yaml"), 'chats:\n  thinking: "off"\n');
    const { runner, nextPi } = setup();
    const spawning = nextPi();
    const turn = runner.startTurn(newDiscussion().id, "Hi");
    const pi = await spawning;
    await pi.exit();
    await turn.done;
    expect(pi.args[pi.args.indexOf("--model") + 1]).toBe("test/chat-model");
    expect(pi.args[pi.args.indexOf("--thinking") + 1]).toBe("off");
  });

  test("applies chats.idle_timeout_sec, unless overridden by the option", async () => {
    appendFileSync(configPath, "chats:\n  idle_timeout_sec: 1\n");
    const configured = setup();
    const result = await configured.runner.startTurn(newDiscussion().id, "Hang").done;
    expect(result?.lastError).toBe("Pi was idle for more than 1s");

    const overridden = setup({ idleTimeoutSec: 0.05 });
    const second = await overridden.runner.startTurn(newDiscussion().id, "Hang").done;
    expect(second?.lastError).toBe("Pi was idle for more than 0.05s");
  });

  test("streams deltas and tool summaries, then persists the reply", async () => {
    const { runner, nextPi } = setup();
    const { id } = newDiscussion("Gadgets");
    const spawning = nextPi();
    const turn = runner.startTurn(id, "Explore");
    const pi = await spawning;
    pi.print(
      delta("Looking."),
      messageEnd(),
      toolStart("c1", "read", { path: join(repo, "src/ui/server.ts") }),
      toolStart("c2", "grep", { pattern: "foo", path: "src/" }),
      toolStart("c3", "find", { pattern: "*.ts" }),
      toolStart("c4", "ls", { path: "docs" }),
      toolEnd("c1"),
      toolEnd("c2", true),
      toolEnd("c3"),
      toolEnd("c4"),
    );
    // A record split across chunks must still be parsed.
    const line = `${JSON.stringify(delta("Found it — done."))}\n`;
    pi.stdout.write(line.slice(0, 20));
    await tick();
    pi.stdout.write(line.slice(20));
    await pi.exit();
    const result = await turn.done;

    const tools = [
      { name: "read", summary: "read src/ui/server.ts", status: "done" as const },
      { name: "grep", summary: 'grep "foo" src/', status: "error" as const },
      { name: "find", summary: 'find "*.ts"', status: "done" as const },
      { name: "ls", summary: "ls docs", status: "done" as const },
    ];
    expect(result).toEqual(getDiscussion(dir, id));
    expect(result?.status).toBe("idle");
    expect(result?.title).toBe("Gadgets");
    expect(result?.messages[1]).toMatchObject({
      role: "assistant",
      content: "Looking.\n\nFound it — done.",
      toolCalls: tools,
    });
    const toolEvents = events.filter((entry) => entry.event === "discussion.tool");
    expect(toolEvents.map((entry) => entry.data.tool)).toEqual([
      ...tools.map((tool) => ({ ...tool, status: "running" })),
      ...tools,
    ]);
    expect(
      events.filter((entry) => entry.event === "discussion.delta").map((entry) => entry.data.delta),
    ).toEqual(["Looking.", "\n\nFound it — done."]);
    expect(eventNames().at(0)).toBe("discussion.updated");
    expect(eventNames().slice(-2)).toEqual(["discussion.done", "discussion.updated"]);
    expect(events.every((entry) => entry.data.discussionId === id)).toBe(true);
    expect(notifications).toEqual([
      {
        title: "Chat reply ready",
        body: "Gadgets",
        url: `/#/chats/${id}`,
        tag: `pato-discussion-${id}`,
      },
    ]);
  });

  test("resumes the same session on the next turn, falling back to the final message", async () => {
    const { runner, spawned, nextPi } = setup();
    const { id } = newDiscussion();
    for (const [prompt, reply] of [
      ["First question", "First answer"],
      ["Second question", "Second answer"],
    ] as const) {
      const spawning = nextPi();
      const turn = runner.startTurn(id, prompt);
      const pi = await spawning;
      // No deltas: the text comes from the completed message.
      pi.print(messageEnd({ content: [{ type: "text", text: reply }] }));
      await pi.exit();
      await turn.done;
    }
    const sessions = spawned.map((pi) => pi.args[pi.args.indexOf("--session") + 1]);
    expect(sessions).toEqual([join(dir, `${id}.pi.jsonl`), join(dir, `${id}.pi.jsonl`)]);
    expect(getDiscussion(dir, id)?.messages.map((message) => message.content)).toEqual([
      "First question",
      "First answer",
      "Second question",
      "Second answer",
    ]);
  });

  test("moves a session recorded in a removed directory to the current one", async () => {
    const { runner, nextPi } = setup();
    const { id, piSessionPath } = newDiscussion();
    const entry = '{"type":"message","id":"e1"}\n';
    writeFileSync(
      piSessionPath,
      `${JSON.stringify({ type: "session", id: "s1", cwd: join(tmp, "pruned") })}\n${entry}`,
    );
    const spawning = nextPi();
    const turn = runner.startTurn(id, "Still there?");
    await (await spawning).exit();
    await turn.done;
    expect(readFileSync(piSessionPath, "utf-8")).toBe(
      `${JSON.stringify({ type: "session", id: "s1", cwd: repo })}\n${entry}`,
    );
  });

  test("keeps a rename and spawned runs recorded during the turn", async () => {
    const { runner, nextPi } = setup();
    const { id } = newDiscussion("Old title");
    const spawning = nextPi();
    const turn = runner.startTurn(id, "Hello");
    const pi = await spawning;
    updateDiscussion(dir, id, { title: "New title", spawnedRunIds: ["run-9"] });
    pi.print(delta("Hi"));
    await pi.exit();
    expect(await turn.done).toMatchObject({ title: "New title", spawnedRunIds: ["run-9"] });
  });

  test("rejects a second turn while one is active or persisted as running", async () => {
    const { runner, nextPi } = setup();
    const { id } = newDiscussion();
    const spawning = nextPi();
    const turn = runner.startTurn(id, "One");
    const conflict = expect.objectContaining({ status: 409, code: "CONFLICT" });
    expect(() => runner.startTurn(id, "Two")).toThrow(UiApiError);
    expect(() => runner.startTurn(id, "Two")).toThrow(conflict);
    await (await spawning).exit();
    await turn.done;
    expect(getDiscussion(dir, id)?.messages).toHaveLength(1);

    updateDiscussion(dir, id, { status: "running" });
    expect(() => runner.startTurn(id, "Three")).toThrow(conflict);
    expect(() => runner.startTurn("missing", "Hi")).toThrow(
      expect.objectContaining({ status: 404 }),
    );
  });

  test.each([
    {
      name: "a non-zero exit",
      lines: [delta("Partial")],
      code: 2,
      stderr: "model not found",
      error: "Pi exited with code 2: model not found",
    },
    {
      name: "a model error that exits 0",
      lines: [delta("Partial"), messageEnd({ stopReason: "error", errorMessage: "overloaded" })],
      code: 0,
      stderr: "",
      error: "overloaded",
    },
  ])("reports $name", async ({ lines, code, stderr, error }) => {
    const { runner, nextPi } = setup();
    const { id } = newDiscussion();
    const spawning = nextPi();
    const turn = runner.startTurn(id, "Break");
    const pi = await spawning;
    pi.print(...lines);
    pi.stderr.write(stderr);
    await pi.exit(code);
    const result = await turn.done;

    expect(result).toMatchObject({ status: "error", lastError: error });
    expect(result?.messages[1]?.content).toBe("Partial");
    expect(eventNames().slice(-2)).toEqual(["discussion.error", "discussion.updated"]);
    expect(events.at(-2)?.data.error).toBe(error);
    expect(notifications.map(({ title, url }) => ({ title, url }))).toEqual([
      { title: "Chat failed", url: `/#/chats/${id}` },
    ]);
  });

  test("reports a Pi executable that cannot be started", async () => {
    const { runner } = setup({
      spawnPi: (_args, options) => spawn(join(tmp, "no-such-pi"), [], options),
    });
    const result = await runner.startTurn(newDiscussion().id, "Hi").done;
    expect(result?.status).toBe("error");
    expect(result?.lastError).toContain("ENOENT");
  });

  test("terminates a Pi process that goes idle", async () => {
    const { runner, nextPi } = setup({ idleTimeoutSec: 0.05 });
    const spawning = nextPi();
    const turn = runner.startTurn(newDiscussion().id, "Hang");
    const pi = await spawning;
    const result = await turn.done;
    expect(pi.signals).toEqual(["SIGTERM"]);
    expect(result?.lastError).toBe("Pi was idle for more than 0.05s");
  });

  test("abortTurn keeps the partial reply and does not notify", async () => {
    const { runner, nextPi } = setup();
    const { id } = newDiscussion();
    const spawning = nextPi();
    runner.startTurn(id, "Long research");
    const pi = await spawning;
    pi.print(delta("So far"), toolStart("c1", "read", { path: "a.ts" }));
    await tick();

    expect(await runner.abortTurn(id)).toBe(true);
    expect(pi.signals).toEqual(["SIGTERM"]);
    const discussion = getDiscussion(dir, id)!;
    expect(discussion.status).toBe("idle");
    expect(discussion.lastError).toBeUndefined();
    expect(discussion.messages[1]).toMatchObject({
      content: "So far",
      toolCalls: [{ summary: "read a.ts", status: "error" }],
    });
    expect(eventNames().slice(-2)).toEqual(["discussion.done", "discussion.updated"]);
    expect(events.at(-2)?.data.aborted).toBe(true);
    expect(notifications).toEqual([]);
    expect(await runner.abortTurn(id)).toBe(false);
  });

  test("never starts Pi when aborted while the turn is being prepared", async () => {
    const { runner, spawned } = setup();
    const { id } = newDiscussion();
    runner.startTurn(id, "Never mind");
    await runner.abortTurn(id);
    expect(spawned).toEqual([]);
    expect(getDiscussion(dir, id)?.status).toBe("idle");
  });

  test("abortAll stops every turn, escalating to SIGKILL", async () => {
    const { runner, spawned, nextPi } = setup({ hardKillGraceMs: 20 });
    const ids = [newDiscussion().id, newDiscussion().id];
    for (const id of ids) {
      const spawning = nextPi();
      runner.startTurn(id, "Work");
      (await spawning).ignoreSigterm = true;
    }
    await runner.abortAll();
    expect(spawned.map((pi) => pi.signals)).toEqual([
      ["SIGTERM", "SIGKILL"],
      ["SIGTERM", "SIGKILL"],
    ]);
    expect(ids.map((id) => getDiscussion(dir, id)?.status)).toEqual(["idle", "idle"]);
  });

  test.skipIf(process.platform === "win32")(
    "kills a real process group that ignores SIGTERM",
    async () => {
      const pidFile = join(tmp, "grandchild.pid");
      const script = `trap "" TERM; sleep 30 & echo $! > ${pidFile}; echo '${JSON.stringify(delta("partial"))}'; wait`;
      const { runner } = setup({
        hardKillGraceMs: 50,
        spawnPi: (_args, options) => spawn("sh", ["-c", script], options),
      });
      const { id } = newDiscussion();
      runner.startTurn(id, "Stubborn");
      while (!eventNames().includes("discussion.delta")) await tick();
      await runner.abortTurn(id);

      expect(getDiscussion(dir, id)?.messages[1]?.content).toBe("partial");
      expect(existsSync(pidFile)).toBe(true);
      const grandchild = Number(readFileSync(pidFile, "utf-8"));
      // An orphan may linger as a zombie until it is reaped.
      const alive = () => {
        try {
          return !/\) Z /.test(readFileSync(`/proc/${grandchild}/stat`, "utf-8"));
        } catch {
          return false;
        }
      };
      for (let i = 0; alive() && i < 100; i++) await tick();
      expect(alive()).toBe(false);
    },
  );
});
