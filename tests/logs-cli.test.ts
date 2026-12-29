import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliDependencies, getUsageText, runCli } from "../src/cli.ts";
import { computeRunHash } from "../src/engine/run-id.ts";
import { writeStateAtomic } from "../src/engine/runner.ts";
import type { RunStatus, StateFileInput, TaskStatus } from "../src/schemas.ts";

// End-to-end coverage of `pato logs` through `runCli`, using isolated temp runs directories.

const ANSI = /\u001b\[/;
const T0 = "2026-12-28T12:00:00.000Z";
const T1 = "2026-12-28T12:00:05.000Z";
const LOCAL_TIME = /\[\d{2}:\d{2}:\d{2}\]/;
const FOLLOW_POLL_MS = 10;

const tempDirs: string[] = [];
const activeFollows: FollowRun[] = [];
let runsRoot = "";

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolves once `predicate` holds, failing with `description` after the timeout. */
async function waitFor(predicate: () => boolean, description: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for: ${description}`);
    }
    await sleep(5);
  }
}

/** Fails the test instead of hanging when a command never settles. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface CapturedRun {
  code: number;
  out: string;
  err: string;
}

/** Runs `pato logs <args>` against the isolated runs root and captures stdout/stderr. */
async function runLogs(
  args: string[],
  overrides: Partial<CliDependencies> = {},
): Promise<CapturedRun> {
  let out = "";
  let err = "";
  const code = await runCli(["logs", ...args], {
    runsDir: runsRoot,
    isTTY: false,
    env: {},
    ...overrides,
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
  });
  return { code, out, err };
}

interface FollowRun {
  done: Promise<CapturedRun>;
  output(): string;
  abort(): void;
}

/** Starts `pato logs <args>` with `--follow` semantics, controlled through an injected AbortSignal. */
function startFollow(
  args: string[],
  options: { isTTY?: boolean; env?: NodeJS.ProcessEnv } = {},
): FollowRun {
  let out = "";
  let err = "";
  const controller = new AbortController();
  const done = runCli(["logs", ...args], {
    runsDir: runsRoot,
    isTTY: options.isTTY ?? false,
    env: options.env ?? {},
    signal: controller.signal,
    followPollIntervalMs: FOLLOW_POLL_MS,
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
  }).then((code) => ({ code, out, err }));
  const follow: FollowRun = {
    done: withTimeout(done, 5000, `pato logs ${args.join(" ")}`),
    output: () => out,
    abort: () => controller.abort(),
  };
  activeFollows.push(follow);
  return follow;
}

interface RunSpec {
  runId: string;
  status: RunStatus;
  startedAt?: string;
  pid?: number | null;
  /** Task ID → status. Defaults to a single pending task `t1`. */
  tasks?: Record<string, TaskStatus>;
  /** File name (relative to `logs/`) → content. Omit to create no `logs/` directory. */
  logs?: Record<string, string>;
}

/** Writes (or rewrites) `state.json` for a run. Used for both fixture creation and status changes. */
function writeRunState(spec: Pick<RunSpec, "runId" | "status" | "startedAt" | "pid" | "tasks">) {
  const runDir = join(runsRoot, spec.runId);
  mkdirSync(runDir, { recursive: true });
  const startedAt = spec.startedAt ?? T0;
  const tasks = spec.tasks ?? { t1: "pending" };
  const state: StateFileInput = {
    run_id: spec.runId,
    status: spec.status,
    stage: spec.status === "planning" ? "planning" : "executing",
    error: null,
    pid: spec.pid ?? null,
    started_at: startedAt,
    updated_at: startedAt,
    tasks: Object.fromEntries(
      Object.entries(tasks).map(([taskId, status]) => [
        taskId,
        {
          status,
          attempts: 1,
          investigated: false,
          worktree: null,
          commit_sha: null,
          last_error: null,
        },
      ]),
    ),
  };
  writeStateAtomic(join(runDir, "state.json"), state);
}

/** Creates a run directory with `state.json`, `tasks.json`, and (when `logs` is given) `logs/`. */
function writeRun(spec: RunSpec): string {
  writeRunState(spec);
  const runDir = join(runsRoot, spec.runId);
  const taskIds = Object.keys(spec.tasks ?? { t1: "pending" });
  writeFileSync(
    join(runDir, "tasks.json"),
    `${JSON.stringify(
      {
        run_id: spec.runId,
        base_branch: "main",
        feature_branch: `feat/${spec.runId}`,
        tasks: taskIds.map((id) => ({
          id,
          title: `Task ${id}`,
          depends_on: [],
          files: [],
          instructions: `Do ${id}.`,
          acceptance_criteria: [],
        })),
      },
      null,
      2,
    )}\n`,
    "utf-8",
  );
  if (spec.logs !== undefined) {
    mkdirSync(join(runDir, "logs"), { recursive: true });
    for (const [name, content] of Object.entries(spec.logs)) {
      writeFileSync(join(runDir, "logs", name), content, "utf-8");
    }
  }
  return runDir;
}

function logPath(runId: string, name: string): string {
  return join(runsRoot, runId, "logs", name);
}

/** Pins a log's modification time so selection tie-breaks never depend on write order. */
function setLogMtime(runId: string, name: string, mtime: Date): void {
  utimesSync(logPath(runId, name), mtime, mtime);
}

/** JSON-lines text: one compact JSON object per line, with a trailing newline. */
function jsonl(...events: unknown[]): string {
  return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
}

/** A complete assistant message event (as written by Pi at message_end). */
function assistantEnd(text: string, timestamp?: string): unknown {
  return {
    type: "message_end",
    ...(timestamp !== undefined ? { timestamp } : {}),
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

/** Every `*_MARK` token printed, de-duplicated and sorted. */
function markersIn(text: string): string[] {
  return [...new Set(text.match(/\b[A-Z][A-Z0-9_]*_MARK\b/g) ?? [])].sort();
}

/** Header lines (`=== ... ===`) in output order. */
function headersIn(text: string): string[] {
  return text.match(/^=== .+ ===$/gm) ?? [];
}

function shortIdOf(runId: string, length = 7): string {
  return computeRunHash(runId).slice(0, length);
}

/** Finds two run IDs whose SHA-256 hashes share the first 4 hex characters (deterministic). */
function findFourCharCollision(): [string, string] {
  const seen = new Map<string, string>();
  for (let i = 0; i < 100_000; i++) {
    const runId = `20261228-120000-logs-collide-${i}`;
    const prefix = computeRunHash(runId).slice(0, 4);
    const earlier = seen.get(prefix);
    if (earlier !== undefined) {
      return [earlier, runId];
    }
    seen.set(prefix, runId);
  }
  throw new Error("no 4-char hash collision found");
}

afterEach(() => {
  for (const follow of activeFollows.splice(0)) {
    follow.abort();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Starts each test with a fresh, empty runs root. */
function freshRunsRoot(): void {
  runsRoot = createTempDir("pato-logs-cli-runs-");
}

/**
 * A run exercising every stage: planner, builder/investigator/reviewer for two tasks, a run-level
 * gate, and the daemon log. Each log contains one `*_MARK` token naming its origin.
 */
const RICH_RUN = "20261228-120100-rich-run";

function writeRichRun(runId = RICH_RUN): string {
  return writeRun({
    runId,
    status: "completed",
    tasks: { t1: "merged", t2: "merged" },
    logs: {
      "planner.jsonl": jsonl(assistantEnd("PLANNER_MARK", T0)),
      "t1.builder.1.jsonl": jsonl(assistantEnd("BUILDER_T1_MARK", T0)),
      "t1.investigator.1.jsonl": jsonl(assistantEnd("INVESTIGATOR_T1_MARK", T0)),
      "t1.reviewer.1.jsonl": jsonl(assistantEnd("REVIEWER_T1_MARK", T0)),
      "t2.builder.1.jsonl": jsonl(assistantEnd("BUILDER_T2_MARK", T0)),
      "gate.1.jsonl": jsonl(assistantEnd("GATE_MARK", T0)),
      "daemon.log": "DAEMON_MARK\n",
    },
  });
}

/** A realistic Pi agent transcript for one builder attempt, covering every rendered event type. */
const AGENT_EVENTS: unknown[] = [
  { type: "session", timestamp: T0, cwd: "/work/api" },
  { type: "turn_start" },
  {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "STREAMDELTA_TOKEN" },
  },
  {
    type: "message_end",
    timestamp: T1,
    message: {
      role: "assistant",
      model: "claude-test",
      provider: "anthropic",
      usage: { input: 120, output: 45, totalTokens: 165, cost: { total: 0.0012 } },
      stopReason: "toolUse",
      content: [
        { type: "text", text: "Reading the file" },
        { type: "toolCall", id: "call-read", name: "read", arguments: { path: "src/api.ts" } },
      ],
    },
  },
  {
    type: "tool_execution_start",
    toolCallId: "call-read",
    toolName: "read",
    args: { path: "src/api.ts" },
  },
  {
    type: "tool_execution_end",
    toolCallId: "call-read",
    toolName: "read",
    result: { content: [{ type: "text", text: "export const api = 1" }] },
    isError: false,
    durationMs: 4,
  },
  {
    type: "tool_execution_start",
    toolCallId: "call-bash",
    toolName: "bash",
    args: { command: "bun test" },
  },
  {
    type: "tool_execution_end",
    toolCallId: "call-bash",
    toolName: "bash",
    result: { content: [{ type: "text", text: "1 test failed" }] },
    isError: true,
  },
  { type: "custom_event_xyz" },
  { type: "error", timestamp: T1, message: "agent stopped" },
];

function writeAgentRun(runId: string): string {
  return writeRun({
    runId,
    status: "completed",
    tasks: { t1: "merged" },
    logs: { "t1.builder.1.jsonl": jsonl(...AGENT_EVENTS) },
  });
}

// ============================================================================
// Omitted <run-id> resolution
// ============================================================================

describe("pato logs: omitted <run-id> resolution", () => {
  test("selects the most recent active run even when a newer completed run exists", async () => {
    freshRunsRoot();
    writeRun({
      runId: "20261228-100000-old-active",
      status: "running",
      tasks: { t1: "running" },
      startedAt: "2026-12-28T10:00:00.000Z",
      logs: { "daemon.log": "OLD_ACTIVE\n" },
    });
    writeRun({
      runId: "20261228-130000-new-done",
      status: "completed",
      tasks: { t1: "merged" },
      startedAt: "2026-12-28T13:00:00.000Z",
      logs: { "daemon.log": "NEW_DONE\n" },
    });

    const result = await runLogs(["--path"]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toBe(`${logPath("20261228-100000-old-active", "daemon.log")}\n`);
  });

  test("selects the newest active run among several active runs", async () => {
    freshRunsRoot();
    const runs: Array<[string, RunStatus, string]> = [
      ["20261228-090000-running-oldest", "running", "2026-12-28T09:00:00.000Z"],
      ["20261228-100000-planning", "planning", "2026-12-28T10:00:00.000Z"],
      ["20261228-110000-awaiting", "awaiting_approval", "2026-12-28T11:00:00.000Z"],
      ["20261228-120000-completed", "completed", "2026-12-28T12:00:00.000Z"],
    ];
    for (const [runId, status, startedAt] of runs) {
      writeRun({ runId, status, startedAt, logs: { "daemon.log": `${runId}\n` } });
    }

    const result = await runLogs(["--path"]);

    expect(result.out).toBe(`${logPath("20261228-110000-awaiting", "daemon.log")}\n`);
  });

  test("treats partial_failure as active", async () => {
    freshRunsRoot();
    writeRun({
      runId: "20261228-110000-partial",
      status: "partial_failure",
      tasks: { t1: "blocked" },
      startedAt: "2026-12-28T11:00:00.000Z",
      logs: { "daemon.log": "PARTIAL\n" },
    });
    writeRun({
      runId: "20261228-120000-completed",
      status: "completed",
      startedAt: "2026-12-28T12:00:00.000Z",
      logs: { "daemon.log": "COMPLETED\n" },
    });

    const result = await runLogs([]);

    expect(result.code).toBe(0);
    expect(result.out).toContain("PARTIAL\n");
    expect(result.out).not.toContain("COMPLETED");
  });

  test("falls back to the most recent run overall when no run is active", async () => {
    freshRunsRoot();
    writeRun({
      runId: "20261228-100000-done-early",
      status: "completed",
      startedAt: "2026-12-28T10:00:00.000Z",
      logs: { "daemon.log": "EARLY\n" },
    });
    writeRun({
      runId: "20261228-120000-aborted-latest",
      status: "aborted",
      startedAt: "2026-12-28T12:00:00.000Z",
      logs: { "daemon.log": "LATEST\n" },
    });
    writeRun({
      runId: "20261228-110000-done-middle",
      status: "completed",
      startedAt: "2026-12-28T11:00:00.000Z",
      logs: { "daemon.log": "MIDDLE\n" },
    });

    const result = await runLogs(["--path"]);

    expect(result.code).toBe(0);
    expect(result.out).toBe(`${logPath("20261228-120000-aborted-latest", "daemon.log")}\n`);
  });

  test("prints the chosen run's logs when the run ID is omitted", async () => {
    freshRunsRoot();
    writeRun({
      runId: "20261228-100000-active-plain",
      status: "awaiting_approval",
      startedAt: "2026-12-28T10:00:00.000Z",
      logs: { "daemon.log": "CHOSEN_LOG\n" },
    });
    writeRun({
      runId: "20261228-130000-newer-done",
      status: "completed",
      startedAt: "2026-12-28T13:00:00.000Z",
      logs: { "daemon.log": "OTHER_LOG\n" },
    });

    const result = await runLogs([]);

    expect(result.code).toBe(0);
    expect(result.out).toContain("CHOSEN_LOG");
    expect(result.out).not.toContain("OTHER_LOG");
  });

  test("exits 1 with a clear error when no runs exist", async () => {
    freshRunsRoot();

    const result = await runLogs([]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(`No pato runs found in ${runsRoot}`);
  });
});

// ============================================================================
// Short-hash <run-id> matching and errors
// ============================================================================

describe("pato logs: <run-id> short-hash matching", () => {
  test("resolves a 7-char lowercase short hash to the canonical run", async () => {
    freshRunsRoot();
    const runId = "20261228-120200-short-lower";
    writeRun({ runId, status: "completed", logs: { "daemon.log": "LOWER\n" } });

    const result = await runLogs([shortIdOf(runId), "--path"]);

    expect(result.code).toBe(0);
    expect(result.out).toBe(`${logPath(runId, "daemon.log")}\n`);
  });

  test("resolves a 4-char uppercase short hash and a 7-char uppercase short hash", async () => {
    freshRunsRoot();
    const runId = "20261228-120201-short-upper";
    writeRun({ runId, status: "completed", logs: { "daemon.log": "UPPER\n" } });

    const fourUpper = await runLogs([shortIdOf(runId, 4).toUpperCase(), "--path"]);
    expect(fourUpper.code).toBe(0);
    expect(fourUpper.out).toBe(`${logPath(runId, "daemon.log")}\n`);

    const sevenUpper = await runLogs([shortIdOf(runId).toUpperCase(), "--path"]);
    expect(sevenUpper.code).toBe(0);
    expect(sevenUpper.out).toBe(`${logPath(runId, "daemon.log")}\n`);
  });

  test("an ambiguous colliding 4-char prefix fails with AMBIGUOUS and lists both runs", async () => {
    freshRunsRoot();
    const [runA, runB] = findFourCharCollision();
    writeRun({ runId: runA, status: "completed", logs: { "daemon.log": "A\n" } });
    writeRun({
      runId: runB,
      status: "running",
      tasks: { t1: "running" },
      logs: { "daemon.log": "B\n" },
    });
    const prefix = computeRunHash(runA).slice(0, 4);

    const result = await runLogs([prefix]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(`Run ID prefix "${prefix}" is ambiguous`);
    expect(result.err).toContain(runA);
    expect(result.err).toContain(runB);
  });

  test("a hex prefix shorter than 4 characters fails with PREFIX_TOO_SHORT", async () => {
    freshRunsRoot();
    const runId = "20261228-120202-too-short";
    writeRun({ runId, status: "completed", logs: { "daemon.log": "X\n" } });

    const result = await runLogs([shortIdOf(runId, 3)]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("too short");
    expect(result.err).toContain("at least 4 hex characters");
  });

  test("an unknown run ID fails with NOT_FOUND", async () => {
    freshRunsRoot();
    const runId = "20261228-120203-known";
    writeRun({ runId, status: "completed", logs: { "daemon.log": "X\n" } });
    const nonMatchingPrefix = computeRunHash(runId).startsWith("0000") ? "1111" : "0000";

    for (const input of ["no-such-run", "zzzz", nonMatchingPrefix]) {
      const result = await runLogs([input]);
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(result.err).toContain(`Run "${input}" not found`);
    }
  });
});

// ============================================================================
// --role / -r / --daemon filtering
// ============================================================================

describe("pato logs: --role, -r, and --daemon filtering", () => {
  const roleCases: Array<{ args: string[]; markers: string[]; label: string }> = [
    { label: "--role planner", args: ["--role", "planner"], markers: ["PLANNER_MARK"] },
    {
      label: "-r builder",
      args: ["-r", "builder"],
      markers: ["BUILDER_T1_MARK", "BUILDER_T2_MARK"],
    },
    { label: "--role reviewer", args: ["--role", "reviewer"], markers: ["REVIEWER_T1_MARK"] },
    { label: "-r gate", args: ["-r", "gate"], markers: ["GATE_MARK"] },
    { label: "--role daemon", args: ["--role", "daemon"], markers: ["DAEMON_MARK"] },
    {
      label: "-r investigator",
      args: ["-r", "investigator"],
      markers: ["INVESTIGATOR_T1_MARK"],
    },
  ];

  for (const testCase of roleCases) {
    test(`${testCase.label} prints only that stage's logs`, async () => {
      freshRunsRoot();
      writeRichRun();

      const result = await runLogs([RICH_RUN, ...testCase.args]);

      expect(result.code).toBe(0);
      expect(result.err).toBe("");
      expect(markersIn(result.out)).toEqual([...testCase.markers].sort());
    });
  }

  test("--daemon is shorthand for --role daemon and prints only daemon.log", async () => {
    freshRunsRoot();
    writeRichRun();

    const shorthand = await runLogs([RICH_RUN, "--daemon"]);
    const explicit = await runLogs([RICH_RUN, "--role", "daemon"]);

    expect(shorthand.code).toBe(0);
    expect(markersIn(shorthand.out)).toEqual(["DAEMON_MARK"]);
    expect(headersIn(shorthand.out)).toEqual(["=== daemon ==="]);
    expect(shorthand.out).toBe(explicit.out);
  });

  test("--daemon combined with -r daemon is not a conflict", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "--daemon", "-r", "daemon"]);

    expect(result.code).toBe(0);
    expect(markersIn(result.out)).toEqual(["DAEMON_MARK"]);
  });

  test("--daemon with a different --role is a conflict error", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "--daemon", "--role", "builder"]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("--daemon conflicts with --role builder");
  });

  test("an unknown role is rejected with the allowed roles listed", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "--role", "bogus"]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain('Unknown log role "bogus"');
    expect(result.err).toContain("Allowed roles:");
    expect(result.err).toContain("planner");
    expect(result.err).toContain("daemon");
  });

  test("role names are matched case-insensitively", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "-r", "BUILDER"]);

    expect(result.code).toBe(0);
    expect(markersIn(result.out)).toEqual(["BUILDER_T1_MARK", "BUILDER_T2_MARK"]);
  });

  test("a role flag without a value is a parse error", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "-r"]);

    expect(result.code).toBe(1);
    expect(result.err).toContain("Missing value for flag -r");
  });

  test("conflicting --role and -r values are rejected", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "--role", "builder", "-r", "planner"]);

    expect(result.code).toBe(1);
    expect(result.err).toContain("Conflicting values for --role and -r");
  });

  test("a role with no matching log exits 1 and names the filter", async () => {
    freshRunsRoot();
    writeRun({
      runId: "20261228-120300-no-gate",
      status: "completed",
      logs: { "daemon.log": "ONLY_DAEMON\n" },
    });

    const result = await runLogs(["20261228-120300-no-gate", "-r", "gate"]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(
      'No log files match --role gate for run "20261228-120300-no-gate".',
    );
  });
});

