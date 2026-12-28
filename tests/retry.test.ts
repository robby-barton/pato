import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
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
import { runCli, type SpawnDaemonOptions } from "../src/cli.ts";
import {
  AdapterRegistry,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
} from "../src/engine/adapters/index.ts";
import { runGit } from "../src/engine/git.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import {
  RunStateSchema,
  type StateFile,
  type Task,
  type TaskState,
  type TasksFile,
  type TaskStatus,
} from "../src/schemas.ts";

const tempDirs: string[] = [];
const originalPatoRunsDir = process.env.PATO_RUNS_DIR;
let runsDir = "";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  runsDir = makeTempDir("pato-retry-runs-");
  process.env.PATO_RUNS_DIR = runsDir;
});

afterEach(() => {
  if (originalPatoRunsDir === undefined) {
    delete process.env.PATO_RUNS_DIR;
  } else {
    process.env.PATO_RUNS_DIR = originalPatoRunsDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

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

async function createTempGitRepo(): Promise<string> {
  const repoDir = makeTempDir("pato-retry-repo-");
  await runGit(["init", "-b", "main"], repoDir);
  await runGit(["config", "user.email", "pato-retry-test@example.com"], repoDir);
  await runGit(["config", "user.name", "Pato Retry Test"], repoDir);
  writeFileSync(join(repoDir, "README.md"), "# Retry Test Repo\n", "utf-8");
  writeFileSync(join(repoDir, ".gitignore"), ".pato/\n", "utf-8");
  await runGit(["add", "-A"], repoDir);
  await runGit(["commit", "-m", "initial commit"], repoDir);
  // Git reports canonical paths (resolving symlinks such as /var -> /private/var on macOS).
  return realpathSync(repoDir);
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    depends_on: [],
    files: [`src/${id}.txt`],
    instructions: `Implement ${id}`,
    acceptance_criteria: [`${id} is implemented`],
    ...overrides,
  };
}

function createMockAdapters(
  handler: (opts: AgentRunOptions) => AgentRunResult | Promise<AgentRunResult>,
): AdapterRegistry {
  const adapter: AgentAdapter = {
    name: "mock",
    async run(opts) {
      return await handler(opts);
    },
  };
  return new AdapterRegistry([adapter]);
}

function detectRoleFromLogPath(logPath: string): {
  taskId: string;
  role: "builder" | "investigator" | "reviewer";
  attempt: number;
} {
  const filename = logPath.split(/[\\/]/).pop() ?? "";
  const match = filename.match(/^(.+)\.(builder|investigator|reviewer)\.(\d+)\.jsonl$/);
  if (!match) {
    throw new Error(`Unexpected logPath format: ${logPath}`);
  }
  return {
    taskId: match[1]!,
    role: match[2] as "builder" | "investigator" | "reviewer",
    attempt: Number(match[3]),
  };
}

interface RetryFixture {
  repoRoot: string;
  worktreeRoot: string;
  outsideCwd: string;
  globalConfigPath: string;
  gatesConfigPath: string;
  runId: string;
  runDir: string;
  featureBranch: string;
}

interface RetryFixtureOptions {
  runId?: string;
  tasks: Task[];
  taskStates?: Record<string, Partial<TaskState>>;
  stateOverrides?: Partial<
    Pick<StateFile, "status" | "stage" | "pid" | "error" | "e2e_gates">
  >;
  gates?: Record<string, string[]>;
  e2eGates?: string[];
  builderMaxRetries?: number;
  investigatorMaxSteered?: number;
  createState?: boolean;
}

async function createRetryFixture(options: RetryFixtureOptions): Promise<RetryFixture> {
  const repoRoot = await createTempGitRepo();
  const worktreeRoot = makeTempDir("pato-retry-wt-");
  const outsideCwd = makeTempDir("pato-retry-outside-");
  const configDir = makeTempDir("pato-retry-cfg-");
  const runId = options.runId ?? "20261228-120000-retry";
  const featureBranch = `feat/${runId}`;
  const runDir = join(runsDir, runId);

  mkdirSync(runDir, { recursive: true });

  const globalConfigPath = join(configDir, "config.yaml");
  writeFileSync(
    globalConfigPath,
    JSON.stringify(
      {
        engine: {
          worktree_root: worktreeRoot,
          max_concurrent_agents: 2,
          max_concurrent_gates: 2,
        },
        defaults: {
          harness: "mock",
          max_turns: 10,
          idle_timeout_sec: 30,
          context_files: [],
        },
        roles: {
          builder: { max_retries: options.builderMaxRetries ?? 0 },
          investigator: {
            max_steered_attempts: options.investigatorMaxSteered ?? 0,
          },
        },
      },
      null,
      2,
    ),
    "utf-8",
  );

  const gatesDir = join(repoRoot, ".pato");
  mkdirSync(gatesDir, { recursive: true });
  const gatesConfigPath = join(gatesDir, "gates.yaml");
  writeFileSync(
    gatesConfigPath,
    JSON.stringify(
      {
        gates: options.gates ?? {},
        e2e_gates: options.e2eGates ?? [],
      },
      null,
      2,
    ),
    "utf-8",
  );

  const tasksFile: TasksFile = {
    run_id: runId,
    base_branch: "main",
    feature_branch: featureBranch,
    repo_root: repoRoot,
    tasks: options.tasks,
  };
  writeFileSync(
    join(runDir, "tasks.json"),
    `${JSON.stringify(tasksFile, null, 2)}\n`,
    "utf-8",
  );
  writeFileSync(join(runDir, "spec.md"), "# Retry spec\n", "utf-8");
  writeFileSync(join(runDir, "plan.md"), "# Plan\n", "utf-8");

  const tasks: Record<string, TaskState> = {};
  for (const task of options.tasks) {
    const taskOverrides = options.taskStates?.[task.id];
    tasks[task.id] = {
      status: taskOverrides?.status ?? "pending",
      attempts: taskOverrides?.attempts ?? 0,
      investigated: taskOverrides?.investigated ?? false,
      worktree: taskOverrides?.worktree ?? null,
      commit_sha: taskOverrides?.commit_sha ?? null,
      last_error: taskOverrides?.last_error ?? null,
      skip_review: taskOverrides?.skip_review ?? false,
    };
  }

  if (options.createState !== false) {
    const now = new Date().toISOString();
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "partial_failure",
      stage: "done",
      error: null,
      e2e_gates: { status: "pending", results: [] },
      pid: null,
      started_at: now,
      updated_at: now,
      tasks,
      ...options.stateOverrides,
    });
  }

  return {
    repoRoot,
    worktreeRoot,
    outsideCwd,
    globalConfigPath,
    gatesConfigPath,
    runId,
    runDir,
    featureBranch,
  };
}

