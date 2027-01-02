import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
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
import { basename, delimiter, join } from "node:path";
import {
  getUsageText,
  isPidAlive,
  type RunSummary,
  runCli,
  type SpawnDaemonOptions,
} from "../src/cli.ts";
import { AdapterRegistry, type AgentRunResult } from "../src/engine/adapters/index.ts";
import { prepareDag, renderPlanMarkdown } from "../src/engine/dag.ts";
import { runGit } from "../src/engine/git.ts";
import { computeRunHash } from "../src/engine/run-id.ts";
import { createInitialState, readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import { formatLocalTimestamp } from "../src/engine/time.ts";
import {
  type ReposMap,
  type RunStatus,
  type StateFile,
  type StateFileInput,
  type TasksFile,
  TasksFileSchema,
} from "../src/schemas.ts";

const tempDirs: string[] = [];
const trackedPids = new Set<number>();
const fakePiFixtures: FakePiFixture[] = [];

const originalEnv = {
  PATO_RUNS_DIR: process.env.PATO_RUNS_DIR,
  PATH: process.env.PATH,
  PATO_GLOBAL_CONFIG: process.env.PATO_GLOBAL_CONFIG,
  PATO_GATES_CONFIG: process.env.PATO_GATES_CONFIG,
};

let runsDir = "";

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

async function createTempGitRepo(branch = "main"): Promise<string> {
  const repoRoot = createTempDir("pato-bg-repo-");
  const init = await runGit(["init", "-b", branch], repoRoot);
  expect(init.exitCode).toBe(0);
  await runGit(["config", "user.email", "pato-test@example.com"], repoRoot);
  await runGit(["config", "user.name", "Pato Test"], repoRoot);
  writeFileSync(join(repoRoot, "README.md"), "# Test Repo\n", "utf-8");
  await runGit(["add", "-A"], repoRoot);
  const commit = await runGit(["commit", "-m", "initial commit"], repoRoot);
  expect(commit.exitCode).toBe(0);
  // Match the canonical paths git reports for the repo root.
  return realpathSync(repoRoot);
}

function createIoCapture() {
  let out = "";
  let err = "";
  return {
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
    getOut: () => out,
    getErr: () => err,
  };
}

function listRunDirs(): string[] {
  if (!runsDir || !existsSync(runsDir)) {
    return [];
  }
  return readdirSync(runsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
}

function findNewRunDirs(before: ReadonlySet<string>): string[] {
  return listRunDirs().filter((runId) => !before.has(runId));
}

/**
 * Returns a process's parent PID, or null when it cannot be determined. Reads
 * procfs on Linux and falls back to `ps` elsewhere so teardown can verify that
 * a PID belongs to a process spawned under this test runner before signaling.
 */
function readParentPid(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen !== -1) {
      const fields = stat.slice(closeParen + 2).split(" ");
      const ppid = Number(fields[1]);
      if (Number.isInteger(ppid) && ppid >= 0) {
        return ppid;
      }
    }
  } catch {
    // Not Linux or the process already exited; fall back to `ps`.
  }
  try {
    const result = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf-8",
    });
    if (result.status !== 0) {
      return null;
    }
    const ppid = Number(result.stdout.trim());
    return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
  } catch {
    return null;
  }
}

/** True when `candidate` is an ancestor of `descendantPid`. */
function isAncestorPid(candidate: number, descendantPid: number): boolean {
  let current = descendantPid;
  const seen = new Set<number>();
  for (let depth = 0; depth < 64; depth++) {
    if (current <= 1 || seen.has(current)) {
      return false;
    }
    seen.add(current);
    const parent = readParentPid(current);
    if (parent === null || parent <= 1 || parent === current) {
      return false;
    }
    if (parent === candidate) {
      return true;
    }
    current = parent;
  }
  return false;
}

/**
 * A PID is safe to signal only when it is not the test runner itself and not
 * one of its ancestors. In-process foreground planning records `process.pid` in
 * state.json, so teardown must never treat that as a child to clean up.
 */
function isSafeCleanupPid(pid: number): boolean {
  return (
    Number.isInteger(pid) && pid > 1 && pid !== process.pid && !isAncestorPid(pid, process.pid)
  );
}

/** True only for PIDs known to descend from this test runner's process. */
function isTestOwnedChildPid(pid: number): boolean {
  return isSafeCleanupPid(pid) && isAncestorPid(process.pid, pid);
}

function trackedCleanupPids(): number[] {
  return [...trackedPids].filter(isSafeCleanupPid);
}

/**
 * Tracks detached planner worker PIDs by reading run state on disk rather than
 * parsing CLI stdout, so teardown still cleans up if the CLI output changes or
 * a test assertion fails before parsing it. Only processes actually descending
 * from this test runner are tracked, so foreground plans (which record
 * `process.pid`) or unrelated fixture PIDs are never signaled.
 */
function registerRunWorkers(runIds: Iterable<string> = listRunDirs()): void {
  for (const runId of runIds) {
    const statePath = join(runsDir, runId, "state.json");
    if (!existsSync(statePath)) {
      continue;
    }
    try {
      const state = readStateFile(statePath);
      if (typeof state.pid === "number" && isTestOwnedChildPid(state.pid)) {
        trackedPids.add(state.pid);
      }
    } catch {
      // State may be momentarily unreadable mid-transition; teardown rescans.
    }
  }
}

function collectFakePiPids(): void {
  for (const fixture of fakePiFixtures) {
    if (!existsSync(fixture.pidFile)) {
      continue;
    }
    for (const line of readFileSync(fixture.pidFile, "utf-8").split(/\s+/)) {
      const pid = Number(line);
      // Fake pi PID files are written only by test-spawned scripts, but still
      // skip anything unsafe (the runner or its ancestors).
      if (isSafeCleanupPid(pid)) {
        trackedPids.add(pid);
      }
    }
  }
}

function requireStatePid(state: StateFile, context = "run state"): number {
  if (typeof state.pid !== "number" || !Number.isInteger(state.pid) || state.pid <= 0) {
    throw new Error(`Expected a numeric pid in ${context}, got ${String(state.pid)}`);
  }
  return state.pid;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const DEFAULT_PLANNER_OUTPUT = {
  run_id: "planner-output-run",
  base_branch: "main",
  feature_branch: "feat/planner-output",
  tasks: [
    {
      id: "t1",
      title: "Create hello",
      depends_on: [],
      files: ["hello.txt"],
      instructions: "Create hello.txt with a greeting",
      acceptance_criteria: ["hello.txt contains a greeting"],
    },
  ],
};

interface FakePiOptions {
  /** Assistant text emitted as a Pi `message_end` event. */
  outputText?: string;
  exitCode?: number;
  /** If set, the fake planner blocks until this file exists. */
  gateFile?: string;
}

interface FakePiFixture {
  binDir: string;
  piPath: string;
  pidFile: string;
  outputPath: string;
  stopFile: string;
}

/**
 * Creates an executable fake `pi` script that emits Pi JSONL events and appends
 * its PID to a tracking file (so tests can always clean up child processes).
 *
 * When gated, the script waits for either the gate or a stop sentinel, with a
 * bounded maximum wait (~30s) as a final safety net so it can never block
 * forever even if teardown misses its PID.
 */
function createFakePi(options: FakePiOptions = {}): FakePiFixture {
  const binDir = createTempDir("pato-bg-fake-pi-");
  const pidFile = join(binDir, "pi.pids");
  const outputPath = join(binDir, "stdout.jsonl");
  const stopFile = join(binDir, "pi.stop");

  const outputText = options.outputText ?? JSON.stringify(DEFAULT_PLANNER_OUTPUT);
  const messageEvent = JSON.stringify({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: outputText }],
    },
  });
  const turnEnd = JSON.stringify({ type: "turn_end" });
  writeFileSync(outputPath, `${messageEvent}\n${turnEnd}\n`, "utf-8");

  const scriptLines = [
    "#!/bin/sh",
    `printf '%s\\n' "$$" >> ${shellQuote(pidFile)}`,
    "trap 'exit 143' TERM INT",
  ];
  if (options.gateFile !== undefined) {
    scriptLines.push(
      "attempt=0",
      `while [ ! -f ${shellQuote(options.gateFile)} ] && [ ! -f ${shellQuote(stopFile)} ] && [ "$attempt" -lt 1500 ]; do`,
      "  attempt=$((attempt + 1))",
      "  sleep 0.02",
      "done",
      `if [ ! -f ${shellQuote(options.gateFile)} ]; then`,
      "  exit 1",
      "fi",
    );
  }
  scriptLines.push(`cat ${shellQuote(outputPath)}`);
  scriptLines.push(`exit ${options.exitCode ?? 0}`);

  const piPath = join(binDir, "pi");
  writeFileSync(piPath, `${scriptLines.join("\n")}\n`, "utf-8");
  chmodSync(piPath, 0o755);
  const fixture: FakePiFixture = {
    binDir,
    piPath,
    pidFile,
    outputPath,
    stopFile,
  };
  fakePiFixtures.push(fixture);

  return fixture;
}