// ============================================================================
// --task / -t filtering
// ============================================================================

describe("pato logs: --task and -t filtering", () => {
  test("--task and -t both select only that task's logs", async () => {
    freshRunsRoot();
    writeRichRun();

    const long = await runLogs([RICH_RUN, "--task", "t1"]);
    const short = await runLogs([RICH_RUN, "-t", "t1"]);

    for (const result of [long, short]) {
      expect(result.code).toBe(0);
      expect(markersIn(result.out)).toEqual([
        "BUILDER_T1_MARK",
        "INVESTIGATOR_T1_MARK",
        "REVIEWER_T1_MARK",
      ]);
    }
    expect(long.out).toBe(short.out);
  });

  test("--task=<id> long-form value is accepted", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "--task=t2"]);

    expect(result.code).toBe(0);
    expect(markersIn(result.out)).toEqual(["BUILDER_T2_MARK"]);
  });

  test("--role builder with --task t1 combines both filters", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "--role", "builder", "--task", "t1"]);

    expect(result.code).toBe(0);
    expect(markersIn(result.out)).toEqual(["BUILDER_T1_MARK"]);
    expect(headersIn(result.out)).toEqual(["=== builder: t1 [no model response] ==="]);
  });

  test("an unmatched task filter exits 1 with a clear stderr message", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "-t", "nope"]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(`No log files match --task nope for run "${RICH_RUN}".`);
  });

  test("a combined filter with no match names both filters", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "-r", "reviewer", "-t", "t2"]);

    expect(result.code).toBe(1);
    expect(result.err).toContain(
      `No log files match --role reviewer --task t2 for run "${RICH_RUN}".`,
    );
  });

  test("an empty --task value is rejected", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN, "--task="]);

    expect(result.code).toBe(1);
    expect(result.err).toContain("--task must be a non-empty task ID");
  });
});