function createBlockingRunAdapters(): AdapterRegistry {
  return createMockAdapters((opts) => {
    const { taskId, role } = detectRoleFromLogPath(opts.logPath);
    if (role === "builder") {
      return {
        rawOutput: `intentional builder failure for ${taskId}`,
        exitCode: 1,
        timedOut: false,
      };
    }
    if (role === "investigator") {
      return {
        rawOutput: JSON.stringify({
          action: "block",
          root_cause: `intentional block for ${taskId}`,
          guidance: "",
        }),
        exitCode: 0,
        timedOut: false,
      };
    }
    throw new Error(`Unexpected role ${role} during blocking run`);
  });
}

async function approveIntoBlockedRun(fixture: RetryFixture): Promise<{
  blockedState: StateFile;
  t1Worktree: string;
}> {
  const io = createIoCapture();
  const code = await runCli(["approve", fixture.runId, "--foreground"], {
    cwd: fixture.outsideCwd,
    globalConfigPath: fixture.globalConfigPath,
    gatesConfigPath: fixture.gatesConfigPath,
    adapters: createBlockingRunAdapters(),
    stdout: io.stdout,
    stderr: io.stderr,
  });
  expect(code).toBe(0);

  const blockedState = readStateFile(join(fixture.runDir, "state.json"));
  expect(blockedState.status).toBe("partial_failure");
  expect(blockedState.stage).toBe("done");
  expect(blockedState.tasks.t1?.status).toBe("blocked");
  expect(blockedState.tasks.t2?.status).toBe("blocked");
  expect(blockedState.tasks.t2?.last_error).toContain("t1");

  const t1Worktree = blockedState.tasks.t1?.worktree;
  expect(t1Worktree).toBeTruthy();
  expect(existsSync(t1Worktree!)).toBe(true);
  return { blockedState, t1Worktree: t1Worktree! };
}