function activateFakePi(fakePi: FakePiFixture): void {
  process.env.PATH = `${fakePi.binDir}${delimiter}${originalEnv.PATH ?? ""}`;
}

/** Parses the canonical full run ID from `Run ID: <short-id> (<full-run-id>)`. */
function extractRunId(output: string): string {
  const match = output.match(/Run ID:\s+\S+\s+\((\S+)\)/);
  if (!match?.[1]) {
    throw new Error(`Expected "Run ID: <short-id> (<run-id>)" in output, got:\n${output}`);
  }
  return match[1];
}

/** Parses the displayed short ID from `Run ID: <short-id> (<full-run-id>)`. */
function extractShortRunId(output: string): string {
  const match = output.match(/Run ID:\s+(\S+)\s+\(\S+\)/);
  if (!match?.[1]) {
    throw new Error(`Expected "Run ID: <short-id> (<run-id>)" in output, got:\n${output}`);
  }
  return match[1];
}

async function waitForState(
  runDir: string,
  predicate: (state: StateFile) => boolean,
  description: string,
  timeoutMs = 10_000,
): Promise<StateFile> {
  const statePath = join(runDir, "state.json");
  const deadline = Date.now() + timeoutMs;
  let lastState: StateFile | undefined;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const state = readStateFile(statePath);
      lastState = state;
      if (predicate(state)) {
        return state;
      }
    } catch (err) {
      lastError = err;
    }
    await Bun.sleep(25);
  }
  const details =
    lastState !== undefined
      ? `last status=${lastState.status}`
      : `last error=${lastError instanceof Error ? lastError.message : String(lastError)}`;
  throw new Error(`Timed out waiting for ${description} (${details})`);
}