// ============================================================================
// Default unfiltered display
// ============================================================================

describe("pato logs: default unfiltered display", () => {
  test("prints every stage in chronological order with headers", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(headersIn(result.out)).toEqual([
      "=== planner [no model response] ===",
      "=== builder: t1 [no model response] ===",
      "=== investigator: t1 [no model response] ===",
      "=== reviewer: t1 [no model response] ===",
      "=== builder: t2 [no model response] ===",
      "=== gate [no model response] ===",
      "=== daemon ===",
    ]);
    expect(markersIn(result.out)).toEqual(
      [
        "PLANNER_MARK",
        "BUILDER_T1_MARK",
        "INVESTIGATOR_T1_MARK",
        "REVIEWER_T1_MARK",
        "BUILDER_T2_MARK",
        "GATE_MARK",
        "DAEMON_MARK",
      ].sort(),
    );
  });

  test("separates sections with a blank line and starts with the planner header", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN]);

    expect(result.out.startsWith("=== planner [no model response] ===\n")).toBe(true);
    expect(result.out).toContain("\n\n=== builder: t1 [no model response] ===\n");
    expect(result.out).toContain("\n\n=== daemon ===\nDAEMON_MARK\n");
  });

  test("disambiguates repeated attempts for one task with the attempt number", async () => {
    freshRunsRoot();
    writeRun({
      runId: "20261228-120400-attempts",
      status: "completed",
      tasks: { t1: "merged" },
      logs: {
        "t1.builder.1.jsonl": jsonl(assistantEnd("FIRST_ATTEMPT", T0)),
        "t1.builder.2.jsonl": jsonl(assistantEnd("SECOND_ATTEMPT", T0)),
      },
    });

    const result = await runLogs(["20261228-120400-attempts"]);

    expect(headersIn(result.out)).toEqual([
      "=== builder: t1 (attempt 1) [no model response] ===",
      "=== builder: t1 (attempt 2) [no model response] ===",
    ]);
    expect(result.out.indexOf("FIRST_ATTEMPT")).toBeLessThan(result.out.indexOf("SECOND_ATTEMPT"));
  });
});

// ============================================================================
// JSONL pretty vs --verbose vs --raw
// ============================================================================