describe("retry schema backwards compatibility", () => {
  test("RunStateSchema.parse and readStateFile default missing skip_review to false and preserve explicit values", () => {
    const now = new Date().toISOString();
    const legacyState = {
      run_id: "legacy-run",
      repo_root: "/tmp/legacy-repo",
      status: "partial_failure",
      stage: "done",
      error: null,
      e2e_gates: { status: "pending", results: [] },
      pid: null,
      started_at: now,
      updated_at: now,
      tasks: {
        t1: {
          status: "blocked",
          attempts: 2,
          investigated: true,
          worktree: null,
          commit_sha: null,
          last_error: "legacy failure",
        },
        t2: {
          status: "pending",
          attempts: 0,
          investigated: false,
          worktree: null,
          commit_sha: null,
          last_error: null,
          skip_review: true,
        },
        t3: {
          status: "merged",
          attempts: 1,
          investigated: false,
          worktree: null,
          commit_sha: "abc1234",
          last_error: null,
          skip_review: false,
        },
      },
    };

    const parsed = RunStateSchema.parse(legacyState);
    expect(parsed.tasks.t1?.skip_review).toBe(false);
    expect(parsed.tasks.t2?.skip_review).toBe(true);
    expect(parsed.tasks.t3?.skip_review).toBe(false);

    const runDir = join(runsDir, "legacy-run");
    mkdirSync(runDir, { recursive: true });
    const statePath = join(runDir, "state.json");
    writeFileSync(statePath, JSON.stringify(legacyState, null, 2), "utf-8");

    const fromFile = readStateFile(statePath);
    expect(fromFile.tasks.t1?.skip_review).toBe(false);
    expect(fromFile.tasks.t2?.skip_review).toBe(true);
    expect(fromFile.tasks.t3?.skip_review).toBe(false);
  });
});

