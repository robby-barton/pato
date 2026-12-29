import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FilterableLogRole } from "../src/engine/logs-discovery.ts";
import { followRunLogs, isFollowTargetFinished } from "../src/engine/logs-follow.ts";
import type { RunStatus, StateFile, TaskStatus } from "../src/schemas.ts";

const POLL_MS = 20;
const SAMPLE_ISO = "2026-12-28T18:23:09.000Z";
const ANSI_PATTERN = /\u001b\[[0-9;]*m/;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function jsonl(...events: unknown[]): string {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

function assistantMessage(text: string): unknown {
  return {
    type: "message_end",
    timestamp: SAMPLE_ISO,
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves when `predicate` holds; fails with the supplied description after the timeout. */
async function waitFor(predicate: () => boolean, description: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for: ${description}`);
    }
    await sleep(5);
  }
}

/** Fails the test instead of hanging when a follow never resolves. */
function withTimeout<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`follow did not finish within ${ms}ms`)), ms),
    ),
  ]);
}

interface TestRun {
  runDir: string;
  logsDir: string;
  statePath: string;
  writeState(status: RunStatus, tasks?: Record<string, TaskStatus>, pid?: number | null): void;
}

function createRun(): TestRun {
  const runDir = mkdtempSync(join(tmpdir(), "pato-logs-follow-"));
  tempDirs.push(runDir);
  const logsDir = join(runDir, "logs");
  mkdirSync(logsDir, { recursive: true });
  const statePath = join(runDir, "state.json");
  return {
    runDir,
    logsDir,
    statePath,
    writeState(status, tasks = {}, pid = null) {
      writeFileSync(statePath, JSON.stringify(buildState(status, tasks, pid), null, 2));
    },
  };
}

function buildState(
  status: RunStatus,
  tasks: Record<string, TaskStatus>,
  pid: number | null,
): StateFile {
  const taskStates: StateFile["tasks"] = {};
  for (const [id, taskStatus] of Object.entries(tasks)) {
    taskStates[id] = {
      status: taskStatus,
      attempts: 1,
      investigated: false,
      worktree: null,
      commit_sha: null,
      last_error: null,
      skip_review: false,
    };
  }
  return {
    run_id: "run-follow",
    status,
    stage: "executing",
    error: null,
    e2e_gates: { status: "pending", results: [] },
    pid,
    started_at: SAMPLE_ISO,
    updated_at: SAMPLE_ISO,
    merged_at: null,
    merge_commit: null,
    tasks: taskStates,
  };
}

interface FollowHandle {
  output(): string;
  controller: AbortController;
  done: Promise<void>;
}

function startFollow(
  run: TestRun,
  options: {
    role?: FilterableLogRole;
    taskId?: string;
    raw?: boolean;
    color?: boolean;
    verbose?: boolean;
    tail?: number;
  } = {},
): FollowHandle {
  const chunks: string[] = [];
  const controller = new AbortController();
  const done = followRunLogs({
    runDir: run.runDir,
    statePath: run.statePath,
    role: options.role,
    taskId: options.taskId,
    raw: options.raw,
    color: options.color,
    verbose: options.verbose,
    tail: options.tail,
    timeZone: "UTC",
    stdout: (text) => {
      chunks.push(text);
    },
    signal: controller.signal,
    pollIntervalMs: POLL_MS,
    isPidAlive: () => false,
  });
  return { output: () => chunks.join(""), controller, done };
}

// ============================================================================
// isFollowTargetFinished
// ============================================================================

describe("isFollowTargetFinished", () => {
  const noPid = () => false;
  const alivePid = () => true;

  function stateWith(
    status: RunStatus,
    tasks: Record<string, TaskStatus> = {},
    pid: number | null = null,
  ): StateFile {
    return buildState(status, tasks, pid);
  }

  test("a task target finishes when the task is merged or blocked", () => {
    const running = stateWith("running", { t1: "running" });
    expect(isFollowTargetFinished(running, { taskId: "t1", isPidAlive: alivePid })).toBe(false);
    expect(
      isFollowTargetFinished(stateWith("running", { t1: "merged" }), {
        taskId: "t1",
        isPidAlive: alivePid,
      }),
    ).toBe(true);
    expect(
      isFollowTargetFinished(stateWith("running", { t1: "blocked" }), {
        taskId: "t1",
        isPidAlive: alivePid,
      }),
    ).toBe(true);
  });

  test("a task target also finishes when the whole run is finished", () => {
    expect(
      isFollowTargetFinished(stateWith("completed", { t1: "running" }), {
        taskId: "t1",
        isPidAlive: alivePid,
      }),
    ).toBe(true);
  });

  test("a task target for an unknown task keeps following while the run is active", () => {
    expect(
      isFollowTargetFinished(stateWith("running", {}), { taskId: "ghost", isPidAlive: alivePid }),
    ).toBe(false);
  });

  test("a planner target finishes once planning is no longer in progress", () => {
    expect(
      isFollowTargetFinished(stateWith("planning"), { role: "planner", isPidAlive: alivePid }),
    ).toBe(false);
    expect(
      isFollowTargetFinished(stateWith("awaiting_approval", {}, 42), {
        role: "planner",
        isPidAlive: alivePid,
      }),
    ).toBe(true);
    expect(
      isFollowTargetFinished(stateWith("running"), { role: "planner", isPidAlive: alivePid }),
    ).toBe(true);
  });

  test("terminal run statuses finish an unfiltered target", () => {
    for (const status of ["completed", "aborted", "planning_failed"] as const) {
      expect(isFollowTargetFinished(stateWith(status), { isPidAlive: alivePid })).toBe(true);
    }
  });

  test("an active run keeps an unfiltered target open", () => {
    expect(
      isFollowTargetFinished(stateWith("running", { t1: "running" }, 42), {
        isPidAlive: alivePid,
      }),
    ).toBe(false);
    expect(isFollowTargetFinished(stateWith("planning"), { isPidAlive: alivePid })).toBe(false);
  });

  test("partial_failure finishes only when its process is gone", () => {
    expect(
      isFollowTargetFinished(stateWith("partial_failure", {}, 42), { isPidAlive: alivePid }),
    ).toBe(false);
    expect(
      isFollowTargetFinished(stateWith("partial_failure", {}, 42), { isPidAlive: noPid }),
    ).toBe(true);
  });

  test("awaiting_approval finishes when no live process is attached", () => {
    expect(
      isFollowTargetFinished(stateWith("awaiting_approval", {}, null), { isPidAlive: alivePid }),
    ).toBe(true);
    expect(
      isFollowTargetFinished(stateWith("awaiting_approval", {}, 42), { isPidAlive: noPid }),
    ).toBe(true);
    expect(
      isFollowTargetFinished(stateWith("awaiting_approval", {}, 42), { isPidAlive: alivePid }),
    ).toBe(false);
  });
});

// ============================================================================
// followRunLogs: live streaming
// ============================================================================

describe("followRunLogs live JSONL streaming", () => {
  test("pretty-prints appended events incrementally and suppresses streaming deltas", async () => {
    const run = createRun();
    run.writeState("running", { t1: "running" });
    const log = join(run.logsDir, "t1.builder.1.jsonl");
    writeFileSync(
      log,
      jsonl(
        { type: "session", timestamp: SAMPLE_ISO, cwd: "/w" },
        assistantMessage("Starting work"),
      ),
    );

    const follow = startFollow(run, { taskId: "t1" });
    await waitFor(() => follow.output().includes("assistant: Starting work"), "initial content");
    expect(follow.output()).toContain("=== builder: t1 ===");

    appendFileSync(
      log,
      jsonl(
        {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "STREAMING-NOISE" },
        },
        {
          type: "message_end",
          timestamp: SAMPLE_ISO,
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Reading the file" },
              { type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } },
            ],
            stopReason: "toolUse",
          },
        },
        {
          type: "tool_execution_start",
          toolCallId: "call-1",
          toolName: "read",
          args: { path: "src/a.ts" },
        },
        {
          type: "tool_execution_end",
          toolCallId: "call-1",
          toolName: "read",
          isError: true,
          result: { content: [{ type: "text", text: "ENOENT: no such file" }] },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "error",
            errorMessage: "provider exploded",
          },
        },
      ),
    );

    await waitFor(() => follow.output().includes("provider exploded"), "appended events");
    const output = follow.output();
    expect(output).toContain("assistant: Reading the file");
    expect(output).toContain("tool read src/a.ts");
    expect(output).toContain("error: tool read failed");
    expect(output).toContain("error: provider exploded");
    expect(output).not.toContain("STREAMING-NOISE");
    expect(output).not.toContain('"type"');

    run.writeState("completed", { t1: "merged" });
    await withTimeout(follow.done);
  });

  test("--raw streams exact appended lines without headers or ANSI codes", async () => {
    const run = createRun();
    run.writeState("running", { t1: "running" });
    const log = join(run.logsDir, "t1.builder.1.jsonl");
    writeFileSync(log, `${JSON.stringify({ type: "agent_start" })}\n`);

    const follow = startFollow(run, { taskId: "t1", raw: true, color: true });
    await waitFor(() => follow.output().length > 0, "initial raw line");

    const appended = `${JSON.stringify(assistantMessage("raw message"))}\n${JSON.stringify({ type: "turn_end" })}\n`;
    appendFileSync(log, appended);
    await waitFor(() => follow.output().includes('"turn_end"'), "appended raw lines");

    run.writeState("completed", { t1: "merged" });
    await withTimeout(follow.done);

    expect(follow.output()).toBe(readFileSync(log, "utf-8"));
    expect(follow.output()).not.toContain("===");
    expect(follow.output()).not.toMatch(ANSI_PATTERN);
  });

  test("streams appended lines from plain-text .log files", async () => {
    const run = createRun();
    run.writeState("running");
    const log = join(run.logsDir, "daemon.log");
    writeFileSync(log, "daemon started\n");

    const follow = startFollow(run, { role: "daemon" });
    await waitFor(() => follow.output().includes("daemon started"), "initial daemon line");

    appendFileSync(log, "tick 1\ntick 2\n");
    await waitFor(() => follow.output().includes("tick 2"), "appended daemon lines");

    run.writeState("completed");
    await withTimeout(follow.done);

    expect(follow.output()).toBe("=== daemon ===\ndaemon started\ntick 1\ntick 2\n");
  });

  test("buffers a JSONL line split across two appends until its newline arrives", async () => {
    const run = createRun();
    run.writeState("running", { t1: "running" });
    const log = join(run.logsDir, "t1.builder.1.jsonl");
    writeFileSync(log, "");

    const follow = startFollow(run, { taskId: "t1" });
    await waitFor(() => follow.output().includes("=== builder: t1 ==="), "header");

    const full = JSON.stringify(assistantMessage("split line works"));
    const cut = Math.floor(full.length / 2);
    appendFileSync(log, full.slice(0, cut));
    await sleep(POLL_MS * 5);
    expect(follow.output()).not.toContain("split");

    appendFileSync(log, `${full.slice(cut)}\n`);
    await waitFor(() => follow.output().includes("assistant: split line works"), "completed line");

    run.writeState("completed", { t1: "merged" });
    await withTimeout(follow.done);

    const output = follow.output();
    expect(output.match(/assistant:/g)?.length).toBe(1);
    expect(output).not.toContain('"type"');
    expect(output).not.toContain("malformed");
  });

  test("keeps multi-byte UTF-8 characters intact when a read ends mid-character", async () => {
    const run = createRun();
    run.writeState("running");
    const log = join(run.logsDir, "daemon.log");
    writeFileSync(log, "");

    const follow = startFollow(run, { role: "daemon", raw: true });
    await sleep(POLL_MS);

    // "é" is two bytes (0xC3 0xA9); the first append stops between them.
    const bytes = Buffer.from("café ok\n", "utf-8");
    const cut = bytes.indexOf(0xc3) + 1;
    appendFileSync(log, bytes.subarray(0, cut));
    await sleep(POLL_MS * 3);
    appendFileSync(log, bytes.subarray(cut));
    await waitFor(() => follow.output().includes("ok"), "completed UTF-8 line");

    run.writeState("completed");
    await withTimeout(follow.done);
    expect(follow.output()).toBe("café ok\n");
  });

  test("streams a line that is still unterminated when the run finishes", async () => {
    const run = createRun();
    run.writeState("running");
    const log = join(run.logsDir, "daemon.log");
    writeFileSync(log, "first\n");

    const follow = startFollow(run, { role: "daemon" });
    await waitFor(() => follow.output().includes("first"), "initial line");

    appendFileSync(log, "no newline at end");
    await sleep(POLL_MS * 3);
    expect(follow.output()).not.toContain("no newline");

    run.writeState("completed");
    await withTimeout(follow.done);
    expect(follow.output()).toBe("=== daemon ===\nfirst\nno newline at end\n");
  });

  test("an unfiltered follow picks up a newly created log and prioritizes running tasks", async () => {
    const run = createRun();
    run.writeState("running", { t1: "merged", t2: "running" });
    writeFileSync(join(run.logsDir, "t1.builder.1.jsonl"), jsonl(assistantMessage("t1 old work")));
    writeFileSync(join(run.logsDir, "t2.builder.1.jsonl"), jsonl(assistantMessage("t2 live work")));

    const follow = startFollow(run);
    await waitFor(() => follow.output().includes("t2 live work"), "running task output");
    expect(follow.output()).toContain("=== builder: t2 ===");
    expect(follow.output()).not.toContain("t1 old work");

    run.writeState("running", { t1: "merged", t2: "merged", t3: "running" });
    writeFileSync(join(run.logsDir, "t3.builder.1.jsonl"), jsonl(assistantMessage("t3 new work")));
    await waitFor(() => follow.output().includes("t3 new work"), "newly created log");
    expect(follow.output()).toContain("=== builder: t3 ===");

    run.writeState("completed", { t1: "merged", t2: "merged", t3: "merged" });
    await withTimeout(follow.done);
  });

  test("a tail-limited initial pass still streams subsequent appends", async () => {
    const run = createRun();
    run.writeState("running", { t1: "running" });
    const log = join(run.logsDir, "t1.builder.1.jsonl");
    writeFileSync(
      log,
      jsonl(assistantMessage("alpha"), assistantMessage("beta"), assistantMessage("gamma")),
    );

    const follow = startFollow(run, { taskId: "t1", tail: 1 });
    await waitFor(() => follow.output().includes("gamma"), "tail output");
    expect(follow.output()).not.toContain("alpha");
    expect(follow.output()).not.toContain("beta");

    appendFileSync(log, jsonl(assistantMessage("delta")));
    await waitFor(() => follow.output().includes("delta"), "appended entry");

    run.writeState("completed", { t1: "merged" });
    await withTimeout(follow.done);
  });
});

// ============================================================================
// followRunLogs: shutdown
// ============================================================================

describe("followRunLogs shutdown", () => {
  test("aborting the signal stops streaming immediately and ignores later appends", async () => {
    const run = createRun();
    run.writeState("running", { t1: "running" });
    const log = join(run.logsDir, "t1.builder.1.jsonl");
    writeFileSync(log, jsonl(assistantMessage("before abort")));

    const follow = startFollow(run, { taskId: "t1" });
    await waitFor(() => follow.output().includes("before abort"), "initial content");

    const abortedAt = performance.now();
    follow.controller.abort();
    await withTimeout(follow.done, 500);
    expect(performance.now() - abortedAt).toBeLessThan(200);

    const snapshot = follow.output();
    appendFileSync(log, jsonl(assistantMessage("after abort")));
    await sleep(POLL_MS * 4);
    expect(follow.output()).toBe(snapshot);
  });

  test("an already-aborted signal returns without waiting for the run to finish", async () => {
    const run = createRun();
    run.writeState("running", { t1: "running" });
    writeFileSync(join(run.logsDir, "t1.builder.1.jsonl"), jsonl(assistantMessage("hello")));

    const chunks: string[] = [];
    const controller = new AbortController();
    controller.abort();
    await withTimeout(
      followRunLogs({
        runDir: run.runDir,
        statePath: run.statePath,
        taskId: "t1",
        timeZone: "UTC",
        stdout: (text) => chunks.push(text),
        signal: controller.signal,
        pollIntervalMs: POLL_MS,
        isPidAlive: () => false,
      }),
      500,
    );
    expect(chunks.join("")).toContain("assistant: hello");
  });

  test("an already-aborted signal flushes a trailing unterminated raw line", async () => {
    const run = createRun();
    run.writeState("running", { t1: "running" });
    writeFileSync(join(run.logsDir, "daemon.log"), "alpha\nbeta");

    const chunks: string[] = [];
    const controller = new AbortController();
    controller.abort();
    await withTimeout(
      followRunLogs({
        runDir: run.runDir,
        statePath: run.statePath,
        role: "daemon",
        raw: true,
        stdout: (text) => chunks.push(text),
        signal: controller.signal,
        pollIntervalMs: POLL_MS,
        isPidAlive: () => false,
      }),
      500,
    );
    expect(chunks.join("")).toBe("alpha\nbeta");
  });

  test("aborting mid-follow flushes a buffered partial line before returning", async () => {
    const run = createRun();
    run.writeState("running");
    const log = join(run.logsDir, "daemon.log");
    writeFileSync(log, "first\n");

    const follow = startFollow(run, { role: "daemon" });
    await waitFor(() => follow.output().includes("first"), "initial line");
    appendFileSync(log, "half a line");
    await sleep(POLL_MS * 3);
    expect(follow.output()).not.toContain("half a line");

    follow.controller.abort();
    await withTimeout(follow.done, 500);
    expect(follow.output()).toBe("=== daemon ===\nfirst\nhalf a line\n");
  });

  test.each(["merged", "blocked"] as const)(
    "a followed task exits cleanly when it becomes %s",
    async (finalStatus) => {
      const run = createRun();
      run.writeState("running", { t1: "running" });
      const log = join(run.logsDir, "t1.builder.1.jsonl");
      writeFileSync(log, jsonl(assistantMessage("working")));

      const follow = startFollow(run, { taskId: "t1" });
      await waitFor(() => follow.output().includes("working"), "initial content");

      appendFileSync(log, jsonl(assistantMessage("last words")));
      run.writeState("running", { t1: finalStatus });
      await withTimeout(follow.done);
      expect(follow.output()).toContain("assistant: last words");
    },
  );

  test("an active run exits cleanly when it transitions to completed", async () => {
    const run = createRun();
    run.writeState("running", { t1: "running" });
    writeFileSync(join(run.logsDir, "t1.builder.1.jsonl"), jsonl(assistantMessage("in progress")));

    const follow = startFollow(run);
    await waitFor(() => follow.output().includes("in progress"), "initial content");

    run.writeState("completed", { t1: "merged" });
    await withTimeout(follow.done);
  });

  test("a planner follow exits once planning is over", async () => {
    const run = createRun();
    run.writeState("planning");
    writeFileSync(join(run.logsDir, "planner.jsonl"), jsonl(assistantMessage("planning...")));

    const follow = startFollow(run, { role: "planner" });
    await waitFor(() => follow.output().includes("planning..."), "planner output");

    run.writeState("awaiting_approval");
    await withTimeout(follow.done);
  });

  test("a paused awaiting_approval run with no process exits instead of hanging", async () => {
    const run = createRun();
    run.writeState("awaiting_approval", {}, null);
    writeFileSync(join(run.logsDir, "daemon.log"), "waiting for approval\n");

    const follow = startFollow(run);
    await withTimeout(follow.done, 500);
    expect(follow.output()).toBe("=== daemon ===\nwaiting for approval\n");
  });
});

// ============================================================================
// followRunLogs: already finished runs
// ============================================================================

describe("followRunLogs on an already-finished run", () => {
  test("prints existing output respecting tail and exits without hanging", async () => {
    const run = createRun();
    run.writeState("completed", { t1: "merged" });
    writeFileSync(
      join(run.logsDir, "t1.builder.1.jsonl"),
      jsonl(assistantMessage("first"), assistantMessage("second"), assistantMessage("third")),
    );

    const follow = startFollow(run, { taskId: "t1", tail: 1 });
    await withTimeout(follow.done, 500);

    const output = follow.output();
    expect(output.startsWith("=== builder: t1 ===\n")).toBe(true);
    expect(output).toContain("assistant: third");
    expect(output).not.toContain("first");
    expect(output).not.toContain("second");
  });

  test("prints the full pretty output without tail", async () => {
    const run = createRun();
    run.writeState("completed", { t1: "merged" });
    writeFileSync(
      join(run.logsDir, "t1.builder.1.jsonl"),
      jsonl(assistantMessage("first"), assistantMessage("second")),
    );

    const follow = startFollow(run, { taskId: "t1" });
    await withTimeout(follow.done, 500);

    expect(follow.output()).toContain("=== builder: t1 ===\n");
    expect(follow.output()).toContain("assistant: first");
    expect(follow.output()).toContain("assistant: second");
    expect(follow.output().indexOf("first")).toBeLessThan(follow.output().indexOf("second"));
  });

  test("flushes a trailing line without a newline when the run is already finished", async () => {
    const run = createRun();
    run.writeState("completed");
    writeFileSync(join(run.logsDir, "daemon.log"), "alpha\nbeta");

    const follow = startFollow(run, { role: "daemon", raw: true });
    await withTimeout(follow.done, 500);
    expect(follow.output()).toBe("alpha\nbeta");
  });

  test("returns immediately when the run is finished and has no logs", async () => {
    const run = createRun();
    run.writeState("aborted");

    const follow = startFollow(run);
    await withTimeout(follow.done, 500);
    expect(follow.output()).toBe("");
  });
});

// ============================================================================
// followRunLogs: robustness regressions
// ============================================================================

describe("followRunLogs robustness", () => {
  test("an existing log far larger than the argument limit still streams with --tail", async () => {
    const run = createRun();
    run.writeState("completed");
    writeFileSync(join(run.logsDir, "daemon.log"), "x\n".repeat(3_000_000));

    const follow = startFollow(run, { role: "daemon", raw: true, tail: 1 });
    await withTimeout(follow.done, 10_000);
    expect(follow.output()).toBe("x\n");
  }, 15_000);

  test("prints a header again when appended output switches back to an earlier log", async () => {
    const run = createRun();
    run.writeState("running", { t1: "running", t2: "running" });
    const log1 = join(run.logsDir, "t1.builder.1.jsonl");
    const log2 = join(run.logsDir, "t2.builder.1.jsonl");
    writeFileSync(log1, jsonl(assistantMessage("one-a")));
    writeFileSync(log2, jsonl(assistantMessage("two-a")));

    const follow = startFollow(run);
    await waitFor(() => follow.output().includes("two-a"), "both logs initially");

    appendFileSync(log1, jsonl(assistantMessage("one-b")));
    await waitFor(() => follow.output().includes("one-b"), "first log append");

    appendFileSync(log2, jsonl(assistantMessage("two-b")));
    await waitFor(() => follow.output().includes("two-b"), "second log append");

    appendFileSync(log1, jsonl(assistantMessage("one-c")));
    await waitFor(() => follow.output().includes("one-c"), "first log switched back");

    const output = follow.output();
    expect(output.slice(output.indexOf("assistant: two-b"))).toBe(
      "assistant: two-b\n\n=== builder: t1 ===\n[18:23:09] assistant: one-c\n",
    );

    run.writeState("completed", { t1: "merged", t2: "merged" });
    await withTimeout(follow.done);
  });

  test("permanent filesystem errors reject instead of looking like an empty run", async () => {
    const run = createRun();
    // A directory where state.json should be is a permanent (non-retryable) read error.
    mkdirSync(run.statePath);

    await expect(
      followRunLogs({
        runDir: run.runDir,
        statePath: run.statePath,
        stdout: () => {},
        pollIntervalMs: POLL_MS,
        isPidAlive: () => false,
      }),
    ).rejects.toMatchObject({ code: "EISDIR" });
  });

  test("a torn state.json write is retried until the state is readable again", async () => {
    const run = createRun();
    writeFileSync(run.statePath, '{"run_id": "run-follow", "status": "runn');
    const log = join(run.logsDir, "t1.builder.1.jsonl");
    writeFileSync(log, jsonl(assistantMessage("still working")));

    const follow = startFollow(run, { taskId: "t1" });
    await waitFor(() => follow.output().includes("still working"), "initial content");

    await sleep(POLL_MS * 3);
    expect(follow.output()).toContain("assistant: still working");

    run.writeState("completed", { t1: "merged" });
    await withTimeout(follow.done);
  });
});