describe("pato logs: JSONL pretty-printing, --verbose, and --raw", () => {
  test("pretty mode renders a concise timeline with timestamps, messages, tools, and errors", async () => {
    freshRunsRoot();
    writeAgentRun("20261228-120500-agent-pretty");

    const result = await runLogs(["20261228-120500-agent-pretty", "-r", "builder"]);

    expect(result.code).toBe(0);
    expect(result.out).toMatch(LOCAL_TIME);
    expect(result.out).toContain("session started");
    expect(result.out).toContain("assistant: Reading the file");
    expect(result.out).toContain("tool read src/api.ts");
    expect(result.out).toContain("tool bash bun test");
    expect(result.out).toContain("error: tool bash failed");
    expect(result.out).toContain("  1 test failed\n");
    expect(result.out).toContain("error: agent stopped");
  });

  test("pretty mode skips streaming deltas, successful tool output, arguments, and metadata", async () => {
    freshRunsRoot();
    writeAgentRun("20261228-120501-agent-quiet");

    const result = await runLogs(["20261228-120501-agent-quiet", "-r", "builder"]);

    expect(result.out).not.toContain("STREAMDELTA_TOKEN");
    expect(result.out).not.toContain("export const api = 1");
    expect(result.out).not.toContain('"path": "src/api.ts"');
    expect(result.out).not.toContain("meta:");
    expect(result.out).not.toContain("model=claude-test");
    expect(result.out).not.toContain("custom_event_xyz");
  });

  test("--verbose adds tool arguments, tool output, and metadata", async () => {
    freshRunsRoot();
    writeAgentRun("20261228-120502-agent-verbose");

    const result = await runLogs(["20261228-120502-agent-verbose", "--verbose", "-r", "builder"]);

    expect(result.code).toBe(0);
    expect(result.out).toContain("session started cwd=/work/api");
    expect(result.out).toContain('"path": "src/api.ts"');
    expect(result.out).toContain('"command": "bun test"');
    expect(result.out).toContain("tool read done in 4ms");
    expect(result.out).toContain("export const api = 1");
    expect(result.out).toContain("model=claude-test");
    expect(result.out).toContain("tokens in=120 out=45 total=165");
    expect(result.out).toContain("cost=$0.0012");
    expect(result.out).toContain("stopReason=toolUse");
    expect(result.out).toContain("event custom_event_xyz");
    expect(result.out).toContain("error: tool bash failed");
  });

  test("-v is the short form of --verbose", async () => {
    freshRunsRoot();
    writeAgentRun("20261228-120503-agent-short-v");

    const long = await runLogs(["20261228-120503-agent-short-v", "--verbose"]);
    const short = await runLogs(["20261228-120503-agent-short-v", "-v"]);

    expect(short.out).toBe(long.out);
    expect(short.out).toContain("export const api = 1");
  });

  test("--raw prints the file byte-for-byte with no headers and no ANSI", async () => {
    freshRunsRoot();
    const runId = "20261228-120504-agent-raw";
    const content = jsonl(...AGENT_EVENTS);
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "t1.builder.1.jsonl": content },
    });

    const result = await runLogs([runId, "--raw", "-r", "builder"], { isTTY: true, env: {} });

    expect(result.code).toBe(0);
    expect(result.out).toBe(content);
    expect(result.out).not.toContain("===");
    expect(result.out).not.toMatch(ANSI);
  });

  test("--raw keeps the raw JSON even when --verbose is also given", async () => {
    freshRunsRoot();
    const runId = "20261228-120505-agent-raw-verbose";
    const content = jsonl(assistantEnd("RAW_VERBOSE", T0));
    writeRun({ runId, status: "completed", logs: { "t1.builder.1.jsonl": content } });

    const result = await runLogs([runId, "--raw", "--verbose"]);

    expect(result.out).toBe(content);
  });

  test("--raw concatenates multiple files in chronological order with no separator", async () => {
    freshRunsRoot();
    const runId = "20261228-120506-raw-multi";
    const planner = jsonl(assistantEnd("PLANNER_MARK", T0));
    const builder = jsonl(assistantEnd("BUILDER_T1_MARK", T0));
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "planner.jsonl": planner, "t1.builder.1.jsonl": builder },
    });

    const result = await runLogs([runId, "--raw"]);

    expect(result.out).toBe(planner + builder);
  });

  test("--raw with a stage filter prints only that file", async () => {
    freshRunsRoot();
    const runId = "20261228-120507-raw-filter";
    const builder = jsonl(assistantEnd("BUILDER_T1_MARK", T0));
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: {
        "planner.jsonl": jsonl(assistantEnd("PLANNER_MARK", T0)),
        "t1.builder.1.jsonl": builder,
      },
    });

    const result = await runLogs([runId, "--raw", "-r", "builder"]);

    expect(result.out).toBe(builder);
  });
});

// ============================================================================
// Plain-text .log passthrough
// ============================================================================

describe("pato logs: plain-text .log passthrough", () => {
  test("daemon.log is printed verbatim under its header", async () => {
    freshRunsRoot();
    const runId = "20261228-120600-daemon-text";
    const content =
      "2026-12-28 12:00:00 starting run {not: json}\nDaemon finished with status: completed\n";
    writeRun({ runId, status: "completed", logs: { "daemon.log": content } });

    const result = await runLogs([runId, "--daemon"]);

    expect(result.code).toBe(0);
    expect(result.out).toBe(`=== daemon ===\n${content}`);
  });

  test("--raw prints daemon.log exactly as written", async () => {
    freshRunsRoot();
    const runId = "20261228-120601-daemon-raw";
    const content = "line one\nline two\n";
    writeRun({ runId, status: "completed", logs: { "daemon.log": content } });

    const result = await runLogs([runId, "--raw"]);

    expect(result.out).toBe(content);
  });

  test("plan.log is passed through as the planner stage", async () => {
    freshRunsRoot();
    const runId = "20261228-120602-plan-log";
    const content = "Planning started\nPlanner wrote 2 tasks\n";
    writeRun({ runId, status: "awaiting_approval", logs: { "plan.log": content } });

    const result = await runLogs([runId, "-r", "planner"]);

    expect(result.code).toBe(0);
    expect(result.out).toBe(`=== planner ===\n${content}`);
    expect((await runLogs([runId, "--path"])).out).toBe(`${logPath(runId, "plan.log")}\n`);
  });

  test("gate.log is passed through as the gate stage", async () => {
    freshRunsRoot();
    const runId = "20261228-120603-gate-log";
    const content = "gate: lint passed\ngate: tests failed\n";
    writeRun({ runId, status: "completed", logs: { "gate.log": content } });

    const result = await runLogs([runId, "-r", "gate"]);

    expect(result.code).toBe(0);
    expect(result.out).toBe(`=== gate ===\n${content}`);
  });

  test("plain text is not reinterpreted as JSON even when it looks like an event", async () => {
    freshRunsRoot();
    const runId = "20261228-120604-text-json-lookalike";
    const content = '{"type":"message_end","message":{"role":"assistant"}}\n';
    writeRun({ runId, status: "completed", logs: { "daemon.log": content } });

    const result = await runLogs([runId, "--daemon"]);

    expect(result.out).toBe(`=== daemon ===\n${content}`);
  });
});

// ============================================================================
// Resilience: empty, missing, malformed, and partial logs
// ============================================================================