describe("pato retry validation and rejection", () => {
  test("rejects missing run-id or task-id with usage error", async () => {
    const spawnCalls: SpawnDaemonOptions[] = [];
    const spawnDaemon = (opts: SpawnDaemonOptions) => {
      spawnCalls.push(opts);
      return 9999;
    };

    const missingRunIo = createIoCapture();
    const missingRunCode = await runCli(["retry"], {
      spawnDaemon,
      stdout: missingRunIo.stdout,
      stderr: missingRunIo.stderr,
    });
    expect(missingRunCode).toBe(1);
    expect(missingRunIo.getErr()).toContain("Usage: pato retry");

    const missingTaskIo = createIoCapture();
    const missingTaskCode = await runCli(["retry", "some-run"], {
      spawnDaemon,
      stdout: missingTaskIo.stdout,
      stderr: missingTaskIo.stderr,
    });
    expect(missingTaskCode).toBe(1);
    expect(missingTaskIo.getErr()).toContain("Usage: pato retry");
    expect(spawnCalls).toHaveLength(0);
  });

  test("rejects an unknown run id", async () => {
    const outsideCwd = makeTempDir("pato-retry-unknown-run-");
    const spawnCalls: SpawnDaemonOptions[] = [];
    const io = createIoCapture();
    const code = await runCli(["retry", "missing-run-id", "t1"], {
      cwd: outsideCwd,
      spawnDaemon: (opts) => {
        spawnCalls.push(opts);
        return 9999;
      },
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(1);
    expect(io.getErr()).toContain('Run "missing-run-id" not found');
    expect(spawnCalls).toHaveLength(0);
  });

  test("rejects an unknown task id without modifying state or spawning a daemon", async () => {
    const fixture = await createRetryFixture({
      tasks: [makeTask("t1")],
      taskStates: { t1: { status: "blocked", last_error: "needs retry" } },
    });
    const statePath = join(fixture.runDir, "state.json");
    const stateBefore = readFileSync(statePath, "utf-8");
    const spawnCalls: SpawnDaemonOptions[] = [];
    const io = createIoCapture();

    const code = await runCli(["retry", fixture.runId, "t999"], {
      cwd: fixture.outsideCwd,
      globalConfigPath: fixture.globalConfigPath,
      gatesConfigPath: fixture.gatesConfigPath,
      spawnDaemon: (opts) => {
        spawnCalls.push(opts);
        return 9999;
      },
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(1);
    expect(io.getErr()).toContain('Task "t999" not found in run');
    expect(readFileSync(statePath, "utf-8")).toBe(stateBefore);
    expect(spawnCalls).toHaveLength(0);
  });

  const nonBlockedStatuses: TaskStatus[] = [
    "pending",
    "running",
    "verifying",
    "investigating",
    "reviewing",
    "merged",
  ];

  for (const status of nonBlockedStatuses) {
    test(`rejects non-blocked task status "${status}" without modifying state or spawning a daemon`, async () => {
      const fixture = await createRetryFixture({
        tasks: [makeTask("t1")],
        taskStates: {
          t1: {
            status,
            attempts: 2,
            investigated: status === "investigating",
            last_error: "existing failure",
          },
        },
      });
      const statePath = join(fixture.runDir, "state.json");
      const stateBefore = readFileSync(statePath, "utf-8");
      const spawnCalls: SpawnDaemonOptions[] = [];
      const io = createIoCapture();

      const code = await runCli(["retry", fixture.runId, "t1"], {
        cwd: fixture.outsideCwd,
        globalConfigPath: fixture.globalConfigPath,
        gatesConfigPath: fixture.gatesConfigPath,
        spawnDaemon: (opts) => {
          spawnCalls.push(opts);
          return 9999;
        },
        stdout: io.stdout,
        stderr: io.stderr,
      });

      expect(code).toBe(1);
      const stderr = io.getErr();
      expect(stderr).toContain(`status is "${status}"`);
      expect(stderr).toContain("blocked");
      expect(readFileSync(statePath, "utf-8")).toBe(stateBefore);
      expect(spawnCalls).toHaveLength(0);
    });
  }

  test("rejects retry when the run has a live daemon pid", async () => {
    const fixture = await createRetryFixture({
      tasks: [makeTask("t1")],
      taskStates: { t1: { status: "blocked", last_error: "needs retry" } },
      stateOverrides: {
        status: "running",
        stage: "executing",
        pid: process.pid,
      },
    });
    const statePath = join(fixture.runDir, "state.json");
    const stateBefore = readFileSync(statePath, "utf-8");
    const spawnCalls: SpawnDaemonOptions[] = [];
    const io = createIoCapture();

    const code = await runCli(["retry", fixture.runId, "t1"], {
      cwd: fixture.outsideCwd,
      globalConfigPath: fixture.globalConfigPath,
      gatesConfigPath: fixture.gatesConfigPath,
      spawnDaemon: (opts) => {
        spawnCalls.push(opts);
        return 9999;
      },
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(1);
    expect(io.getErr()).toContain("already running");
    expect(io.getErr()).toContain(String(process.pid));
    expect(readFileSync(statePath, "utf-8")).toBe(stateBefore);
    expect(spawnCalls).toHaveLength(0);
  });
});

describe("pato retry reset behavior", () => {
  test("detached retry resets the blocked task and eligible downstream tasks, leaves merged and other-blocked tasks alone, and records the spawned pid", async () => {
    const fixture = await createRetryFixture({
      runId: "20261228-130000-reset",
      tasks: [
        makeTask("t1"),
        makeTask("t2", { depends_on: ["t1"] }),
        makeTask("t3"),
        makeTask("t4"),
        makeTask("t5", { depends_on: ["t1", "t4"] }),
      ],
      taskStates: {
        t1: {
          status: "blocked",
          attempts: 3,
          investigated: true,
          commit_sha: "deadbeef",
          last_error: "t1 failed",
        },
        t2: {
          status: "blocked",
          attempts: 1,
          last_error: 'Blocked by upstream task "t1"',
        },
        t3: {
          status: "merged",
          attempts: 1,
          commit_sha: "abc1234",
          last_error: null,
        },
        t4: {
          status: "blocked",
          attempts: 2,
          investigated: true,
          last_error: "t4 still blocked",
        },
        t5: {
          status: "blocked",
          attempts: 2,
          last_error: 'Blocked by upstream task "t4"',
        },
      },
      stateOverrides: {
        status: "partial_failure",
        stage: "done",
        error: "previous run error",
        e2e_gates: {
          status: "failed",
          results: [{ command: "false", exit_code: 1, output: "failed" }],
        },
      },
    });

    const spawnCalls: SpawnDaemonOptions[] = [];
    const io = createIoCapture();
    const code = await runCli(["retry", fixture.runId, "t1"], {
      cwd: fixture.outsideCwd,
      globalConfigPath: fixture.globalConfigPath,
      gatesConfigPath: fixture.gatesConfigPath,
      spawnDaemon: (opts) => {
        spawnCalls.push(opts);
        return 4242;
      },
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.repoRoot).toBe(fixture.repoRoot);
    expect(spawnCalls[0]?.runId).toBe(fixture.runId);
    expect(io.getOut()).toContain("Daemon started (pid 4242)");

    const state = readStateFile(join(fixture.runDir, "state.json"));
    expect(state.status).toBe("running");
    expect(state.stage).toBe("executing");
    expect(state.error).toBeNull();
    expect(state.e2e_gates).toEqual({ status: "pending", results: [] });
    expect(state.pid).toBe(4242);

    expect(state.tasks.t1).toMatchObject({
      status: "pending",
      attempts: 0,
      investigated: false,
      last_error: null,
      skip_review: false,
      commit_sha: null,
      worktree: null,
    });
    expect(state.tasks.t2?.status).toBe("pending");
    expect(state.tasks.t2?.last_error).toBeNull();
    expect(state.tasks.t3?.status).toBe("merged");
    expect(state.tasks.t3?.commit_sha).toBe("abc1234");
    expect(state.tasks.t4?.status).toBe("blocked");
    expect(state.tasks.t4?.last_error).toBe("t4 still blocked");
    expect(state.tasks.t5?.status).toBe("blocked");
    expect(state.tasks.t5?.last_error).toBe('Blocked by upstream task "t4"');
  });
});

describe("pato retry worktree reuse and recreation", () => {
  function makeBlockedWorktreeFixture(runId: string): Promise<RetryFixture> {
    return createRetryFixture({
      runId,
      tasks: [
        makeTask("t1", {
          files: ["src/manual.txt", "src/builder.txt"],
        }),
        makeTask("t2", {
          depends_on: ["t1"],
          files: ["src/dependent.txt"],
        }),
      ],
      taskStates: {
        t1: { status: "pending" },
        t2: { status: "pending" },
      },
      stateOverrides: {
        status: "awaiting_approval",
        stage: "awaiting_approval",
      },
      gates: {
        "src/**": ["test -f src/manual.txt"],
      },
      e2eGates: [
        "grep -q 'manual patch content' src/manual.txt",
        "test -f src/dependent.txt",
      ],
      builderMaxRetries: 0,
      investigatorMaxSteered: 0,
    });
  }

  for (const patchMode of ["uncommitted", "committed"] as const) {
    test(`foreground retry reuses the existing ${patchMode} patched worktree and completes dependent task and e2e gates`, async () => {
      const runId = `20261228-140000-reuse-${patchMode}`;
      const fixture = await makeBlockedWorktreeFixture(runId);
      const { t1Worktree } = await approveIntoBlockedRun(fixture);

      const manualContent = "manual patch content\n";
      mkdirSync(join(t1Worktree, "src"), { recursive: true });
      writeFileSync(join(t1Worktree, "src", "manual.txt"), manualContent, "utf-8");
      if (patchMode === "committed") {
        await runGit(["add", "src/manual.txt"], t1Worktree);
        const commitRes = await runGit(["commit", "-m", "manual patch"], t1Worktree);
        expect(commitRes.exitCode).toBe(0);
      }

      const builderCwds = new Map<string, string>();
      let t1SawPatch = false;
      let t2SawPatch = false;
      let reviewerCalls = 0;

      const retryAdapters = createMockAdapters((opts) => {
        const { taskId, role } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          builderCwds.set(taskId, opts.cwd);
          if (taskId === "t1") {
            expect(opts.cwd).toBe(t1Worktree);
            t1SawPatch =
              existsSync(join(opts.cwd, "src", "manual.txt")) &&
              readFileSync(join(opts.cwd, "src", "manual.txt"), "utf-8") ===
                manualContent;
            writeFileSync(
              join(opts.cwd, "src", "builder.txt"),
              "builder retry output\n",
              "utf-8",
            );
          } else if (taskId === "t2") {
            expect(opts.cwd).not.toBe(t1Worktree);
            t2SawPatch =
              existsSync(join(opts.cwd, "src", "manual.txt")) &&
              readFileSync(join(opts.cwd, "src", "manual.txt"), "utf-8") ===
                manualContent;
            writeFileSync(
              join(opts.cwd, "src", "dependent.txt"),
              "dependent task output\n",
              "utf-8",
            );
          } else {
            throw new Error(`Unexpected task ${taskId}`);
          }
          return { rawOutput: "implemented", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          reviewerCalls++;
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role} during retry`);
      });

      const io = createIoCapture();
      const code = await runCli(
        ["retry", fixture.runId, "t1", "--foreground"],
        {
          cwd: fixture.outsideCwd,
          globalConfigPath: fixture.globalConfigPath,
          gatesConfigPath: fixture.gatesConfigPath,
          adapters: retryAdapters,
          stdout: io.stdout,
          stderr: io.stderr,
        },
      );

      expect(code).toBe(0);
      expect(io.getErr()).toBe("");

      const finalState = readStateFile(join(fixture.runDir, "state.json"));
      expect(finalState.status).toBe("completed");
      expect(finalState.stage).toBe("done");
      expect(finalState.error).toBeNull();
      expect(finalState.e2e_gates.status).toBe("passed");
      expect(finalState.e2e_gates.results).toHaveLength(2);
      expect(finalState.tasks.t1?.status).toBe("merged");
      expect(finalState.tasks.t1?.worktree).toBeNull();
      expect(finalState.tasks.t2?.status).toBe("merged");
      expect(finalState.tasks.t2?.worktree).toBeNull();

      expect(builderCwds.get("t1")).toBe(t1Worktree);
      expect(builderCwds.get("t2")).toBeDefined();
      expect(t1SawPatch).toBe(true);
      expect(t2SawPatch).toBe(true);
      expect(reviewerCalls).toBe(2);
      expect(existsSync(t1Worktree)).toBe(false);

      const manualOnFeature = await runGit(
        ["show", `${fixture.featureBranch}:src/manual.txt`],
        fixture.repoRoot,
      );
      expect(manualOnFeature.exitCode).toBe(0);
      expect(manualOnFeature.stdout).toContain("manual patch content");

      const dependentOnFeature = await runGit(
        ["show", `${fixture.featureBranch}:src/dependent.txt`],
        fixture.repoRoot,
      );
      expect(dependentOnFeature.exitCode).toBe(0);
      expect(dependentOnFeature.stdout).toContain("dependent task output");

      if (patchMode === "committed") {
        const log = await runGit(
          ["log", "--format=%s", fixture.featureBranch],
          fixture.repoRoot,
        );
        expect(log.stdout).toContain("manual patch");
      }
    });
  }

  test("foreground retry recreates a missing worktree cleanly from the feature branch and completes", async () => {
    const runId = "20261228-150000-recreate";
    const fixture = await makeBlockedWorktreeFixture(runId);
    const { t1Worktree } = await approveIntoBlockedRun(fixture);

    // Leave a stale file behind, then delete the whole worktree directory.
    writeFileSync(join(t1Worktree, "stale.txt"), "stale\n", "utf-8");
    rmSync(t1Worktree, { recursive: true, force: true });
    expect(existsSync(t1Worktree)).toBe(false);

    // Put a task-unrelated commit on the feature branch so recreation can be proven
    // to come from feat/<run-id> rather than from the base branch.
    const seedWorktree = join(fixture.worktreeRoot, `${runId}-seed`);
    const seedAdd = await runGit(
      ["worktree", "add", "--detach", seedWorktree, fixture.featureBranch],
      fixture.repoRoot,
    );
    expect(seedAdd.exitCode).toBe(0);
    mkdirSync(join(seedWorktree, "src"), { recursive: true });
    writeFileSync(
      join(seedWorktree, "src", "feature-only.txt"),
      "already on feature branch\n",
      "utf-8",
    );
    await runGit(["add", "src/feature-only.txt"], seedWorktree);
    const seedCommit = await runGit(
      ["commit", "-m", "seed feature branch commit"],
      seedWorktree,
    );
    expect(seedCommit.exitCode).toBe(0);
    const seedSha = (await runGit(["rev-parse", "HEAD"], seedWorktree)).stdout.trim();
    await runGit(
      ["update-ref", `refs/heads/${fixture.featureBranch}`, seedSha],
      fixture.repoRoot,
    );
    await runGit(
      ["worktree", "remove", "--force", seedWorktree],
      fixture.repoRoot,
    );

    let t1BuilderCwd = "";
    let t1SawFeatureFile = false;
    let t1SawStaleFile = true;
    let t2SawRecreatedFile = false;

    const retryAdapters = createMockAdapters((opts) => {
      const { taskId, role } = detectRoleFromLogPath(opts.logPath);
      if (role === "builder") {
        if (taskId === "t1") {
          t1BuilderCwd = opts.cwd;
          t1SawStaleFile = existsSync(join(opts.cwd, "stale.txt"));
          t1SawFeatureFile =
            existsSync(join(opts.cwd, "src", "feature-only.txt")) &&
            readFileSync(join(opts.cwd, "src", "feature-only.txt"), "utf-8") ===
              "already on feature branch\n";
          mkdirSync(join(opts.cwd, "src"), { recursive: true });
          writeFileSync(
            join(opts.cwd, "src", "manual.txt"),
            "manual patch content\n",
            "utf-8",
          );
        } else if (taskId === "t2") {
          t2SawRecreatedFile =
            existsSync(join(opts.cwd, "src", "manual.txt")) &&
            readFileSync(join(opts.cwd, "src", "manual.txt"), "utf-8") ===
              "manual patch content\n";
          writeFileSync(
            join(opts.cwd, "src", "dependent.txt"),
            "dependent task output\n",
            "utf-8",
          );
        } else {
          throw new Error(`Unexpected task ${taskId}`);
        }
        return { rawOutput: "implemented", exitCode: 0, timedOut: false };
      }
      if (role === "reviewer") {
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      }
      throw new Error(`Unexpected role ${role} during retry`);
    });

    const io = createIoCapture();
    const code = await runCli(
      ["retry", fixture.runId, "t1", "--foreground"],
      {
        cwd: fixture.outsideCwd,
        globalConfigPath: fixture.globalConfigPath,
        gatesConfigPath: fixture.gatesConfigPath,
        adapters: retryAdapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");
    expect(t1BuilderCwd).toBe(t1Worktree);
    expect(t1SawStaleFile).toBe(false);
    expect(t1SawFeatureFile).toBe(true);
    expect(t2SawRecreatedFile).toBe(true);

    const finalState = readStateFile(join(fixture.runDir, "state.json"));
    expect(finalState.status).toBe("completed");
    expect(finalState.stage).toBe("done");
    expect(finalState.e2e_gates.status).toBe("passed");
    expect(finalState.tasks.t1?.status).toBe("merged");
    expect(finalState.tasks.t2?.status).toBe("merged");

    const featureOnlyOnFeature = await runGit(
      ["show", `${fixture.featureBranch}:src/feature-only.txt`],
      fixture.repoRoot,
    );
    expect(featureOnlyOnFeature.exitCode).toBe(0);
    expect(featureOnlyOnFeature.stdout).toContain("already on feature branch");

    const staleOnFeature = await runGit(
      ["show", `${fixture.featureBranch}:stale.txt`],
      fixture.repoRoot,
    );
    expect(staleOnFeature.exitCode).not.toBe(0);
  });
});

describe("pato retry --skip-review behavior", () => {
  test("--skip-review merges a passing task without calling the reviewer and clears skip_review after merge", async () => {
    const markerPath = join(makeTempDir("pato-retry-marker-"), "gate-ran.txt");
    const fixture = await createRetryFixture({
      runId: "20261228-160000-skip-review-pass",
      tasks: [makeTask("t1", { files: ["src/output.txt"] })],
      taskStates: {
        t1: {
          status: "blocked",
          attempts: 2,
          last_error: "previous failure",
        },
      },
      gates: {
        "src/**": [`test -f src/output.txt && touch '${markerPath}'`],
      },
    });

    let builderCalls = 0;
    let reviewerCalls = 0;
    const adapters = createMockAdapters((opts) => {
      const { taskId, role } = detectRoleFromLogPath(opts.logPath);
      if (role === "builder") {
        builderCalls++;
        mkdirSync(join(opts.cwd, "src"), { recursive: true });
        writeFileSync(
          join(opts.cwd, "src", "output.txt"),
          `output for ${taskId}\n`,
          "utf-8",
        );
        return { rawOutput: "implemented", exitCode: 0, timedOut: false };
      }
      if (role === "reviewer") {
        reviewerCalls++;
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      }
      throw new Error(`Unexpected role ${role}: reviewer must not be invoked`);
    });

    const io = createIoCapture();
    const code = await runCli(
      ["retry", fixture.runId, "t1", "--skip-review", "--foreground"],
      {
        cwd: fixture.outsideCwd,
        globalConfigPath: fixture.globalConfigPath,
        gatesConfigPath: fixture.gatesConfigPath,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");
    expect(builderCalls).toBe(1);
    expect(reviewerCalls).toBe(0);
    expect(existsSync(markerPath)).toBe(true);

    const finalState = readStateFile(join(fixture.runDir, "state.json"));
    expect(finalState.status).toBe("completed");
    expect(finalState.stage).toBe("done");
    expect(finalState.tasks.t1?.status).toBe("merged");
    expect(finalState.tasks.t1?.skip_review).toBe(false);
    expect(finalState.tasks.t1?.worktree).toBeNull();

    const outputOnFeature = await runGit(
      ["show", `${fixture.featureBranch}:src/output.txt`],
      fixture.repoRoot,
    );
    expect(outputOnFeature.exitCode).toBe(0);
    expect(outputOnFeature.stdout).toContain("output for t1");
  });

  test("--skip-review still enforces verification gates and leaves a failing task blocked without calling the reviewer", async () => {
    const fixture = await createRetryFixture({
      runId: "20261228-170000-skip-review-gate-fail",
      tasks: [makeTask("t1", { files: ["src/output.txt"] })],
      taskStates: {
        t1: {
          status: "blocked",
          attempts: 2,
          last_error: "previous failure",
        },
      },
      gates: {
        "src/**": ["test -f src/required.txt"],
      },
    });

    let builderCalls = 0;
    let investigatorCalls = 0;
    let reviewerCalls = 0;
    const adapters = createMockAdapters((opts) => {
      const { taskId, role } = detectRoleFromLogPath(opts.logPath);
      if (role === "builder") {
        builderCalls++;
        mkdirSync(join(opts.cwd, "src"), { recursive: true });
        // Deliberately do not create src/required.txt so verification gates fail.
        writeFileSync(
          join(opts.cwd, "src", "output.txt"),
          `output for ${taskId}\n`,
          "utf-8",
        );
        return { rawOutput: "implemented", exitCode: 0, timedOut: false };
      }
      if (role === "investigator") {
        investigatorCalls++;
        return {
          rawOutput: JSON.stringify({
            action: "block",
            root_cause: "verification gates failed",
            guidance: "",
          }),
          exitCode: 0,
          timedOut: false,
        };
      }
      if (role === "reviewer") {
        reviewerCalls++;
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      }
      throw new Error(`Unexpected role ${role}`);
    });

    const io = createIoCapture();
    const code = await runCli(
      ["retry", fixture.runId, "t1", "--skip-review", "--foreground"],
      {
        cwd: fixture.outsideCwd,
        globalConfigPath: fixture.globalConfigPath,
        gatesConfigPath: fixture.gatesConfigPath,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );

    expect(code).toBe(0);
    expect(builderCalls).toBe(1);
    expect(reviewerCalls).toBe(0);
    expect(investigatorCalls).toBe(1);

    const finalState = readStateFile(join(fixture.runDir, "state.json"));
    expect(finalState.status).toBe("partial_failure");
    expect(finalState.stage).toBe("done");
    expect(finalState.tasks.t1?.status).toBe("blocked");
    expect(finalState.tasks.t1?.last_error).toBeTruthy();

    // The failed task output must never have been merged into the feature branch.
    const outputOnFeature = await runGit(
      ["show", `${fixture.featureBranch}:src/output.txt`],
      fixture.repoRoot,
    );
    expect(outputOnFeature.exitCode).not.toBe(0);
  });
});