async function waitForCondition(
  predicate: () => boolean,
  description: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function waitForPidExit(pid: number, description: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error(`Timed out waiting for ${description} (pid ${pid}) to exit`);
}

interface DetachedPlanResult {
  code: number;
  io: ReturnType<typeof createIoCapture>;
  runIds: string[];
}

/**
 * Runs a detached `pato plan` command and always registers any worker PIDs found
 * in newly created run directories before returning (or throwing).
 */
async function runDetachedPlanCli(args: string[], cwd: string): Promise<DetachedPlanResult> {
  const before = new Set(listRunDirs());
  const io = createIoCapture();
  let code = -1;
  let runIds: string[] = [];
  try {
    code = await runCli(args, {
      cwd,
      stdout: io.stdout,
      stderr: io.stderr,
    });
  } finally {
    runIds = findNewRunDirs(before);
    registerRunWorkers(runIds);
  }
  return { code, io, runIds };
}

function countRecordedPids(pidFile: string): number {
  if (!existsSync(pidFile)) {
    return 0;
  }
  return readFileSync(pidFile, "utf-8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0).length;
}

function splitTableRow(line: string): string[] {
  return line.trimEnd().split(/\s{2,}/);
}

interface FixtureTask {
  id: string;
  title: string;
  repo?: string;
  instructions?: string;
}

interface RunFixtureOptions {
  runId: string;
  status: RunStatus;
  repoRoot?: string;
  repos?: ReposMap;
  tasks?: FixtureTask[];
  writeTasksFile?: boolean;
  planMd?: string;
  planLog?: string | null;
  planningError?: string | null;
  pid?: number | null;
  startedAt?: string;
}

interface RunFixture {
  runId: string;
  runDir: string;
  statePath: string;
  tasksPath: string;
  planPath: string;
}

function createRunFixture(options: RunFixtureOptions): RunFixture {
  const runDir = join(runsDir, options.runId);
  mkdirSync(runDir, { recursive: true });

  const fixtureTasks = options.tasks ?? [];
  const tasksFile: TasksFile = {
    run_id: options.runId,
    base_branch: "main",
    feature_branch: `feat/${options.runId}`,
    ...(options.repoRoot !== undefined ? { repo_root: options.repoRoot } : {}),
    ...(options.repos !== undefined ? { repos: options.repos } : {}),
    tasks: fixtureTasks.map((task) => ({
      id: task.id,
      title: task.title,
      repo: task.repo ?? "default",
      depends_on: [],
      files: [],
      instructions: task.instructions ?? `Implement ${task.title}`,
      acceptance_criteria: [],
    })),
  };

  const baseState = createInitialState(tasksFile, options.status, options.pid ?? null);
  const state: StateFileInput = {
    ...baseState,
    ...(options.startedAt !== undefined ? { started_at: options.startedAt } : {}),
    ...(options.planningError !== undefined ? { planning_error: options.planningError } : {}),
    ...(options.planLog !== undefined ? { plan_log: options.planLog } : {}),
  };
  const statePath = join(runDir, "state.json");
  writeStateAtomic(statePath, state);

  const tasksPath = join(runDir, "tasks.json");
  if (options.writeTasksFile ?? fixtureTasks.length > 0) {
    writeFileSync(tasksPath, `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");
  }

  const planPath = join(runDir, "plan.md");
  if (options.planMd !== undefined) {
    writeFileSync(planPath, options.planMd, "utf-8");
  }

  return { runId: options.runId, runDir, statePath, tasksPath, planPath };
}

beforeEach(() => {
  runsDir = createTempDir("pato-bg-runs-");
  restoreEnv("PATO_RUNS_DIR", runsDir);
  restoreEnv("PATH", originalEnv.PATH);
  // Isolate from any user-level config so tests only see built-in defaults.
  const configDir = createTempDir("pato-bg-config-");
  restoreEnv("PATO_GLOBAL_CONFIG", join(configDir, "config.yaml"));
  // Point repo gates at an isolated, valid, empty file so a developer's own
  // .pato/gates.yaml or the legacy pre-rename gates env var can never leak into these tests.
  const gatesDir = createTempDir("pato-bg-gates-");
  const gatesConfigPath = join(gatesDir, "gates.yaml");
  writeFileSync(gatesConfigPath, "{}\n", "utf-8");
  restoreEnv("PATO_GATES_CONFIG", gatesConfigPath);
});

afterEach(async () => {
  // Release any blocked fake planner (including one spawned after our first
  // scan) via its stop sentinel before temp dirs are removed.
  for (const fixture of fakePiFixtures) {
    try {
      writeFileSync(fixture.stopFile, "stop\n", "utf-8");
    } catch {
      // Temp directory may already be gone.
    }
  }

  // Track detached workers from run state on disk (independent of stdout) and
  // any fake `pi` processes that have already recorded their PIDs.
  registerRunWorkers();
  collectFakePiPids();

  // Terminate every tracked child (detached planner workers, fake pi, sleepers),
  // rescanning briefly so late-spawned children are caught, and wait for them
  // to actually exit.
  const cleanupDeadline = Date.now() + 2_000;
  let quietRounds = 0;
  while (Date.now() < cleanupDeadline) {
    registerRunWorkers();
    collectFakePiPids();
    let sentSignal = false;
    const targets = trackedCleanupPids();
    for (const pid of targets) {
      if (!isPidAlive(pid)) {
        continue;
      }
      try {
        process.kill(pid, "SIGKILL");
        sentSignal = true;
      } catch {
        // Already exited
      }
    }
    const anyAlive = targets.some((pid) => isPidAlive(pid));
    if (!anyAlive && !sentSignal) {
      quietRounds += 1;
      if (quietRounds >= 2) {
        break;
      }
    } else {
      quietRounds = 0;
    }
    await Bun.sleep(20);
  }
  for (const pid of trackedCleanupPids()) {
    if (!isPidAlive(pid)) {
      continue;
    }
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited
    }
  }
  trackedPids.clear();
  fakePiFixtures.splice(0);

  restoreEnv("PATO_RUNS_DIR", originalEnv.PATO_RUNS_DIR);
  restoreEnv("PATH", originalEnv.PATH);
  restoreEnv("PATO_GLOBAL_CONFIG", originalEnv.PATO_GLOBAL_CONFIG);
  restoreEnv("PATO_GATES_CONFIG", originalEnv.PATO_GATES_CONFIG);

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("detached background planning", () => {
  test("default `pato plan` returns immediately, records planning state, and finishes asynchronously", async () => {
    const repoRoot = await createTempGitRepo();
    const gateFile = join(createTempDir("pato-bg-gate-"), "release");
    const fakePi = createFakePi({ gateFile });
    activateFakePi(fakePi);

    const { code, io, runIds } = await runDetachedPlanCli(
      ["plan", "Background hello plan"],
      repoRoot,
    );
    expect(code).toBe(0);
    expect(runIds).toHaveLength(1);
    const runId = runIds[0]!;

    const out = io.getOut();
    expect(extractRunId(out)).toBe(runId);
    const shortId = computeRunHash(runId).slice(0, 7);
    expect(extractShortRunId(out)).toBe(shortId);
    expect(out).toContain(`Run ID: ${shortId} (${runId})`);
    expect(out).toContain("pato list");
    expect(out).toContain(`pato status ${shortId}`);
    expect(out).toContain(`pato show ${shortId}`);
    expect(out).toContain(`Logs:   ${join(runsDir, runId, "logs", "plan.log")}`);

    const runDir = join(runsDir, runId);
    const planLogPath = join(runDir, "logs", "plan.log");
    const initialState = readStateFile(join(runDir, "state.json"));
    expect(initialState.status).toBe("planning");
    expect(initialState.stage).toBe("planning");
    expect(initialState.repo_root).toBe(repoRoot);
    expect(initialState.repos).toEqual({
      default: {
        path: repoRoot,
        base_branch: "main",
        feature_branch: `feat/${runId}`,
      },
    });
    expect(initialState.plan_log).toBe(planLogPath);
    expect(existsSync(planLogPath)).toBe(true);
    const workerPid = requireStatePid(initialState, "initial planning state");
    expect(out).toContain(`Status: planning (pid ${workerPid})`);
    expect(isPidAlive(workerPid)).toBe(true);

    // The fake planner is still blocked on the gate, so planning cannot have finished yet.
    writeFileSync(gateFile, "release\n", "utf-8");

    const finalState = await waitForState(
      runDir,
      (state) => state.status === "awaiting_approval",
      "awaiting_approval state",
    );
    expect(finalState.stage).toBe("awaiting_approval");
    expect(finalState.pid).toBeNull();
    expect(finalState.planning_error).toBeNull();
    expect(finalState.plan_log).toBe(planLogPath);
    expect(finalState.repo_root).toBe(repoRoot);
    expect(finalState.repos).toEqual({
      default: {
        path: repoRoot,
        base_branch: "main",
        feature_branch: `feat/${runId}`,
      },
    });
    expect(Object.keys(finalState.tasks)).toEqual(["t1"]);
    expect(finalState.tasks.t1?.status).toBe("pending");

    const tasksPath = join(runDir, "tasks.json");
    const planPath = join(runDir, "plan.md");
    expect(existsSync(tasksPath)).toBe(true);
    expect(existsSync(planPath)).toBe(true);

    const tasksFile = TasksFileSchema.parse(JSON.parse(readFileSync(tasksPath, "utf-8")));
    expect(tasksFile.run_id).toBe(runId);
    expect(tasksFile.repo_root).toBe(repoRoot);
    expect(tasksFile.tasks).toHaveLength(1);
    expect(tasksFile.tasks[0]?.id).toBe("t1");
    expect(tasksFile.tasks[0]?.title).toBe("Create hello");

    const planMd = readFileSync(planPath, "utf-8");
    expect(planMd).toContain(`# Pato Plan: ${runId}`);
    expect(planMd).toContain("### t1: Create hello");

    // The detached worker must finish and exit cleanly on its own once planning succeeds.
    await waitForPidExit(workerPid, `detached planner worker for ${runId}`);
    expect(isPidAlive(workerPid)).toBe(false);
  });

  test.each([
    { flag: "--auto-pr", expected: true },
    { flag: "--no-auto-pr", expected: false },
  ])("`pato plan $flag` keeps auto_pr through background planning", async ({ flag, expected }) => {
    const repoRoot = await createTempGitRepo();
    const gateFile = join(createTempDir("pato-bg-gate-"), "release");
    activateFakePi(createFakePi({ gateFile }));

    const { code, runIds } = await runDetachedPlanCli(
      ["plan", "Background PR choice", flag],
      repoRoot,
    );
    expect(code).toBe(0);
    const runDir = join(runsDir, runIds[0]!);
    const initialState = readStateFile(join(runDir, "state.json"));
    expect(initialState.status).toBe("planning");
    expect(initialState.auto_pr).toBe(expected);

    writeFileSync(gateFile, "release\n", "utf-8");
    const finalState = await waitForState(
      runDir,
      (state) => state.status === "awaiting_approval",
      "awaiting_approval state",
    );
    expect(finalState.auto_pr).toBe(expected);
    await waitForPidExit(
      requireStatePid(initialState, "initial planning state"),
      "detached planner worker",
    );
  });

  test("multiple detached plans can be launched back-to-back without blocking and both complete", async () => {
    const repoOne = await createTempGitRepo();
    const repoTwo = await createTempGitRepo();
    const gateFile = join(createTempDir("pato-bg-gate-"), "release");
    const fakePi = createFakePi({ gateFile });
    activateFakePi(fakePi);

    // Neither call can complete planning while the gate is closed, so sequential
    // returns prove both invocations detached immediately.
    const first = await runDetachedPlanCli(["plan", "Concurrent plan one"], repoOne);
    expect(first.code).toBe(0);
    expect(first.runIds).toHaveLength(1);
    const runIdOne = first.runIds[0]!;
    expect(extractRunId(first.io.getOut())).toBe(runIdOne);

    const second = await runDetachedPlanCli(["plan", "Concurrent plan two"], repoTwo);
    expect(second.code).toBe(0);
    expect(second.runIds).toHaveLength(1);
    const runIdTwo = second.runIds[0]!;
    expect(extractRunId(second.io.getOut())).toBe(runIdTwo);

    expect(runIdOne).not.toBe(runIdTwo);

    const firstPlanning = readStateFile(join(runsDir, runIdOne, "state.json"));
    const secondPlanning = readStateFile(join(runsDir, runIdTwo, "state.json"));
    expect(firstPlanning.status).toBe("planning");
    expect(secondPlanning.status).toBe("planning");
    const pidOne = requireStatePid(firstPlanning, `planning state for ${runIdOne}`);
    const pidTwo = requireStatePid(secondPlanning, `planning state for ${runIdTwo}`);
    // Both detached workers are tracked via registerRunWorkers(), which only
    // records PIDs verified to descend from this test runner.
    expect(pidOne).not.toBe(pidTwo);
    expect(isPidAlive(pidOne)).toBe(true);
    expect(isPidAlive(pidTwo)).toBe(true);

    // Both planner agents should reach the gate concurrently.
    await waitForCondition(
      () => countRecordedPids(fakePi.pidFile) >= 2,
      "two concurrent fake pi planner processes",
    );

    writeFileSync(gateFile, "release\n", "utf-8");

    const results: Array<[string, string]> = [
      [runIdOne, repoOne],
      [runIdTwo, repoTwo],
    ];
    for (const [runId, repoRoot] of results) {
      const runDir = join(runsDir, runId);
      const finalState = await waitForState(
        runDir,
        (state) => state.status === "awaiting_approval",
        `awaiting_approval for ${runId}`,
      );
      expect(finalState.pid).toBeNull();
      expect(finalState.planning_error).toBeNull();
      expect(finalState.repo_root).toBe(repoRoot);
      const tasksFile = TasksFileSchema.parse(
        JSON.parse(readFileSync(join(runDir, "tasks.json"), "utf-8")),
      );
      expect(tasksFile.tasks).toHaveLength(1);
      expect(readFileSync(join(runDir, "plan.md"), "utf-8")).toContain(`# Pato Plan: ${runId}`);
    }

    // Both detached workers must exit on their own; teardown cleaning up a
    // hung worker must not be allowed to mask a stuck background process.
    await waitForPidExit(pidOne, `detached planner worker for ${runIdOne}`);
    await waitForPidExit(pidTwo, `detached planner worker for ${runIdTwo}`);
    expect(isPidAlive(pidOne)).toBe(false);
    expect(isPidAlive(pidTwo)).toBe(false);
    for (const [runId] of results) {
      const logText = readFileSync(join(runsDir, runId, "logs", "plan.log"), "utf-8");
      expect(logText).toContain(`Planner worker finished for run "${runId}"`);
    }
  });

  test("background planning transitions to planning_failed when the planner exits non-zero", async () => {
    const repoRoot = await createTempGitRepo();
    const fakePi = createFakePi({
      outputText: "planner exploded",
      exitCode: 2,
    });
    activateFakePi(fakePi);

    const { code, io, runIds } = await runDetachedPlanCli(["plan", "Failing exit plan"], repoRoot);
    expect(code).toBe(0);
    expect(runIds).toHaveLength(1);
    const runId = runIds[0]!;
    const out = io.getOut();
    expect(extractRunId(out)).toBe(runId);
    expect(out).toContain(`pato status ${computeRunHash(runId).slice(0, 7)}`);

    const runDir = join(runsDir, runId);
    const planLogPath = join(runDir, "logs", "plan.log");
    const failed = await waitForState(
      runDir,
      (state) => state.status === "planning_failed",
      "planning_failed state",
    );
    expect(failed.planning_error).toBeTruthy();
    expect(failed.planning_error).toContain("Planner failed with exit code 2");
    expect(failed.planning_error).toContain("planner exploded");
    expect(failed.plan_log).toBe(planLogPath);
    expect(existsSync(planLogPath)).toBe(true);
    expect(failed.pid).toBeNull();
    expect(failed.stage).toBe("done");
    expect(existsSync(join(runDir, "tasks.json"))).toBe(false);
    expect(existsSync(join(runDir, "plan.md"))).toBe(false);
  });

  test("background planning transitions to planning_failed on unparseable planner JSON", async () => {
    const repoRoot = await createTempGitRepo();
    const fakePi = createFakePi({
      outputText: "this is not valid JSON output",
      exitCode: 0,
    });
    activateFakePi(fakePi);

    const { code, io, runIds } = await runDetachedPlanCli(["plan", "Invalid JSON plan"], repoRoot);
    expect(code).toBe(0);
    expect(runIds).toHaveLength(1);
    const runId = runIds[0]!;
    const out = io.getOut();
    expect(extractRunId(out)).toBe(runId);
    expect(out).toContain(`pato status ${computeRunHash(runId).slice(0, 7)}`);

    const runDir = join(runsDir, runId);
    const planLogPath = join(runDir, "logs", "plan.log");
    const failed = await waitForState(
      runDir,
      (state) => state.status === "planning_failed",
      "planning_failed state",
    );
    expect(failed.planning_error).toBeTruthy();
    expect(failed.planning_error).toMatch(/JSON/i);
    expect(failed.plan_log).toBe(planLogPath);
    expect(existsSync(planLogPath)).toBe(true);
    expect(failed.pid).toBeNull();
    expect(failed.stage).toBe("done");
    expect(existsSync(join(runDir, "tasks.json"))).toBe(false);
    expect(existsSync(join(runDir, "plan.md"))).toBe(false);
  });
});

describe("background auto-approval", () => {
  function writeGlobalConfig(autoApprove: boolean): void {
    writeFileSync(
      process.env.PATO_GLOBAL_CONFIG!,
      [
        "engine:",
        `  auto_approve: ${autoApprove}`,
        `  worktree_root: "${createTempDir("pato-bg-wt-")}"`,
      ].join("\n"),
      "utf-8",
    );
  }

  // A plan without tasks lets the real detached daemon complete without builders.
  const EMPTY_PLAN = JSON.stringify({ ...DEFAULT_PLANNER_OUTPUT, tasks: [] });

  test.each([
    { name: "--auto-approve", globalAutoApprove: false, args: ["--auto-approve"] },
    { name: "global engine.auto_approve", globalAutoApprove: true, args: [] },
  ])("$name hands the planned run to the detached daemon", async ({ globalAutoApprove, args }) => {
    writeGlobalConfig(globalAutoApprove);
    const repoRoot = await createTempGitRepo();
    activateFakePi(createFakePi({ outputText: EMPTY_PLAN }));

    const { code, io, runIds } = await runDetachedPlanCli(
      ["plan", "Auto approved plan", ...args],
      repoRoot,
    );

    expect(code).toBe(0);
    expect(io.getOut()).toContain("Auto-approve is enabled");
    const runId = runIds[0]!;
    const runDir = join(runsDir, runId);
    const state = await waitForState(
      runDir,
      (current) => current.status === "completed",
      "auto-approved run to complete",
    );
    expect(state.pid).toBeNull();
    expect(readFileSync(join(runDir, "logs", "plan.log"), "utf-8")).toContain(
      `Auto-approved run "${runId}". Daemon started (pid `,
    );
    expect(readFileSync(join(runDir, "logs", "daemon.log"), "utf-8")).toContain(
      `Daemon started for run "${runId}"`,
    );
  });

  test("--no-auto-approve is forwarded to the planner worker", async () => {
    writeGlobalConfig(true);
    const repoRoot = await createTempGitRepo();
    activateFakePi(createFakePi({ outputText: EMPTY_PLAN }));

    const { code, io, runIds } = await runDetachedPlanCli(
      ["plan", "Manually approved plan", "--no-auto-approve"],
      repoRoot,
    );

    expect(code).toBe(0);
    expect(io.getOut()).not.toContain("Auto-approve");
    const runDir = join(runsDir, runIds[0]!);
    const planLogPath = join(runDir, "logs", "plan.log");
    await waitForCondition(
      () => readFileSync(planLogPath, "utf-8").includes("Planner worker finished"),
      "planner worker to finish",
    );
    await waitForPidExit(Number(/\(pid (\d+)\)/.exec(io.getOut())![1]), "detached planner worker");
    expect(readStateFile(join(runDir, "state.json")).status).toBe("awaiting_approval");
    expect(existsSync(join(runDir, "logs", "daemon.log"))).toBe(false);
  });

  /** Creates a planning run without a worker, then runs `_plan` for it in-process. */
  async function runPlanWorker(options: {
    plan?: () => AgentRunResult;
    spawnDaemon?: (opts: SpawnDaemonOptions) => number;
  }) {
    const repoRoot = await createTempGitRepo();
    const planIo = createIoCapture();
    await runCli(["plan", "Worker plan"], {
      cwd: repoRoot,
      stdout: planIo.stdout,
      stderr: planIo.stderr,
      spawnPlanner: () => process.pid,
    });
    const runId = extractRunId(planIo.getOut());
    const planned = { rawOutput: EMPTY_PLAN, exitCode: 0, timedOut: false };
    const spawned: SpawnDaemonOptions[] = [];
    const io = createIoCapture();
    const code = await runCli(["_plan", runId, "--auto-approve"], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
      adapters: new AdapterRegistry([{ name: "pi", run: async () => options.plan?.() ?? planned }]),
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return options.spawnDaemon?.(opts) ?? 424242;
      },
    });
    const state = readStateFile(join(runsDir, runId, "state.json"));
    return { code, runId, repoRoot, spawned, state, err: io.getErr() };
  }

  test("_plan spawns the daemon once and marks the run running", async () => {
    const { code, runId, repoRoot, spawned, state } = await runPlanWorker({});

    expect(code).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ runId, repoRoot, runsDir });
    expect(state.status).toBe("running");
    expect(state.stage).toBe("executing");
    expect(state.pid).toBe(424242);
  });

  test("_plan does not spawn the daemon when planning fails", async () => {
    const { code, spawned, state } = await runPlanWorker({
      plan: () => ({ rawOutput: "boom", exitCode: 2, timedOut: false }),
    });

    expect(code).toBe(1);
    expect(spawned).toHaveLength(0);
    expect(state.status).toBe("planning_failed");
  });

  test("_plan does not spawn the daemon when aborted during planning", async () => {
    const { code, spawned, state } = await runPlanWorker({
      plan: () => {
        process.emit("SIGTERM");
        return { rawOutput: EMPTY_PLAN, exitCode: 0, timedOut: false };
      },
    });

    expect(code).toBe(143);
    expect(spawned).toHaveLength(0);
    expect(state.status).not.toBe("running");
  });

  test("_plan keeps the run approvable when auto-approval fails", async () => {
    const { code, state, err } = await runPlanWorker({
      spawnDaemon: () => {
        throw new Error("no daemon for you");
      },
    });

    expect(code).toBe(1);
    expect(err).toContain("Auto-approve failed: no daemon for you");
    expect(state.status).toBe("awaiting_approval");
    expect(state.error).toBe("no daemon for you");
    expect(state.planning_error).toBeNull();
    expect(state.pid).toBeNull();
  });
});