describe("pato logs: resilience to empty, missing, and malformed logs", () => {
  test("an empty log prints its header with no body and exits 0", async () => {
    freshRunsRoot();
    const runId = "20261228-120700-empty-builder";
    writeRun({
      runId,
      status: "running",
      tasks: { t1: "running" },
      logs: { "t1.builder.1.jsonl": "" },
    });

    const result = await runLogs([runId]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toBe("=== builder: t1 [no model response] ===\n");
  });

  test("--raw on an empty log prints nothing", async () => {
    freshRunsRoot();
    const runId = "20261228-120701-empty-raw";
    writeRun({ runId, status: "completed", logs: { "t1.builder.1.jsonl": "", "daemon.log": "" } });

    const result = await runLogs([runId, "--raw"]);

    expect(result.code).toBe(0);
    expect(result.out).toBe("");
  });

  test("a run whose logs are all empty exits 0", async () => {
    freshRunsRoot();
    const runId = "20261228-120702-all-empty";
    writeRun({
      runId,
      status: "completed",
      logs: { "planner.jsonl": "", "daemon.log": "" },
    });

    const result = await runLogs([runId]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(headersIn(result.out)).toEqual([
      "=== planner [no model response] ===",
      "=== daemon ===",
    ]);
  });

  test("a run with no logs/ directory exits 0 with a clear message", async () => {
    freshRunsRoot();
    const runId = "20261228-120703-no-logs-dir";
    writeRun({ runId, status: "awaiting_approval" });

    const result = await runLogs([runId]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toBe(`No log files found for run "${runId}".\n`);
  });

  test("a missing logs/ directory is an error for --path and for a filter, and a message for --list", async () => {
    freshRunsRoot();
    const runId = "20261228-120704-no-logs-modes";
    writeRun({ runId, status: "awaiting_approval" });

    const path = await runLogs([runId, "--path"]);
    expect(path.code).toBe(1);
    expect(path.out).toBe("");
    expect(path.err).toContain(`No log files found for run "${runId}".`);

    const filtered = await runLogs([runId, "-r", "builder"]);
    expect(filtered.code).toBe(1);
    expect(filtered.err).toContain(`No log files match --role builder for run "${runId}".`);

    const list = await runLogs([runId, "--list"]);
    expect(list.code).toBe(0);
    expect(list.out).toBe(`No log files found for run "${runId}".\n`);
  });

  test("malformed and partial JSONL lines are printed as text while valid events still render", async () => {
    freshRunsRoot();
    const runId = "20261228-120705-malformed";
    const content = [
      JSON.stringify(assistantEnd("GOOD_BEFORE", T0)),
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"te',
      "not json at all",
      "[1,2,3]",
      '{"no":"type field"}',
      "42",
      JSON.stringify(assistantEnd("GOOD_AFTER", T0)),
      "",
    ].join("\n");
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "t1.builder.1.jsonl": content },
    });

    const result = await runLogs([runId, "-r", "builder"]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain("assistant: GOOD_BEFORE");
    expect(result.out).toContain(
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"te',
    );
    expect(result.out).toContain("not json at all");
    expect(result.out).toContain("[1,2,3]");
    expect(result.out).toContain("assistant: GOOD_AFTER");
  });

  test("a final partially written line with no trailing newline does not crash", async () => {
    freshRunsRoot();
    const runId = "20261228-120706-partial-tail";
    const complete = JSON.stringify(assistantEnd("COMPLETE_LINE", T0));
    const partial =
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"PART';
    writeRun({
      runId,
      status: "running",
      tasks: { t1: "running" },
      logs: { "t1.builder.1.jsonl": `${complete}\n${partial}` },
    });

    const result = await runLogs([runId]);

    expect(result.code).toBe(0);
    expect(result.out).toContain("assistant: COMPLETE_LINE");
    expect(result.out).toContain(partial);
  });

  test("--raw keeps malformed lines exactly as written", async () => {
    freshRunsRoot();
    const runId = "20261228-120707-raw-malformed";
    const content = 'oops {\n{"type":"turn_start"}\n';
    writeRun({ runId, status: "completed", logs: { "t1.builder.1.jsonl": content } });

    const result = await runLogs([runId, "--raw"]);

    expect(result.out).toBe(content);
  });

  test("a task filter that matches nothing on a healthy run is a clean error, not a crash", async () => {
    freshRunsRoot();
    const runId = "20261228-120708-healthy";
    writeRun({ runId, status: "completed", logs: { "daemon.log": "OK\n" } });

    const result = await runLogs([runId, "-t", "t9"]);

    expect(result.code).toBe(1);
    expect(result.err).toContain("No log files match --task t9");
  });
});

// ============================================================================
// --list / -l
// ============================================================================

describe("pato logs: --list and -l", () => {
  const LIST_RUN = "20261228-120800-list";
  const BUILDER_JSON = JSON.stringify(assistantEnd("LIST_CONTENT_MARK", T0));
  // Exactly 2048 bytes (one JSON line plus padding and its newline) so the SIZE column reads "2.0 KB".
  const BUILDER_CONTENT = `${BUILDER_JSON}${" ".repeat(2047 - BUILDER_JSON.length)}\n`;
  const DAEMON_CONTENT = "daemon line 1\ndaemon line 2\n";

  function writeListRun(): void {
    freshRunsRoot();
    writeRun({
      runId: LIST_RUN,
      status: "completed",
      tasks: { t1: "merged", t2: "merged" },
      logs: {
        "t1.builder.1.jsonl": BUILDER_CONTENT,
        "t2.reviewer.1.jsonl": jsonl(assistantEnd("REVIEW_LIST", T0)),
        "daemon.log": DAEMON_CONTENT,
      },
    });
  }

  test("lists role, task, format, size, modified time, and path for each log", async () => {
    writeListRun();

    const result = await runLogs([LIST_RUN, "--list"]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    const lines = result.out.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ROLE\s+TASK\s+FORMAT\s+SIZE\s+MODIFIED\s+PATH$/);
    expect(lines).toHaveLength(4);

    const builderLine = lines.find((line) =>
      line.includes(logPath(LIST_RUN, "t1.builder.1.jsonl")),
    );
    expect(builderLine).toBeDefined();
    expect(builderLine).toMatch(/^builder\s+t1\s+jsonl\s+2\.0 KB\s+/);
    expect(builderLine).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);

    const daemonLine = lines.find((line) => line.includes(logPath(LIST_RUN, "daemon.log")));
    expect(daemonLine).toBeDefined();
    expect(daemonLine).toMatch(/^daemon\s+-\s+text\s+28 B\s+/);

    const reviewerLine = lines.find((line) => line.includes("t2.reviewer.1.jsonl"));
    expect(reviewerLine).toMatch(/^reviewer\s+t2\s+jsonl\s+/);
  });

  test("does not print any log contents", async () => {
    writeListRun();

    const result = await runLogs([LIST_RUN, "-l"]);

    expect(result.out).not.toContain("LIST_CONTENT_MARK");
    expect(result.out).not.toContain("REVIEW_LIST");
    expect(result.out).not.toContain("daemon line 1");
    expect(result.out).not.toContain("===");
  });

  test("-l is the short form of --list", async () => {
    writeListRun();

    const long = await runLogs([LIST_RUN, "--list"]);
    const short = await runLogs([LIST_RUN, "-l"]);

    expect(short.out).toBe(long.out);
  });

  test("honours --role and --task filters", async () => {
    writeListRun();

    const byRole = await runLogs([LIST_RUN, "--list", "--role", "daemon"]);
    expect(byRole.out.trimEnd().split("\n")).toHaveLength(2);
    expect(byRole.out).toContain("daemon.log");
    expect(byRole.out).not.toContain("t1.builder");

    const byTask = await runLogs([LIST_RUN, "--list", "-t", "t2"]);
    expect(byTask.out).toContain("t2.reviewer.1.jsonl");
    expect(byTask.out).not.toContain("t1.builder");
    expect(byTask.out).not.toContain("daemon.log");
  });

  test("is not printed with color even on a TTY", async () => {
    writeListRun();

    const result = await runLogs([LIST_RUN, "--list"], { isTTY: true, env: {} });

    expect(result.out).not.toMatch(ANSI);
  });

  test("cannot be combined with --path, --raw, --verbose, --tail, or --follow", async () => {
    writeListRun();

    const withPath = await runLogs([LIST_RUN, "--list", "--path"]);
    expect(withPath.code).toBe(1);
    expect(withPath.err).toContain("--list and --path cannot be used together");

    const withRaw = await runLogs([LIST_RUN, "--list", "--raw"]);
    expect(withRaw.code).toBe(1);
    expect(withRaw.err).toContain("--list cannot be combined with --raw");

    const withVerbose = await runLogs([LIST_RUN, "--list", "-v"]);
    expect(withVerbose.code).toBe(1);
    expect(withVerbose.err).toContain("--list cannot be combined with --verbose");

    const withTail = await runLogs([LIST_RUN, "--list", "-n", "1"]);
    expect(withTail.code).toBe(1);
    expect(withTail.err).toContain("--list cannot be combined with --tail");

    const withFollow = await runLogs([LIST_RUN, "--list", "-f"]);
    expect(withFollow.code).toBe(1);
    expect(withFollow.err).toContain("--list cannot be combined with --follow");
  });
});

// ============================================================================
// --path
// ============================================================================

describe("pato logs: --path", () => {
  const PATH_RUN = "20261228-120900-paths";

  function writePathRun(): void {
    freshRunsRoot();
    writeRun({
      runId: PATH_RUN,
      status: "completed",
      tasks: { t1: "merged", t2: "merged" },
      logs: {
        "planner.jsonl": jsonl(assistantEnd("PLANNER_MARK", T0)),
        "t1.builder.1.jsonl": jsonl(assistantEnd("BUILDER_T1_MARK", T0)),
        "t2.builder.1.jsonl": jsonl(assistantEnd("BUILDER_T2_MARK", T0)),
        "daemon.log": "DAEMON_MARK\n",
      },
    });
  }

  test("prints one absolute path per line in stage order with no headers", async () => {
    writePathRun();

    const result = await runLogs([PATH_RUN, "--path"]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toBe(
      [
        logPath(PATH_RUN, "planner.jsonl"),
        logPath(PATH_RUN, "t1.builder.1.jsonl"),
        logPath(PATH_RUN, "t2.builder.1.jsonl"),
        logPath(PATH_RUN, "daemon.log"),
      ]
        .map((path) => `${path}\n`)
        .join(""),
    );
    expect(result.out).not.toContain("===");
    expect(result.out).not.toContain("_MARK");
  });

  test("prints no ANSI codes even on a TTY", async () => {
    writePathRun();

    const result = await runLogs([PATH_RUN, "--path"], { isTTY: true, env: {} });

    expect(result.out).not.toMatch(ANSI);
  });

  test("honours --role and --task filters", async () => {
    writePathRun();

    const byRoleAndTask = await runLogs([PATH_RUN, "--path", "-r", "builder", "-t", "t1"]);
    expect(byRoleAndTask.out).toBe(`${logPath(PATH_RUN, "t1.builder.1.jsonl")}\n`);

    const daemon = await runLogs([PATH_RUN, "--path", "--daemon"]);
    expect(daemon.out).toBe(`${logPath(PATH_RUN, "daemon.log")}\n`);
  });

  test("a filter that matches nothing is an error for scripts", async () => {
    writePathRun();

    const result = await runLogs([PATH_RUN, "--path", "-r", "gate"]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(`No log files match --role gate for run "${PATH_RUN}".`);
  });
});

// ============================================================================
// --tail / -n
// ============================================================================

describe("pato logs: --tail / -n", () => {
  test("keeps only the last N rendered entries of a JSONL log", async () => {
    freshRunsRoot();
    const runId = "20261228-121000-tail-jsonl";
    // A skipped streaming delta after the last assistant message: `-n` counts rendered entries,
    // not raw lines, so M4 and M5 must still be the two entries shown.
    const skippedDelta = {
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "SKIPPED_DELTA" },
    };
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: {
        "t1.builder.1.jsonl": jsonl(
          assistantEnd("M1", T0),
          assistantEnd("M2", T0),
          assistantEnd("M3", T0),
          assistantEnd("M4", T0),
          assistantEnd("M5", T0),
          skippedDelta,
        ),
      },
    });

    const result = await runLogs([runId, "-n", "2", "-r", "builder"]);

    expect(result.code).toBe(0);
    expect(result.out).toContain("assistant: M4");
    expect(result.out).toContain("assistant: M5");
    expect(result.out).not.toContain("M3");
    expect(result.out).not.toContain("M1");
    expect(result.out).not.toContain("SKIPPED_DELTA");
    expect(result.out.match(/assistant:/g)).toHaveLength(2);
  });

  test("--tail=<n> long form matches -n", async () => {
    freshRunsRoot();
    const runId = "20261228-121001-tail-equals";
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "t1.builder.1.jsonl": jsonl(assistantEnd("A1", T0), assistantEnd("A2", T0)) },
    });

    const result = await runLogs([runId, "--tail=1"]);

    expect(result.out).toContain("assistant: A2");
    expect(result.out).not.toContain("A1");
  });

  test("applies to each matched log separately", async () => {
    freshRunsRoot();
    const runId = "20261228-121002-tail-per-log";
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged", t2: "merged" },
      logs: {
        "t1.builder.1.jsonl": jsonl(assistantEnd("T1_OLD", T0), assistantEnd("T1_NEW", T0)),
        "t2.builder.1.jsonl": jsonl(assistantEnd("T2_OLD", T0), assistantEnd("T2_NEW", T0)),
      },
    });

    const result = await runLogs([runId, "-n", "1"]);

    expect(result.out).toContain("T1_NEW");
    expect(result.out).toContain("T2_NEW");
    expect(result.out).not.toContain("T1_OLD");
    expect(result.out).not.toContain("T2_OLD");
  });

  test("keeps only the last N lines of a plain-text .log", async () => {
    freshRunsRoot();
    const runId = "20261228-121003-tail-text";
    writeRun({ runId, status: "completed", logs: { "daemon.log": "L1\nL2\nL3\n" } });

    const result = await runLogs([runId, "-n", "1", "--daemon"]);

    expect(result.out).toBe("=== daemon ===\nL3\n");
  });

  test("--raw keeps only the last N raw lines", async () => {
    freshRunsRoot();
    const runId = "20261228-121004-tail-raw";
    const lines = ['{"type":"a"}', '{"type":"b"}', '{"type":"c"}', '{"type":"d"}'];
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "t1.builder.1.jsonl": `${lines.join("\n")}\n` },
    });

    const result = await runLogs([runId, "--raw", "-n", "2"]);

    expect(result.out).toBe(`${lines[2]}\n${lines[3]}\n`);
  });

  test("-n 0 shows none of the content", async () => {
    freshRunsRoot();
    const runId = "20261228-121005-tail-zero";
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "t1.builder.1.jsonl": jsonl(assistantEnd("ZERO_CONTENT", T0)) },
    });

    const result = await runLogs([runId, "-n", "0"]);

    expect(result.code).toBe(0);
    expect(result.out).not.toContain("ZERO_CONTENT");
  });

  test("a count larger than the log shows everything", async () => {
    freshRunsRoot();
    const runId = "20261228-121006-tail-large";
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "t1.builder.1.jsonl": jsonl(assistantEnd("ONLY_ONE", T0)) },
    });

    const result = await runLogs([runId, "-n", "50"]);

    expect(result.out).toContain("assistant: ONLY_ONE");
  });

  for (const badValue of ["-1", "abc", "1.5", ""]) {
    test(`an invalid --tail value ${JSON.stringify(badValue)} is rejected`, async () => {
      freshRunsRoot();
      const runId = "20261228-121007-tail-invalid";
      writeRun({ runId, status: "completed", logs: { "daemon.log": "X\n" } });

      const result = await runLogs([runId, `--tail=${badValue}`]);

      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(result.err).toContain(`--tail must be a non-negative integer, got "${badValue}"`);
    });
  }

  test("-n -1 is rejected with the documented message", async () => {
    freshRunsRoot();
    const runId = "20261228-121008-tail-neg";
    writeRun({ runId, status: "completed", logs: { "daemon.log": "X\n" } });

    const result = await runLogs([runId, "-n", "-1"]);

    expect(result.code).toBe(1);
    expect(result.err).toContain('--tail must be a non-negative integer, got "-1"');
  });

  test("-n abc is rejected", async () => {
    freshRunsRoot();
    const runId = "20261228-121009-tail-abc";
    writeRun({ runId, status: "completed", logs: { "daemon.log": "X\n" } });

    const result = await runLogs([runId, "-n", "abc"]);

    expect(result.code).toBe(1);
    expect(result.err).toContain('--tail must be a non-negative integer, got "abc"');
  });

  test("-n without a value is a parse error", async () => {
    freshRunsRoot();
    const runId = "20261228-121010-tail-missing";
    writeRun({ runId, status: "completed", logs: { "daemon.log": "X\n" } });

    const result = await runLogs([runId, "-n"]);

    expect(result.code).toBe(1);
    expect(result.err).toContain("Missing value for flag -n");
  });
});

// ============================================================================
// --follow / -f (CLI integration, short poll interval)
// ============================================================================