describe("pato plan --foreground", () => {
  test("blocks until completion and prints plan.md plus awaiting_approval summary", async () => {
    const repoRoot = await createTempGitRepo();
    const gateFile = join(createTempDir("pato-bg-fg-gate-"), "release");
    const fakePi = createFakePi({ gateFile });
    activateFakePi(fakePi);

    const releaseTimer = setTimeout(() => {
      try {
        writeFileSync(gateFile, "release\n", "utf-8");
      } catch {
        // Test already cleaned up
      }
    }, 250);

    try {
      const io = createIoCapture();
      const start = Date.now();
      const code = await runCli(["plan", "Foreground hello plan", "--foreground"], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      const elapsed = Date.now() - start;

      expect(code).toBe(0);
      // The command must wait for the gated planner rather than returning detach-style.
      expect(elapsed).toBeGreaterThanOrEqual(200);

      const out = io.getOut();
      const runId = extractRunId(out);
      const shortId = computeRunHash(runId).slice(0, 7);
      expect(extractShortRunId(out)).toBe(shortId);
      expect(out).toContain(`Run ID: ${shortId} (${runId})`);
      expect(out).toContain(`# Pato Plan: ${runId}`);
      expect(out).toContain("### t1: Create hello");
      expect(out).toContain("Status: awaiting_approval");
      expect(out).toContain(`Status: awaiting_approval (run \`pato approve ${shortId}\` to start)`);
      expect(out).toContain(`pato approve ${shortId}`);
      expect(out).not.toContain(`pato approve ${runId}`);

      const runDir = join(runsDir, runId);
      const state = readStateFile(join(runDir, "state.json"));
      expect(state.status).toBe("awaiting_approval");
      expect(state.stage).toBe("awaiting_approval");
      expect(state.pid).toBeNull();
      expect(state.repo_root).toBe(repoRoot);
      expect(state.plan_log).toBe(join(runDir, "logs", "plan.log"));

      const tasksFile = TasksFileSchema.parse(
        JSON.parse(readFileSync(join(runDir, "tasks.json"), "utf-8")),
      );
      expect(tasksFile.run_id).toBe(runId);
      expect(tasksFile.tasks).toHaveLength(1);
      expect(tasksFile.tasks[0]?.title).toBe("Create hello");

      const planMd = readFileSync(join(runDir, "plan.md"), "utf-8");
      expect(out.startsWith(planMd)).toBe(true);
    } finally {
      clearTimeout(releaseTimer);
    }
  });

  test("records planning_failed and exits 1 when the planner fails", async () => {
    const repoRoot = await createTempGitRepo();
    const fakePi = createFakePi({
      outputText: "foreground planner failure",
      exitCode: 3,
    });
    activateFakePi(fakePi);

    const io = createIoCapture();
    const code = await runCli(["plan", "Foreground failing plan", "--foreground"], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(1);
    expect(io.getErr()).toContain("Error:");
    expect(io.getErr()).toContain("Planner failed with exit code 3");
    expect(io.getErr()).toContain("foreground planner failure");

    const runDirs = readdirSync(runsDir, { withFileTypes: true }).filter((entry) =>
      entry.isDirectory(),
    );
    expect(runDirs).toHaveLength(1);
    const runId = runDirs[0]!.name;
    const runDir = join(runsDir, runId);
    const planLogPath = join(runDir, "logs", "plan.log");

    const state = readStateFile(join(runDir, "state.json"));
    expect(state.status).toBe("planning_failed");
    expect(state.stage).toBe("done");
    expect(state.pid).toBeNull();
    expect(state.planning_error).toBeTruthy();
    expect(state.planning_error).toContain("Planner failed with exit code 3");
    expect(state.plan_log).toBe(planLogPath);
    expect(existsSync(planLogPath)).toBe(true);
    expect(readFileSync(planLogPath, "utf-8")).toContain("Planner failed with exit code 3");
    expect(existsSync(join(runDir, "tasks.json"))).toBe(false);
    expect(existsSync(join(runDir, "plan.md"))).toBe(false);
  });
});

describe("pato show", () => {
  test("prints a short-ID and local-time header followed by plan.md for a ready run", async () => {
    const repoRoot = createTempDir("pato-bg-repo-");
    const planText = "# Plan for show ready\n\n- Task t1: do the thing\nNo trailing newline";
    const startedAt = "2026-12-29T10:00:00.000Z";
    const fixture = createRunFixture({
      runId: "show-ready-run",
      status: "awaiting_approval",
      repoRoot,
      tasks: [{ id: "t1", title: "Do thing" }],
      planMd: planText,
      startedAt,
    });
    const state = readStateFile(fixture.statePath);
    const shortId = computeRunHash(fixture.runId).slice(0, 7);

    const io = createIoCapture();
    const code = await runCli(["show", fixture.runId], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    const out = io.getOut();
    expect(out).toContain(`Run:       ${fixture.runId} (${shortId})\n`);
    expect(out).toContain(`Status:    awaiting_approval\n`);
    expect(out).toContain(`Started:   ${formatLocalTimestamp(startedAt)}\n`);
    expect(out).toContain(`Updated:   ${formatLocalTimestamp(state.updated_at)}\n`);
    expect(out).not.toContain(startedAt);
    expect(out.endsWith(`\n\n${planText}`)).toBe(true);
    expect(io.getErr()).toBe("");
  });

  async function showRenderedPlan(runId: string, approach?: string[]): Promise<string> {
    const repoRoot = createTempDir("pato-bg-repo-");
    const prepared = prepareDag([
      {
        id: "t1",
        title: "Do thing",
        repo: "default",
        depends_on: [],
        files: ["thing.ts"],
        instructions: "Implement the thing",
        acceptance_criteria: ["The thing works"],
        ...(approach !== undefined ? { approach_and_constraints: approach } : {}),
      },
    ]);
    const planMd = renderPlanMarkdown(
      {
        run_id: runId,
        base_branch: "main",
        feature_branch: `feat/${runId}`,
        tasks: prepared.tasks,
      },
      prepared,
    );
    createRunFixture({ runId, status: "awaiting_approval", repoRoot, planMd });

    const io = createIoCapture();
    const code = await runCli(["show", runId], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(io.getErr()).toBe("");
    return io.getOut();
  }

  test("displays Approach & Constraints right above Acceptance Criteria", async () => {
    const out = await showRenderedPlan("show-approach-run", [
      "Reuse the existing renderer",
      "Stay within 25 LOC",
    ]);

    expect(out).toContain(
      [
        "- **Approach & Constraints:**",
        "  - Reuse the existing renderer",
        "  - Stay within 25 LOC",
        "- **Acceptance Criteria:**",
        "  - The thing works",
      ].join("\n"),
    );
  });

  test("omits Approach & Constraints for a legacy run without it", async () => {
    const out = await showRenderedPlan("show-legacy-run");

    expect(out).not.toContain("Approach & Constraints");
    expect(out).toContain(
      "- **Files:** `thing.ts`\n- **Acceptance Criteria:**\n  - The thing works",
    );
  });

  test("prints an in-progress message and exits 0 for a planning run", async () => {
    const repoRoot = createTempDir("pato-bg-repo-");
    const runId = "show-planning-run";
    const planLog = join(runsDir, runId, "logs", "plan.log");
    const startedAt = "2026-12-30T08:00:00.000Z";
    createRunFixture({
      runId,
      status: "planning",
      repoRoot,
      planLog,
      pid: null,
      startedAt,
    });

    const io = createIoCapture();
    const code = await runCli(["show", runId], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(io.getOut()).toContain("Planning is still in progress");
    expect(io.getOut()).toContain("status: planning");
    expect(io.getOut()).toContain(
      `Planning is still in progress for run "${runId}" (${computeRunHash(runId).slice(0, 7)})`,
    );
    expect(io.getOut()).toContain(`Started:   ${formatLocalTimestamp(startedAt)}`);
    expect(io.getOut()).toContain(`Plan Log:  ${planLog}`);
    expect(io.getOut()).toContain(`pato status ${computeRunHash(runId).slice(0, 7)}`);
    expect(io.getErr()).toBe("");
  });

  test("prints planning_error and plan_log and exits non-zero for a planning_failed run", async () => {
    const repoRoot = createTempDir("pato-bg-repo-");
    const runId = "show-planning-failed-run";
    const planLog = join(runsDir, runId, "logs", "plan.log");
    const startedAt = "2026-12-30T09:00:00.000Z";
    createRunFixture({
      runId,
      status: "planning_failed",
      repoRoot,
      planningError: "planner returned invalid JSON",
      planLog,
      pid: null,
      startedAt,
    });

    const io = createIoCapture();
    const code = await runCli(["show", runId], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).not.toBe(0);
    expect(io.getOut()).toBe("");
    expect(io.getErr()).toContain(
      `Planning failed for run "${runId}" (${computeRunHash(runId).slice(0, 7)})`,
    );
    expect(io.getErr()).toContain(`Started:   ${formatLocalTimestamp(startedAt)}`);
    expect(io.getErr()).toContain("Planning Error: planner returned invalid JSON");
    expect(io.getErr()).toContain(`Plan Log:  ${planLog}`);
  });

  test("exits non-zero with a clear error when plan.md is missing", async () => {
    const repoRoot = createTempDir("pato-bg-repo-");
    const runId = "show-missing-plan-run";
    const fixture = createRunFixture({
      runId,
      status: "awaiting_approval",
      repoRoot,
      tasks: [{ id: "t1", title: "Do thing" }],
    });
    expect(existsSync(fixture.planPath)).toBe(false);

    const io = createIoCapture();
    const code = await runCli(["show", runId], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).not.toBe(0);
    expect(io.getOut()).toBe("");
    expect(io.getErr()).toContain(`Plan file not found for run "${runId}"`);
  });

  test("exits non-zero with a clear error when the run does not exist", async () => {
    const repoRoot = createTempDir("pato-bg-repo-");
    const io = createIoCapture();
    const code = await runCli(["show", "does-not-exist"], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).not.toBe(0);
    expect(io.getOut()).toBe("");
    expect(io.getErr()).toContain('Run "does-not-exist" not found');
  });
});

describe("pato list planning states", () => {
  test("table, --here, and --json render planning and planning_failed runs for single and multi-repo runs", async () => {
    const repoA = await createTempGitRepo();
    const repoB = await createTempGitRepo();
    const repoC = await createTempGitRepo();
    const repoOther = await createTempGitRepo();
    const outside = createTempDir("pato-bg-outside-");

    const planningSingleId = "20260101-000001-plan-single";
    const planningMultiId = "20260101-000002-plan-multi";
    const failedSingleId = "20260101-000003-failed-single";
    const failedMultiId = "20260101-000004-failed-multi";
    const otherId = "20260101-000005-other-run";

    const singleRepos = (runId: string, path: string): ReposMap => ({
      default: {
        path,
        base_branch: "main",
        feature_branch: `feat/${runId}`,
      },
    });
    const multiRepos = (runId: string): ReposMap => ({
      api: {
        path: repoB,
        base_branch: "main",
        feature_branch: `feat/${runId}`,
      },
      web: {
        path: repoC,
        base_branch: "main",
        feature_branch: `feat/${runId}`,
      },
    });

    const t1 = "2026-01-01T00:00:01.000Z";
    const t2 = "2026-01-01T00:00:02.000Z";
    const t3 = "2026-01-01T00:00:03.000Z";
    const t4 = "2026-01-01T00:00:04.000Z";
    const t5 = "2026-01-01T00:00:05.000Z";

    createRunFixture({
      runId: planningSingleId,
      status: "planning",
      repoRoot: repoA,
      repos: singleRepos(planningSingleId, repoA),
      planLog: join(runsDir, planningSingleId, "logs", "plan.log"),
      startedAt: t1,
    });
    createRunFixture({
      runId: planningMultiId,
      status: "planning",
      repos: multiRepos(planningMultiId),
      planLog: join(runsDir, planningMultiId, "logs", "plan.log"),
      startedAt: t2,
    });
    createRunFixture({
      runId: failedSingleId,
      status: "planning_failed",
      repoRoot: repoA,
      repos: singleRepos(failedSingleId, repoA),
      planningError: "planner failed for single repo",
      planLog: join(runsDir, failedSingleId, "logs", "plan.log"),
      startedAt: t3,
    });
    createRunFixture({
      runId: failedMultiId,
      status: "planning_failed",
      repos: multiRepos(failedMultiId),
      planningError: "planner failed for multi repo",
      planLog: join(runsDir, failedMultiId, "logs", "plan.log"),
      startedAt: t4,
    });
    createRunFixture({
      runId: otherId,
      status: "completed",
      repoRoot: repoOther,
      repos: singleRepos(otherId, repoOther),
      startedAt: t5,
    });

    // Default table
    const listIo = createIoCapture();
    expect(
      await runCli(["list"], {
        cwd: outside,
        stdout: listIo.stdout,
        stderr: listIo.stderr,
      }),
    ).toBe(0);
    const listLines = listIo.getOut().trimEnd().split("\n");
    expect(splitTableRow(listLines[0]!)).toEqual(["ID", "RUN ID", "REPO", "STATUS", "STARTED"]);
    const rows = new Map<string, string[]>();
    for (const line of listLines.slice(2)) {
      const cells = splitTableRow(line);
      expect(cells).toHaveLength(5);
      rows.set(cells[1]!, cells);
    }
    expect(rows.size).toBe(5);
    expect(rows.get(planningSingleId)).toEqual([
      computeRunHash(planningSingleId).slice(0, 7),
      planningSingleId,
      basename(repoA),
      "planning",
      formatLocalTimestamp(t1),
    ]);
    expect(rows.get(planningMultiId)).toEqual([
      computeRunHash(planningMultiId).slice(0, 7),
      planningMultiId,
      "api,web",
      "planning",
      formatLocalTimestamp(t2),
    ]);
    expect(rows.get(failedSingleId)).toEqual([
      computeRunHash(failedSingleId).slice(0, 7),
      failedSingleId,
      basename(repoA),
      "planning_failed",
      formatLocalTimestamp(t3),
    ]);
    expect(rows.get(failedMultiId)).toEqual([
      computeRunHash(failedMultiId).slice(0, 7),
      failedMultiId,
      "api,web",
      "planning_failed",
      formatLocalTimestamp(t4),
    ]);

    // --here for the single-repo repository
    const hereAIo = createIoCapture();
    expect(
      await runCli(["list", "--here"], {
        cwd: repoA,
        stdout: hereAIo.stdout,
        stderr: hereAIo.stderr,
      }),
    ).toBe(0);
    const hereAOut = hereAIo.getOut();
    expect(hereAOut).toContain(planningSingleId);
    expect(hereAOut).toContain(failedSingleId);
    expect(hereAOut).not.toContain(planningMultiId);
    expect(hereAOut).not.toContain(failedMultiId);
    expect(hereAOut).not.toContain(otherId);

    // --here matches any repository in a multi-repo run
    for (const matchingRepo of [repoB, repoC]) {
      const hereMultiIo = createIoCapture();
      expect(
        await runCli(["list", "--here"], {
          cwd: matchingRepo,
          stdout: hereMultiIo.stdout,
          stderr: hereMultiIo.stderr,
        }),
      ).toBe(0);
      const hereMultiOut = hereMultiIo.getOut();
      expect(hereMultiOut).toContain(planningMultiId);
      expect(hereMultiOut).toContain(failedMultiId);
      expect(hereMultiOut).not.toContain(planningSingleId);
      expect(hereMultiOut).not.toContain(failedSingleId);
      expect(hereMultiOut).not.toContain(otherId);
    }

    // --json
    const jsonIo = createIoCapture();
    expect(
      await runCli(["list", "--json"], {
        cwd: outside,
        stdout: jsonIo.stdout,
        stderr: jsonIo.stderr,
      }),
    ).toBe(0);
    const listed = JSON.parse(jsonIo.getOut()) as RunSummary[];
    expect(listed).toHaveLength(5);
    const byRunId = new Map(listed.map((run) => [run.run_id, run]));
    expect(byRunId.get(planningSingleId)).toEqual({
      run_id: planningSingleId,
      short_id: computeRunHash(planningSingleId).slice(0, 7),
      repo: basename(repoA),
      status: "planning",
      started_at: t1,
      repo_root: repoA,
      repos: singleRepos(planningSingleId, repoA),
    });
    expect(byRunId.get(planningMultiId)).toEqual({
      run_id: planningMultiId,
      short_id: computeRunHash(planningMultiId).slice(0, 7),
      repo: "api,web",
      status: "planning",
      started_at: t2,
      repos: multiRepos(planningMultiId),
    });
    expect(byRunId.get(failedSingleId)?.status).toBe("planning_failed");
    expect(byRunId.get(failedMultiId)?.status).toBe("planning_failed");
    expect(byRunId.get(failedMultiId)?.repo).toBe("api,web");

    // --here --json filters to the matching multi-repo runs from either target
    const hereJsonIo = createIoCapture();
    expect(
      await runCli(["list", "--here", "--json"], {
        cwd: repoB,
        stdout: hereJsonIo.stdout,
        stderr: hereJsonIo.stderr,
      }),
    ).toBe(0);
    const hereListed = JSON.parse(hereJsonIo.getOut()) as RunSummary[];
    expect(hereListed.map((run) => run.run_id).sort()).toEqual(
      [planningMultiId, failedMultiId].sort(),
    );
  });
});

describe("pato status planning states", () => {
  test("planning shows in-progress info with live vs stale PID liveness and plan_log", async () => {
    const repoRoot = await createTempGitRepo();
    const runId = "20260101-010000-status-planning";
    const planLog = join(runsDir, runId, "logs", "plan.log");

    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
    });
    const livePid = sleeper.pid!;
    trackedPids.add(livePid);

    try {
      createRunFixture({
        runId,
        status: "planning",
        repoRoot,
        planLog,
        pid: livePid,
      });

      const liveIo = createIoCapture();
      expect(
        await runCli(["status", runId], {
          cwd: repoRoot,
          stdout: liveIo.stdout,
          stderr: liveIo.stderr,
        }),
      ).toBe(0);
      const liveOut = liveIo.getOut();
      expect(liveOut).toContain("Status:    planning");
      expect(liveOut).toContain("Planning is in progress.");
      expect(liveOut).toContain(`Planner:   alive (pid ${livePid})`);
      expect(liveOut).toContain(`Plan Log:  ${planLog}`);
      expect(liveOut).not.toContain("exited (stale");

      const liveJsonIo = createIoCapture();
      expect(
        await runCli(["status", runId, "--json"], {
          cwd: repoRoot,
          stdout: liveJsonIo.stdout,
          stderr: liveJsonIo.stderr,
        }),
      ).toBe(0);
      const liveJson = JSON.parse(liveJsonIo.getOut()) as StateFile & {
        pid_alive: boolean;
      };
      expect(liveJson.status).toBe("planning");
      expect(liveJson.pid).toBe(livePid);
      expect(liveJson.pid_alive).toBe(true);
      expect(liveJson.plan_log).toBe(planLog);

      sleeper.kill("SIGKILL");
      await new Promise<void>((resolve) => sleeper.once("exit", () => resolve()));
      expect(isPidAlive(livePid)).toBe(false);

      const staleIo = createIoCapture();
      expect(
        await runCli(["status", runId], {
          cwd: repoRoot,
          stdout: staleIo.stdout,
          stderr: staleIo.stderr,
        }),
      ).toBe(0);
      const staleOut = staleIo.getOut();
      expect(staleOut).toContain("Planning is in progress.");
      expect(staleOut).toContain(`Planner:   exited (stale pid ${livePid})`);
      expect(staleOut).toContain("the planner process exited unexpectedly");
      expect(staleOut).toContain(`Plan Log:  ${planLog}`);

      const staleJsonIo = createIoCapture();
      expect(
        await runCli(["status", runId, "--json"], {
          cwd: repoRoot,
          stdout: staleJsonIo.stdout,
          stderr: staleJsonIo.stderr,
        }),
      ).toBe(0);
      const staleJson = JSON.parse(staleJsonIo.getOut()) as StateFile & {
        pid_alive: boolean;
      };
      expect(staleJson.status).toBe("planning");
      expect(staleJson.pid_alive).toBe(false);
    } finally {
      try {
        sleeper.kill("SIGKILL");
      } catch {
        // Already exited
      }
    }
  });

  test("planning_failed shows planning_error and plan_log in table and JSON output", async () => {
    const repoRoot = await createTempGitRepo();
    const runId = "20260101-010100-status-failed";
    const planLog = join(runsDir, runId, "logs", "plan.log");
    const planningError = "planner exited with code 1: invalid output";

    createRunFixture({
      runId,
      status: "planning_failed",
      repoRoot,
      planningError,
      planLog,
      pid: null,
    });

    const io = createIoCapture();
    expect(
      await runCli(["status", runId], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
      }),
    ).toBe(0);
    const out = io.getOut();
    expect(out).toContain("Status:    planning_failed");
    expect(out).toContain("Planning failed.");
    expect(out).toContain(`Planning Error: ${planningError}`);
    expect(out).toContain(`Plan Log:  ${planLog}`);
    expect(out).not.toContain("Planning is in progress.");

    const jsonIo = createIoCapture();
    expect(
      await runCli(["status", runId, "--json"], {
        cwd: repoRoot,
        stdout: jsonIo.stdout,
        stderr: jsonIo.stderr,
      }),
    ).toBe(0);
    const parsed = JSON.parse(jsonIo.getOut()) as StateFile & {
      pid_alive: boolean;
    };
    expect(parsed.status).toBe("planning_failed");
    expect(parsed.planning_error).toBe(planningError);
    expect(parsed.plan_log).toBe(planLog);
    expect(parsed.pid).toBeNull();
    expect(parsed.pid_alive).toBe(false);
  });

  test("awaiting_approval shows the task table and next-step hints in table and JSON output", async () => {
    const repoRoot = await createTempGitRepo();
    const runId = "20260101-010200-status-awaiting";
    const planLog = join(runsDir, runId, "logs", "plan.log");

    createRunFixture({
      runId,
      status: "awaiting_approval",
      repoRoot,
      tasks: [
        { id: "t1", title: "Alpha task" },
        { id: "t2", title: "Beta task" },
      ],
      planLog,
      pid: null,
    });

    const io = createIoCapture();
    expect(
      await runCli(["status", runId], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
      }),
    ).toBe(0);
    const out = io.getOut();
    expect(out).toContain("Status:    awaiting_approval");
    expect(out).toMatch(/^TASK\s+STATUS\s+ATTEMPTS\s+COMMIT\s+TITLE \/ ERROR$/m);
    expect(out).toContain("t1");
    expect(out).toContain("Alpha task");
    expect(out).toContain("t2");
    expect(out).toContain("Beta task");
    expect(out).toContain("Next steps:");
    expect(out).toContain(`pato show ${computeRunHash(runId).slice(0, 7)}`);
    expect(out).toContain(`pato approve ${computeRunHash(runId).slice(0, 7)}`);
    expect(out).not.toContain("Planning is in progress.");

    const jsonIo = createIoCapture();
    expect(
      await runCli(["status", runId, "--json"], {
        cwd: repoRoot,
        stdout: jsonIo.stdout,
        stderr: jsonIo.stderr,
      }),
    ).toBe(0);
    const parsed = JSON.parse(jsonIo.getOut()) as StateFile & {
      pid_alive: boolean;
    };
    expect(parsed.status).toBe("awaiting_approval");
    expect(parsed.pid_alive).toBe(false);
    expect(parsed.tasks.t1?.status).toBe("pending");
    expect(parsed.tasks.t2?.status).toBe("pending");
    expect(parsed.repo_root).toBe(repoRoot);
  });
});

describe("teardown safety", () => {
  test("never signals the test runner PID recorded in run state", () => {
    const repoRoot = createTempDir("pato-bg-repo-");
    const runId = "cleanup-self-pid-run";
    const fixture = createRunFixture({
      runId,
      status: "planning",
      repoRoot,
      planLog: join(runsDir, runId, "logs", "plan.log"),
      pid: process.pid,
    });

    // An in-process foreground plan records `process.pid` in state.json. If a
    // test times out mid-plan, afterEach must skip this PID rather than
    // SIGKILLing the Bun test runner itself.
    expect(readStateFile(fixture.statePath).pid).toBe(process.pid);
  });
});

describe("usage text", () => {
  test("documents --foreground on plan and the show <run-id> command", async () => {
    const run = async (args: string[]) => {
      const io = createIoCapture();
      const code = await runCli(args, { stdout: io.stdout, stderr: io.stderr });
      expect(code).toBe(0);
      expect(io.getErr()).toBe("");
      return io.getOut();
    };

    const usage = await run(["--help"]);
    expect(usage).toBe(getUsageText());
    expect(usage).toMatch(/^ {2}plan\s+Generate a task DAG and plan\.md/m);
    expect(usage).toMatch(/^ {2}show\s+Print the generated plan/m);

    expect(await run(["plan", "--help"])).toMatch(/^ {2}--foreground\s+Wait for planning/m);
    const showHelp = await run(["show", "--help"]);
    expect(showHelp).toContain("usage: pato show <run-id>");
    expect(showHelp).toContain("plan.md");
  });
});