describe("pato logs: --follow", () => {
  test("streams JSONL events as they are appended, then exits once the run completes", async () => {
    freshRunsRoot();
    const runId = "20261228-121100-follow-live";
    writeRun({
      runId,
      status: "running",
      tasks: { t1: "running" },
      logs: { "t1.builder.1.jsonl": jsonl(assistantEnd("FIRST_LIVE", T0)) },
    });

    const follow = startFollow([runId, "--follow"]);
    await waitFor(() => follow.output().includes("assistant: FIRST_LIVE"), "first live event");
    expect(follow.output()).toContain("=== builder: t1 ===");

    appendFileSync(logPath(runId, "t1.builder.1.jsonl"), jsonl(assistantEnd("SECOND_LIVE", T0)));
    await waitFor(() => follow.output().includes("assistant: SECOND_LIVE"), "appended event");

    writeRunState({ runId, status: "completed", tasks: { t1: "merged" } });
    const result = await follow.done;

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out.match(/=== builder: t1 ===/g)).toHaveLength(1);
    expect(result.out.indexOf("FIRST_LIVE")).toBeLessThan(result.out.indexOf("SECOND_LIVE"));
  });

  test("holds back a partially written line until its newline arrives", async () => {
    freshRunsRoot();
    const runId = "20261228-121101-follow-partial";
    const logFile = "t1.builder.1.jsonl";
    writeRun({ runId, status: "running", tasks: { t1: "running" }, logs: { [logFile]: "" } });

    const follow = startFollow([runId, "-f"]);
    appendFileSync(
      logPath(runId, logFile),
      '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"SPLIT_',
    );
    await sleep(80);
    expect(follow.output()).not.toContain("SPLIT_");

    appendFileSync(logPath(runId, logFile), 'MARK"}]}}\n');
    await waitFor(() => follow.output().includes("assistant: SPLIT_MARK"), "completed split line");

    follow.abort();
    const result = await follow.done;
    expect(result.code).toBe(0);
    expect(result.out).toContain("assistant: SPLIT_MARK");
  });

  test("--raw streams appended lines exactly as written", async () => {
    freshRunsRoot();
    const runId = "20261228-121102-follow-raw";
    const logFile = "t1.builder.1.jsonl";
    const initial = `${JSON.stringify(assistantEnd("RAW_ONE", T0))}\n`;
    writeRun({ runId, status: "running", tasks: { t1: "running" }, logs: { [logFile]: initial } });

    const follow = startFollow([runId, "--follow", "--raw", "-r", "builder"]);
    await waitFor(() => follow.output().includes("RAW_ONE"), "initial raw line");

    const appended = `${JSON.stringify(assistantEnd("RAW_TWO", T0))}\n`;
    appendFileSync(logPath(runId, logFile), appended);
    await waitFor(() => follow.output().includes("RAW_TWO"), "appended raw line");

    writeRunState({ runId, status: "completed", tasks: { t1: "merged" } });
    const result = await follow.done;

    expect(result.code).toBe(0);
    expect(result.out).toBe(initial + appended);
    expect(result.out).not.toContain("===");
  });

  test("prioritizes the active task's current log when no filter is given", async () => {
    freshRunsRoot();
    const runId = "20261228-121103-follow-active";
    writeRun({
      runId,
      status: "running",
      tasks: { t1: "merged", t2: "running" },
      logs: {
        "planner.jsonl": jsonl(assistantEnd("PLANNER_DONE", T0)),
        "t1.builder.1.jsonl": jsonl(assistantEnd("TASK_ONE_DONE", T0)),
        "t2.builder.1.jsonl": jsonl(assistantEnd("ACTIVE_TASK_TWO", T0)),
      },
    });
    // The active task's log is the oldest file; finished logs are newer. A fallback that simply
    // follows the most recently modified log would pick the planner instead of t2.
    setLogMtime(runId, "t2.builder.1.jsonl", new Date("2026-12-28T12:00:00.000Z"));
    setLogMtime(runId, "t1.builder.1.jsonl", new Date("2026-12-28T12:05:00.000Z"));
    setLogMtime(runId, "planner.jsonl", new Date("2026-12-28T12:10:00.000Z"));

    const follow = startFollow([runId, "-f"]);
    await waitFor(() => follow.output().includes("ACTIVE_TASK_TWO"), "active task output");

    expect(headersIn(follow.output())).toEqual(["=== builder: t2 ==="]);
    expect(follow.output()).not.toContain("PLANNER_DONE");
    expect(follow.output()).not.toContain("TASK_ONE_DONE");

    follow.abort();
    expect((await follow.done).code).toBe(0);
  });

  test("a failed run follows the blocked task's log and returns immediately", async () => {
    freshRunsRoot();
    const runId = "20261228-121104-follow-failed";
    writeRun({
      runId,
      status: "partial_failure",
      pid: null,
      tasks: { t1: "blocked", t2: "merged" },
      logs: {
        "t1.builder.1.jsonl": jsonl(assistantEnd("BLOCKED_OUTPUT", T0)),
        "t2.builder.1.jsonl": jsonl(assistantEnd("MERGED_OUTPUT", T0)),
      },
    });
    // The blocked task's log is older than the merged task's log, so mtime alone would pick t2.
    setLogMtime(runId, "t1.builder.1.jsonl", new Date("2026-12-28T12:00:00.000Z"));
    setLogMtime(runId, "t2.builder.1.jsonl", new Date("2026-12-28T12:10:00.000Z"));

    let out = "";
    const code = await withTimeout(
      runCli(["logs", runId, "-f"], {
        runsDir: runsRoot,
        isTTY: false,
        env: {},
        followPollIntervalMs: FOLLOW_POLL_MS,
        stdout: (text: string) => {
          out += text;
        },
        stderr: () => {},
      }),
      2000,
      "follow of a failed run",
    );
    expect(code).toBe(0);
    expect(out).toContain("assistant: BLOCKED_OUTPUT");
    expect(out).not.toContain("MERGED_OUTPUT");
  });

  test("the abort signal stops the follow cleanly and nothing is printed afterwards", async () => {
    freshRunsRoot();
    const runId = "20261228-121105-follow-abort";
    const logFile = "t1.builder.1.jsonl";
    writeRun({
      runId,
      status: "running",
      tasks: { t1: "running" },
      logs: { [logFile]: jsonl(assistantEnd("BEFORE_ABORT", T0)) },
    });

    const follow = startFollow([runId, "-f"]);
    await waitFor(() => follow.output().includes("assistant: BEFORE_ABORT"), "pre-abort output");

    follow.abort();
    const result = await follow.done;
    expect(result.code).toBe(0);
    const frozen = result.out;

    appendFileSync(logPath(runId, logFile), jsonl(assistantEnd("AFTER_ABORT", T0)));
    await sleep(60);
    expect(follow.output()).toBe(frozen);
    expect(frozen).not.toContain("AFTER_ABORT");
  });

  test("Ctrl-C (SIGINT) ends the follow when no signal is injected", async () => {
    freshRunsRoot();
    const runId = "20261228-121106-follow-sigint";
    writeRun({
      runId,
      status: "running",
      tasks: { t1: "running" },
      logs: { "t1.builder.1.jsonl": jsonl(assistantEnd("BEFORE_SIGINT", T0)) },
    });

    let out = "";
    const done = runCli(["logs", runId, "-f"], {
      runsDir: runsRoot,
      isTTY: false,
      env: {},
      followPollIntervalMs: FOLLOW_POLL_MS,
      stdout: (text: string) => {
        out += text;
      },
      stderr: () => {},
    });
    await waitFor(() => out.includes("assistant: BEFORE_SIGINT"), "pre-signal output");

    process.emit("SIGINT");

    expect(await withTimeout(done, 3000, "follow after SIGINT")).toBe(0);
  });

  test("exits automatically when the followed task finishes while the run keeps going", async () => {
    freshRunsRoot();
    const runId = "20261228-121107-follow-task";
    const logFile = "t1.builder.1.jsonl";
    writeRun({
      runId,
      status: "running",
      tasks: { t1: "running", t2: "running" },
      logs: { [logFile]: jsonl(assistantEnd("TASK_START", T0)) },
    });

    const follow = startFollow([runId, "--task", "t1", "-f"]);
    await waitFor(() => follow.output().includes("assistant: TASK_START"), "task output");

    appendFileSync(logPath(runId, logFile), jsonl(assistantEnd("TASK_FINAL", T0)));
    writeRunState({ runId, status: "running", tasks: { t1: "merged", t2: "running" } });

    const result = await follow.done;
    expect(result.code).toBe(0);
    expect(result.out).toContain("assistant: TASK_FINAL");
  });

  test("follows only the requested stage and waits for its file to appear", async () => {
    freshRunsRoot();
    const runId = "20261228-121108-follow-late-gate";
    writeRun({ runId, status: "running", tasks: { t1: "verifying" }, logs: {} });

    const follow = startFollow([runId, "-f", "-r", "gate"]);
    await sleep(40);
    expect(follow.output()).toBe("");

    writeFileSync(logPath(runId, "gate.1.jsonl"), jsonl(assistantEnd("GATE_LATE", T0)));
    await waitFor(() => follow.output().includes("assistant: GATE_LATE"), "gate output");
    expect(follow.output()).toContain("=== gate ===");

    writeRunState({ runId, status: "completed", tasks: { t1: "merged" } });
    expect((await follow.done).code).toBe(0);
  });

  test("a finished run prints its existing output and returns immediately", async () => {
    freshRunsRoot();
    const runId = "20261228-121109-follow-finished";
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "t1.builder.1.jsonl": jsonl(assistantEnd("ALREADY_DONE", T0)) },
    });

    const started = Date.now();
    const result = await runLogs([runId, "-f"], { followPollIntervalMs: FOLLOW_POLL_MS });

    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.code).toBe(0);
    expect(result.out).toContain("assistant: ALREADY_DONE");
  });

  test("--tail applies to the initial output of a follow", async () => {
    freshRunsRoot();
    const runId = "20261228-121110-follow-tail";
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: {
        "t1.builder.1.jsonl": jsonl(
          assistantEnd("OLD_ONE", T0),
          assistantEnd("OLD_TWO", T0),
          assistantEnd("NEWEST", T0),
        ),
      },
    });

    const result = await runLogs([runId, "-f", "-n", "1"], {
      followPollIntervalMs: FOLLOW_POLL_MS,
    });

    expect(result.out).toContain("assistant: NEWEST");
    expect(result.out).not.toContain("OLD_TWO");
  });
});

// ============================================================================
// ANSI color detection
// ============================================================================

describe("pato logs: ANSI color handling", () => {
  const COLOR_RUN = "20261228-121200-color";
  const HEADER_STYLE = "\u001b[1m\u001b[36m=== builder: t1 [anthropic/claude-test] ===\u001b[0m";

  function writeColorRun(): void {
    freshRunsRoot();
    writeRun({
      runId: COLOR_RUN,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "t1.builder.1.jsonl": jsonl(...AGENT_EVENTS) },
    });
  }

  test("ANSI styling is present when stdout is a TTY and NO_COLOR is unset", async () => {
    writeColorRun();

    const result = await runLogs([COLOR_RUN], { isTTY: true, env: {} });

    expect(result.out).toMatch(ANSI);
    expect(result.out).toContain(HEADER_STYLE);
  });

  test("ANSI styling is stripped when stdout is not a TTY", async () => {
    writeColorRun();

    const result = await runLogs([COLOR_RUN], { isTTY: false, env: {} });

    expect(result.out).not.toMatch(ANSI);
    expect(result.out).toContain("=== builder: t1 [anthropic/claude-test] ===");
  });

  test("ANSI styling is stripped when NO_COLOR is set to a non-empty value", async () => {
    writeColorRun();

    const result = await runLogs([COLOR_RUN], { isTTY: true, env: { NO_COLOR: "1" } });

    expect(result.out).not.toMatch(ANSI);
    expect(result.out).toContain("assistant: Reading the file");
  });

  test("an empty NO_COLOR does not disable color", async () => {
    writeColorRun();

    const result = await runLogs([COLOR_RUN], { isTTY: true, env: { NO_COLOR: "" } });

    expect(result.out).toMatch(ANSI);
  });

  test("--raw never emits ANSI codes, even on a TTY", async () => {
    writeColorRun();

    const result = await runLogs([COLOR_RUN, "--raw"], { isTTY: true, env: {} });

    expect(result.out).not.toMatch(ANSI);
    expect(result.out).toContain('"type":"message_end"');
  });

  test("--verbose on a non-TTY stays free of ANSI codes", async () => {
    writeColorRun();

    const result = await runLogs([COLOR_RUN, "-v"], { isTTY: false, env: {} });

    expect(result.out).not.toMatch(ANSI);
    expect(result.out).toContain("export const api = 1");
  });

  test("follow applies the same colour rules", async () => {
    freshRunsRoot();
    const runId = "20261228-121201-color-follow";
    writeRun({
      runId,
      status: "running",
      tasks: { t1: "running" },
      logs: { "t1.builder.1.jsonl": jsonl(assistantEnd("COLOR_FOLLOW", T0)) },
    });

    const colored = startFollow([runId, "-f"], { isTTY: true, env: {} });
    await waitFor(() => colored.output().includes("COLOR_FOLLOW"), "colored follow output");
    expect(colored.output()).toMatch(ANSI);
    colored.abort();
    await colored.done;

    const plain = startFollow([runId, "-f"], { isTTY: true, env: { NO_COLOR: "1" } });
    await waitFor(() => plain.output().includes("COLOR_FOLLOW"), "plain follow output");
    expect(plain.output()).not.toMatch(ANSI);
    plain.abort();
    await plain.done;
  });
});

// ============================================================================
// Actual model in section headers
// ============================================================================

describe("pato logs: actual model in section headers", () => {
  const MODEL = "~google/gemini-neon-latest";
  const BADGE = `[openrouter/${MODEL}]`;

  /** A message lifecycle event for `role` carrying the given model metadata. */
  function modelEvent(
    type: "message_start" | "message_end" | "turn_end",
    role: "user" | "assistant",
    model: string | null,
    provider: string | null = "openrouter",
    text = "hi",
  ): unknown {
    return {
      type,
      message: { role, model, provider, content: [{ type: "text", text }] },
    };
  }

  /** A null-model user prompt followed by a completed OpenRouter assistant turn. */
  const OPENROUTER_EVENTS: unknown[] = [
    modelEvent("message_start", "user", null, null),
    modelEvent("message_end", "user", null, null),
    modelEvent("message_end", "assistant", MODEL, "openrouter", "NEON_REPLY"),
    modelEvent("turn_end", "assistant", MODEL, "openrouter", "NEON_REPLY"),
  ];

  /** Writes a completed run for task `t3` with the given logs and returns its ID. */
  function writeModelRun(logs: Record<string, string>): string {
    freshRunsRoot();
    const runId = "20261228-121400-model";
    writeRun({ runId, status: "completed", tasks: { t3: "merged" }, logs });
    return runId;
  }

  test("shows the responding model after a null-model user message", async () => {
    const runId = writeModelRun({ "t3.builder.1.jsonl": jsonl(...OPENROUTER_EVENTS) });

    const result = await runLogs([runId]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(headersIn(result.out)).toEqual([`=== builder: t3 ${BADGE} ===`]);
    expect(result.out).toContain("assistant: NEON_REPLY");
  });

  test("combines the attempt number with each attempt's own model badge", async () => {
    const runId = writeModelRun({
      "t3.builder.1.jsonl": jsonl(...OPENROUTER_EVENTS),
      "t3.builder.2.jsonl": jsonl(
        modelEvent("message_end", "assistant", "claude-test", "anthropic"),
      ),
    });

    const result = await runLogs([runId]);

    expect(headersIn(result.out)).toEqual([
      `=== builder: t3 (attempt 1) ${BADGE} ===`,
      "=== builder: t3 (attempt 2) [anthropic/claude-test] ===",
    ]);
  });

  test("--tail does not hide the model from the header", async () => {
    const runId = writeModelRun({ "t3.builder.1.jsonl": jsonl(...OPENROUTER_EVENTS) });

    const result = await runLogs([runId, "-n", "0"]);

    expect(headersIn(result.out)).toEqual([`=== builder: t3 ${BADGE} ===`]);
  });

  test("does not duplicate a provider prefix already in the model string", async () => {
    const runId = writeModelRun({
      "t3.builder.1.jsonl": jsonl(modelEvent("message_end", "assistant", `openrouter/${MODEL}`)),
    });

    const result = await runLogs([runId]);

    expect(headersIn(result.out)).toEqual([`=== builder: t3 ${BADGE} ===`]);
  });

  test("falls back to message_start for an interrupted session", async () => {
    const runId = writeModelRun({
      "t3.builder.1.jsonl": jsonl(modelEvent("message_start", "assistant", MODEL)),
    });

    const result = await runLogs([runId]);

    expect(headersIn(result.out)).toEqual([`=== builder: t3 ${BADGE} ===`]);
  });

  test("renders [no model response] for a log with only null and error events", async () => {
    const runId = writeModelRun({
      "t3.builder.1.jsonl": jsonl(
        modelEvent("message_start", "user", null, null),
        modelEvent("message_end", "user", null, null),
        modelEvent("message_end", "assistant", null, null),
        { type: "error", message: "model failed to load" },
      ),
    });

    const result = await runLogs([runId]);

    expect(result.code).toBe(0);
    expect(headersIn(result.out)).toEqual(["=== builder: t3 [no model response] ==="]);
    expect(result.out).toContain("error: model failed to load");
  });

  test("skips malformed lines and leaves plain .log headers unchanged", async () => {
    const valid = JSON.stringify(modelEvent("message_end", "assistant", MODEL));
    const runId = writeModelRun({
      "plan.log": `${valid}\n`,
      "t3.builder.1.jsonl": `not json\n{"type":"message_end",\n${valid}\n[1,2]\n`,
      "daemon.log": `${valid}\n`,
    });

    const result = await runLogs([runId]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(headersIn(result.out)).toEqual([
      "=== planner ===",
      `=== builder: t3 ${BADGE} ===`,
      "=== daemon ===",
    ]);
    expect(result.out).toContain("not json");
  });

  test("--raw passes model events through byte-for-byte", async () => {
    const content = jsonl(...OPENROUTER_EVENTS);
    const runId = writeModelRun({ "t3.builder.1.jsonl": content });

    const result = await runLogs([runId, "--raw"], { isTTY: true, env: {} });

    expect(result.code).toBe(0);
    expect(result.out).toBe(content);
    expect(result.out).not.toContain("===");
    expect(result.out).not.toMatch(ANSI);
  });
});

// ============================================================================
// CLI help
// ============================================================================

describe("pato logs: CLI help registration", () => {
  const FLAG_DOCS = [
    "--role/-r <role>",
    "--daemon",
    "--task/-t <task-id>",
    "--list/-l",
    "--path",
    "--verbose/-v",
    "--raw",
    "--follow/-f",
    "--tail/-n <lines>",
  ];

  test("getUsageText documents the logs command and each of its flags", () => {
    const usage = getUsageText();

    expect(usage).toMatch(/^ {2}logs \[<run-id>\] \[options\]/m);
    for (const flag of FLAG_DOCS) {
      expect(usage).toContain(flag);
    }
  });

  test("pato --help prints usage that documents logs", async () => {
    let out = "";
    const code = await runCli(["--help"], {
      runsDir: createTempDir("pato-logs-help-runs-"),
      stdout: (text: string) => {
        out += text;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(out).toBe(getUsageText());
    expect(out).toContain("logs [<run-id>] [options]");
    for (const flag of FLAG_DOCS) {
      expect(out).toContain(flag);
    }
  });

  test("pato logs --help prints the same usage text", async () => {
    let out = "";
    const code = await runCli(["logs", "--help"], {
      runsDir: createTempDir("pato-logs-help-sub-"),
      stdout: (text: string) => {
        out += text;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(out).toBe(getUsageText());
  });
});

// ============================================================================
// Argument and error handling
// ============================================================================

describe("pato logs: argument and error handling", () => {
  test("an extra positional argument is rejected before any run is resolved", async () => {
    freshRunsRoot();
    writeRun({ runId: "20261228-121300-args", status: "completed", logs: { "daemon.log": "X\n" } });

    const result = await runLogs(["20261228-121300-args", "extra"]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain('Unexpected argument "extra"');
  });

  test("a valid run with no filters and no flags prints without touching stderr", async () => {
    freshRunsRoot();
    writeRichRun();

    const result = await runLogs([RICH_RUN]);

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
  });

  test("error paths never write to stdout", async () => {
    freshRunsRoot();
    writeRichRun();

    const cases = [
      [RICH_RUN, "--role", "bogus"],
      [RICH_RUN, "-t", "nope"],
      [RICH_RUN, "--daemon", "-r", "builder"],
      [RICH_RUN, "--list", "--path"],
      [RICH_RUN, "-n", "-3"],
      ["zzzz"],
    ];
    for (const args of cases) {
      const result = await runLogs(args);
      expect({ args, code: result.code }).toEqual({ args, code: 1 });
      expect({ args, out: result.out }).toEqual({ args, out: "" });
      expect(result.err.length).toBeGreaterThan(0);
    }
  });

  test("the logs command reads log files without modifying them", async () => {
    freshRunsRoot();
    const runId = "20261228-121302-read-only";
    const content = jsonl(assistantEnd("UNCHANGED", T0));
    writeRun({
      runId,
      status: "completed",
      tasks: { t1: "merged" },
      logs: { "t1.builder.1.jsonl": content },
    });

    await runLogs([runId]);
    await runLogs([runId, "--raw"]);

    expect(readFileSync(logPath(runId, "t1.builder.1.jsonl"), "utf-8")).toBe(content);
  });
});
