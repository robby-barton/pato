import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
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
import { basename, join } from "node:path";
import {
  formatStatusTable,
  getUsageText,
  persistMergeMetadata,
  resolveRunIdInDir,
  runCli,
  type SpawnDaemonOptions,
  type SpawnPlannerOptions,
} from "../src/cli.ts";
import {
  AdapterRegistry,
  type AgentAdapter,
} from "../src/engine/adapters/index.ts";
import { getHeadSha, runGit } from "../src/engine/git.ts";
import { defaultPrCommandRunner, type PrCommandRunner } from "../src/engine/pr.ts";
import { computeRunHash, formatShortIds } from "../src/engine/run-id.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import { formatLocalTimestamp } from "../src/engine/time.ts";
import type {
  RunStatus,
  StateFile,
  StateFileInput,
  TaskStatus,
  TasksFile,
} from "../src/schemas.ts";

const tempDirs: string[] = [];
const originalLoomRunsDir = process.env.LOOM_RUNS_DIR;
const originalLoomGlobalConfig = process.env.LOOM_GLOBAL_CONFIG;

const STARTED_AT = "2026-12-28T12:00:00.000Z";

let runsDir = "";

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

async function runCapture(
  argv: string[],
  overrides: Parameters<typeof runCli>[1] = {},
): Promise<{ code: number; out: string; err: string }> {
  const io = createIoCapture();
  const code = await runCli(argv, {
    ...overrides,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  return { code, out: io.getOut(), err: io.getErr() };
}

async function createGitRepo(): Promise<string> {
  const repoRoot = createTempDir("loom-run-id-repo-");
  expect((await runGit(["init", "-b", "main"], repoRoot)).exitCode).toBe(0);
  await runGit(["config", "user.email", "loom-test@example.com"], repoRoot);
  await runGit(["config", "user.name", "Loom Test"], repoRoot);
  writeFileSync(join(repoRoot, "README.md"), "# Test Repo\n", "utf-8");
  await runGit(["add", "-A"], repoRoot);
  expect((await runGit(["commit", "-m", "initial commit"], repoRoot)).exitCode).toBe(0);
  return realpathSync(repoRoot);
}

interface RunFixture {
  runId: string;
  repoRoot: string;
  status: RunStatus;
  pid?: number | null;
  taskStatus?: TaskStatus;
  startedAt?: string;
  mergedAt?: string;
}

/** Writes a minimal but loadable run (tasks.json, plan.md, state.json) under `runsDir`. */
function writeRunFixture(opts: RunFixture): string {
  const runDir = join(runsDir, opts.runId);
  mkdirSync(runDir, { recursive: true });

  const tasksFile: TasksFile = {
    run_id: opts.runId,
    base_branch: "main",
    feature_branch: `feat/${opts.runId}`,
    repo_root: opts.repoRoot,
    tasks: [
      {
        id: "t1",
        title: "Add short run IDs",
        depends_on: [],
        files: [],
        instructions: "Implement short run IDs.",
        acceptance_criteria: [],
      },
    ],
  };
  writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");
  writeFileSync(join(runDir, "plan.md"), `# Plan for ${opts.runId}\n`, "utf-8");

  const startedAt = opts.startedAt ?? STARTED_AT;
  const state: StateFileInput = {
    run_id: opts.runId,
    repo_root: opts.repoRoot,
    status: opts.status,
    stage: "done",
    error: null,
    pid: opts.pid ?? null,
    started_at: startedAt,
    updated_at: startedAt,
    tasks: {
      t1: {
        status: opts.taskStatus ?? "pending",
        attempts: 0,
        investigated: false,
        worktree: null,
        commit_sha: null,
        last_error: null,
      },
    },
    ...(opts.mergedAt !== undefined ? { merged_at: opts.mergedAt } : {}),
  };
  const statePath = join(runDir, "state.json");
  writeStateAtomic(statePath, state);
  return statePath;
}

function shortIdOf(runId: string, length = 7): string {
  return computeRunHash(runId).slice(0, length);
}

/** Finds two run IDs whose SHA-256 hashes share the first 4 hex characters (deterministic). */
function findFourCharCollision(): [string, string] {
  const seen = new Map<string, string>();
  for (let i = 0; i < 100_000; i++) {
    const runId = `20261228-120000-collide-${i}`;
    const prefix = computeRunHash(runId).slice(0, 4);
    const earlier = seen.get(prefix);
    if (earlier !== undefined) {
      return [earlier, runId];
    }
    seen.set(prefix, runId);
  }
  throw new Error("no 4-char hash collision found");
}

/** Finds two run IDs whose SHA-256 hashes share the first 7 hex characters (deterministic). */
function findSevenCharCollision(): [string, string] {
  const seen = new Map<string, string>();
  for (let i = 0; i < 1_000_000; i++) {
    const runId = `20261228-120000-seven-collide-${i}`;
    const prefix = computeRunHash(runId).slice(0, 7);
    const earlier = seen.get(prefix);
    if (earlier !== undefined) {
      return [earlier, runId];
    }
    seen.set(prefix, runId);
  }
  throw new Error("no 7-char hash collision found");
}

const PLANNER_TASKS: TasksFile = {
  run_id: "ignored",
  base_branch: "main",
  feature_branch: "feat/ignored",
  tasks: [
    {
      id: "t1",
      title: "Replanned task",
      depends_on: [],
      files: [],
      instructions: "Do the replanned work.",
      acceptance_criteria: [],
    },
  ],
};

function createPlannerAdapters(): AdapterRegistry {
  const adapter: AgentAdapter = {
    name: "pi",
    async run(opts) {
      if (opts.systemPrompt.includes("senior software architect")) {
        return {
          rawOutput: `\`\`\`json\n${JSON.stringify(PLANNER_TASKS)}\n\`\`\``,
          exitCode: 0,
          timedOut: false,
        };
      }
      throw new Error("unexpected role invocation");
    },
  };
  return new AdapterRegistry([adapter]);
}

beforeEach(() => {
  runsDir = createTempDir("loom-run-id-cli-runs-");
  process.env.LOOM_RUNS_DIR = runsDir;

  const globalConfigPath = join(createTempDir("loom-run-id-cli-config-"), "config.yaml");
  writeFileSync(
    globalConfigPath,
    [
      "engine:",
      `  worktree_root: "${createTempDir("loom-run-id-cli-wt-")}"`,
      "roles:",
      "  planner:",
      "    model: run-id-planner-model",
    ].join("\n"),
    "utf-8",
  );
  process.env.LOOM_GLOBAL_CONFIG = globalConfigPath;
});

afterEach(() => {
  if (originalLoomRunsDir === undefined) {
    delete process.env.LOOM_RUNS_DIR;
  } else {
    process.env.LOOM_RUNS_DIR = originalLoomRunsDir;
  }
  if (originalLoomGlobalConfig === undefined) {
    delete process.env.LOOM_GLOBAL_CONFIG;
  } else {
    process.env.LOOM_GLOBAL_CONFIG = originalLoomGlobalConfig;
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CLI <run-id> resolution by short hash", () => {
  test("loom status accepts a 7-char short hash, an uppercase short hash, and a 4-char prefix", async () => {
    const runId = "20261228-120000-status-short";
    const repoRoot = createTempDir("loom-run-id-status-repo-");
    writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });

    const byShort = await runCapture(["status", shortIdOf(runId), "--json"]);
    expect(byShort.code).toBe(0);
    expect(JSON.parse(byShort.out).run_id).toBe(runId);

    const byUpper = await runCapture(["status", shortIdOf(runId).toUpperCase(), "--json"]);
    expect(byUpper.code).toBe(0);
    expect(JSON.parse(byUpper.out).run_id).toBe(runId);

    const byPrefix = await runCapture(["status", shortIdOf(runId, 4), "--json"]);
    expect(byPrefix.code).toBe(0);
    expect(JSON.parse(byPrefix.out).run_id).toBe(runId);
  });

  test("loom show prints the plan for the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120001-show-short";
    writeRunFixture({ runId, repoRoot: createTempDir("loom-run-id-show-repo-"), status: "awaiting_approval" });

    const result = await runCapture(["show", shortIdOf(runId)]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`Run:       ${runId} (${shortIdOf(runId)})\n`);
    expect(result.out.endsWith(`\n\n# Plan for ${runId}\n`)).toBe(true);
  });

  test("loom approve starts the daemon for the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120002-approve-short";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["approve", shortIdOf(runId)], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424242;
      },
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Approved run "${runId}"`);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.runId).toBe(runId);
    expect(spawned[0]!.runDir).toBe(join(runsDir, runId));
    expect(readStateFile(statePath).status).toBe("running");
    expect(readStateFile(statePath).pid).toBe(424242);
  });

  test("loom replan revises the plan of the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120003-replan-short";
    const repoRoot = createTempDir("loom-run-id-replan-repo-");
    const statePath = writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });

    const result = await runCapture(["replan", shortIdOf(runId), "Keep one task"], {
      cwd: repoRoot,
      adapters: createPlannerAdapters(),
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Updated Run ID: ${runId}`);
    expect(readStateFile(statePath).status).toBe("awaiting_approval");
    const tasks = JSON.parse(readFileSync(join(runsDir, runId, "tasks.json"), "utf-8")) as TasksFile;
    expect(tasks.tasks[0]?.title).toBe("Replanned task");
  });

  test("loom resume restarts the daemon for the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120004-resume-short";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "running",
      pid: 999999,
      taskStatus: "running",
    });

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["resume", shortIdOf(runId)], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424243;
      },
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Resumed run "${runId}"`);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.runId).toBe(runId);
    expect(readStateFile(statePath).pid).toBe(424243);
  });

  test("loom retry re-queues the blocked task of the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120005-retry-short";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "partial_failure",
      taskStatus: "blocked",
    });

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["retry", shortIdOf(runId), "t1"], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424244;
      },
    });

    expect(result.code).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.runId).toBe(runId);
    expect(readStateFile(statePath).tasks.t1?.status).not.toBe("blocked");
  });

  test("loom merge merges the feature branch of the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120006-merge-short";
    const featureBranch = `feat/${runId}`;
    const repoRoot = await createGitRepo();
    expect((await runGit(["checkout", "-b", featureBranch], repoRoot)).exitCode).toBe(0);
    writeFileSync(join(repoRoot, "feature.txt"), "feature\n", "utf-8");
    await runGit(["add", "-A"], repoRoot);
    expect((await runGit(["commit", "-m", "feature work"], repoRoot)).exitCode).toBe(0);
    expect((await runGit(["checkout", "main"], repoRoot)).exitCode).toBe(0);
    const statePath = writeRunFixture({ runId, repoRoot, status: "completed" });

    const result = await runCapture(["merge", shortIdOf(runId)], { cwd: repoRoot });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Merged run "${runId}"`);
    const state = readStateFile(statePath);
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commit).toBe(await getHeadSha(repoRoot));
    expect((await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${featureBranch}`], repoRoot)).exitCode).not.toBe(0);
  });

  test("loom pr --dry-run previews the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120007-pr-short";
    const repoRoot = await createGitRepo();
    const remoteDir = createTempDir("loom-run-id-pr-remote-");
    await runGit(["init", "--bare", "-b", "main", remoteDir], repoRoot);
    await runGit(["remote", "add", "origin", remoteDir], repoRoot);
    await runGit(["branch", `feat/${runId}`], repoRoot);
    const statePath = writeRunFixture({ runId, repoRoot, status: "completed" });

    const result = await runCapture(["pr", shortIdOf(runId), "--dry-run", "--title", "Ship short ids"], {
      cwd: repoRoot,
    });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`git push -u origin feat/${runId}`);
    expect(result.out).toContain(runId);
    expect(readStateFile(statePath).pr_url).toBeUndefined();
  });

  test("loom abort stops the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120008-abort-short";
    const repoRoot = createTempDir("loom-run-id-abort-repo-");
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "running",
      pid: null,
      taskStatus: "running",
    });

    const result = await runCapture(["abort", shortIdOf(runId)], { cwd: repoRoot });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Aborted run "${runId}"`);
    const state = readStateFile(statePath);
    expect(state.status).toBe("aborted");
    expect(state.pid).toBeNull();
  });

  test("a 4-char uppercase prefix resolves for show", async () => {
    const runId = "20261228-120009-prefix-forms";
    const repoRoot = createTempDir("loom-run-id-prefix-repo-");
    writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });

    const shown = await runCapture(["show", shortIdOf(runId, 4).toUpperCase()]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`Run:       ${runId} (${shortIdOf(runId)})\n`);
    expect(shown.out.endsWith(`\n\n# Plan for ${runId}\n`)).toBe(true);
  });

  test("an uppercase 4-char prefix resolves to the canonical run for approve", async () => {
    const runId = "20261228-120012-approve-upper";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["approve", shortIdOf(runId, 4).toUpperCase()], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424250;
      },
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Approved run "${runId}"`);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.runId).toBe(runId);
    expect(spawned[0]!.runDir).toBe(join(runsDir, runId));
    expect(readStateFile(statePath).status).toBe("running");
    expect(readStateFile(statePath).pid).toBe(424250);
  });

  test("an uppercase 4-char prefix resolves to the canonical run for replan", async () => {
    const runId = "20261228-120013-replan-upper";
    const repoRoot = createTempDir("loom-run-id-replan-upper-repo-");
    const statePath = writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });

    const result = await runCapture(["replan", shortIdOf(runId, 4).toUpperCase(), "Keep one task"], {
      cwd: repoRoot,
      adapters: createPlannerAdapters(),
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Updated Run ID: ${runId}`);
    expect(readStateFile(statePath).status).toBe("awaiting_approval");
    const tasks = JSON.parse(readFileSync(join(runsDir, runId, "tasks.json"), "utf-8")) as TasksFile;
    expect(tasks.tasks[0]?.title).toBe("Replanned task");
  });

  test("an uppercase 4-char prefix resolves to the canonical run for resume", async () => {
    const runId = "20261228-120014-resume-upper";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "running",
      pid: 999999,
      taskStatus: "running",
    });

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["resume", shortIdOf(runId, 4).toUpperCase()], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424251;
      },
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Resumed run "${runId}"`);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.runId).toBe(runId);
    expect(readStateFile(statePath).pid).toBe(424251);
  });

  test("an uppercase 4-char prefix resolves to the canonical run for retry", async () => {
    const runId = "20261228-120015-retry-upper";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "partial_failure",
      taskStatus: "blocked",
    });

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["retry", shortIdOf(runId, 4).toUpperCase(), "t1"], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424252;
      },
    });

    expect(result.code).toBe(0);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.runId).toBe(runId);
    expect(readStateFile(statePath).tasks.t1?.status).not.toBe("blocked");
  });

  test("an uppercase 4-char prefix resolves to the canonical run for merge", async () => {
    const runId = "20261228-120016-merge-upper";
    const featureBranch = `feat/${runId}`;
    const repoRoot = await createGitRepo();
    expect((await runGit(["checkout", "-b", featureBranch], repoRoot)).exitCode).toBe(0);
    writeFileSync(join(repoRoot, "feature.txt"), "feature\n", "utf-8");
    await runGit(["add", "-A"], repoRoot);
    expect((await runGit(["commit", "-m", "feature work"], repoRoot)).exitCode).toBe(0);
    expect((await runGit(["checkout", "main"], repoRoot)).exitCode).toBe(0);
    const statePath = writeRunFixture({ runId, repoRoot, status: "completed" });

    const result = await runCapture(["merge", shortIdOf(runId, 4).toUpperCase()], { cwd: repoRoot });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Merged run "${runId}"`);
    const state = readStateFile(statePath);
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commit).toBe(await getHeadSha(repoRoot));
    expect((await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${featureBranch}`], repoRoot)).exitCode).not.toBe(0);
  });

  test("an uppercase 4-char prefix resolves to the canonical run for pr --dry-run", async () => {
    const runId = "20261228-120017-pr-upper";
    const repoRoot = await createGitRepo();
    const remoteDir = createTempDir("loom-run-id-pr-upper-remote-");
    await runGit(["init", "--bare", "-b", "main", remoteDir], repoRoot);
    await runGit(["remote", "add", "origin", remoteDir], repoRoot);
    await runGit(["branch", `feat/${runId}`], repoRoot);
    const statePath = writeRunFixture({ runId, repoRoot, status: "completed" });

    const result = await runCapture(["pr", shortIdOf(runId, 4).toUpperCase(), "--dry-run", "--title", "Ship upper ids"], {
      cwd: repoRoot,
    });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`git push -u origin feat/${runId}`);
    expect(result.out).toContain(runId);
    expect(readStateFile(statePath).pr_url).toBeUndefined();
  });

  test("an uppercase 4-char prefix resolves to the canonical run for abort", async () => {
    const runId = "20261228-120018-abort-upper";
    const repoRoot = createTempDir("loom-run-id-abort-upper-repo-");
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "running",
      pid: null,
      taskStatus: "running",
    });

    const result = await runCapture(["abort", shortIdOf(runId, 4).toUpperCase()], { cwd: repoRoot });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Aborted run "${runId}"`);
    const state = readStateFile(statePath);
    expect(state.status).toBe("aborted");
    expect(state.pid).toBeNull();
  });

  test("a prefix shorter than 4 hex characters fails with a clear error", async () => {
    const runId = "20261228-120010-too-short";
    writeRunFixture({ runId, repoRoot: createTempDir("loom-run-id-short-repo-"), status: "awaiting_approval" });

    const result = await runCapture(["status", shortIdOf(runId, 3)]);

    expect(result.code).toBe(1);
    expect(result.err).toContain("too short");
    expect(result.err).toContain("at least 4 hex characters");
  });

  test("unknown run IDs and non-matching prefixes fail with a not-found error", async () => {
    const runId = "20261228-120011-unknown";
    writeRunFixture({ runId, repoRoot: createTempDir("loom-run-id-unknown-repo-"), status: "awaiting_approval" });
    const missingPrefix = computeRunHash(runId).startsWith("0000") ? "1111" : "0000";

    for (const input of ["no-such-run", "zzzz", missingPrefix]) {
      const commands: string[][] = [
        ["status", input],
        ["show", input],
        ["approve", input],
        ["replan", input, "Keep it"],
        ["resume", input],
        ["retry", input, "t1"],
        ["merge", input],
        ["pr", input],
        ["abort", input],
      ];
      for (const argv of commands) {
        const result = await runCapture(argv);
        expect(result.code).toBe(1);
        expect(result.err).toContain(`Run "${input}" not found`);
      }
    }
  });

  test("an ambiguous 4-char prefix lists each colliding run with its short hash, status, local time, and full run ID", async () => {
    const [mergedRunId, runningRunId] = findFourCharCollision();
    const repoRoot = createTempDir("loom-run-id-ambiguous-repo-");
    const mergedStartedAt = "2026-12-28T12:00:00.000Z";
    const runningStartedAt = "2026-12-28T13:00:00.000Z";
    writeRunFixture({
      runId: mergedRunId,
      repoRoot,
      status: "completed",
      startedAt: mergedStartedAt,
      mergedAt: "2026-12-28T12:30:00.000Z",
    });
    writeRunFixture({
      runId: runningRunId,
      repoRoot,
      status: "running",
      startedAt: runningStartedAt,
    });

    const prefix = computeRunHash(mergedRunId).slice(0, 4);
    expect(computeRunHash(runningRunId).slice(0, 4)).toBe(prefix);

    const result = await runCapture(["status", prefix]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(`Run ID prefix "${prefix}" is ambiguous`);

    const shortIds = formatShortIds([mergedRunId, runningRunId]);
    const mergedShort = shortIds.get(mergedRunId)!;
    const runningShort = shortIds.get(runningRunId)!;
    expect(mergedShort.length).toBeGreaterThanOrEqual(7);
    expect(runningShort.length).toBeGreaterThanOrEqual(7);
    expect(mergedShort.startsWith(prefix)).toBe(true);
    expect(runningShort.startsWith(prefix)).toBe(true);

    const mergedLine = result.err.split("\n").find((line) => line.includes(mergedRunId));
    const runningLine = result.err.split("\n").find((line) => line.includes(runningRunId));
    expect(mergedLine).toBeDefined();
    expect(runningLine).toBeDefined();
    expect(mergedLine).toContain(mergedShort);
    expect(mergedLine).toContain("merged");
    expect(mergedLine).toContain(formatLocalTimestamp(mergedStartedAt));
    expect(runningLine).toContain(runningShort);
    expect(runningLine).toContain("running");
    expect(runningLine).toContain(formatLocalTimestamp(runningStartedAt));
  });

  test("getUsageText documents that <run-id> accepts a full run ID or a short hash prefix", () => {
    const usage = getUsageText();
    expect(usage).toMatch(/full run ID or a short hash prefix/);
    expect(usage).toContain("minimum 4 hex characters");
  });
});

/**
 * Command runner for `loom pr` whose `git push` is rejected, so the run reports a push failure.
 * `gh auth status` is stubbed as logged in, and the push URL is a GitHub stand-in so preflight
 * accepts the remote. No PR is ever created.
 */
function createPushFailingRunner(): PrCommandRunner {
  return {
    async runGit(args, cwd) {
      if (args[0] === "push") {
        return { exitCode: 1, stdout: "", stderr: "remote rejected: simulated push failure" };
      }
      if (args[0] === "remote" && args[1] === "get-url" && args[2] === "--push") {
        return {
          exitCode: 0,
          stdout: `https://github.com/loom-test/${basename(cwd)}.git\n`,
          stderr: "",
        };
      }
      return defaultPrCommandRunner.runGit(args, cwd);
    },
    async runGh(args) {
      if (args[0] === "auth" && args[1] === "status") {
        return { exitCode: 0, stdout: "Logged in to github.com\n", stderr: "" };
      }
      return { exitCode: 1, stdout: "", stderr: `unexpected gh call: ${args.join(" ")}` };
    },
  };
}

/** Returns the run reference that follows `loom <command>` in CLI output (the first match). */
function hintRef(output: string, command: string): string {
  const match = output.match(new RegExp(`loom ${command} ([^\\s\`]+)`));
  if (!match?.[1]) {
    throw new Error(`Expected "loom ${command} <ref>" in output:\n${output}`);
  }
  return match[1];
}

describe("short hash IDs in loom plan output and next-step hints", () => {
  /** The single run directory under the (per-test, empty) runs root. */
  function onlyRunId(): string {
    const runIds = readdirSync(runsDir).filter((name) =>
      existsSync(join(runsDir, name, "state.json")),
    );
    expect(runIds).toHaveLength(1);
    return runIds[0]!;
  }

  test("detached loom plan prints the 7-char short ID, keeps full paths, and the ID resolves back", async () => {
    const repoRoot = await createGitRepo();
    const spawned: SpawnPlannerOptions[] = [];

    const plan = await runCapture(["plan", "Detached short id plan", "--base", "main"], {
      cwd: repoRoot,
      spawnPlanner: (opts) => {
        spawned.push(opts);
        return 515151;
      },
    });

    expect(plan.code).toBe(0);
    expect(plan.err).toBe("");
    expect(spawned).toHaveLength(1);
    const runId = spawned[0]!.runId;
    const shortId = shortIdOf(runId);
    expect(shortId).toHaveLength(7);

    const runDir = join(runsDir, runId);
    const statePath = join(runDir, "state.json");
    const planLogPath = join(runDir, "logs", "plan.log");

    expect(plan.out).toContain(`Run ID: ${shortId} (${runId})\n`);
    expect(plan.out).toContain("Status: planning (pid 515151)\n");
    expect(plan.out).toContain(`Logs:   ${planLogPath}\n`);
    expect(plan.out).toContain(
      `Check progress with \`loom list\` or \`loom status ${shortId}\`, then view the plan with \`loom show ${shortId}\`.\n`,
    );
    expect(plan.out).not.toContain(`loom status ${runId}`);
    expect(plan.out).not.toContain(`loom show ${runId}`);

    // state.json keeps the canonical full run_id.
    const state = readStateFile(statePath);
    expect(state.run_id).toBe(runId);
    expect(state.pid).toBe(515151);
    expect(state.plan_log).toBe(planLogPath);

    // The printed short ID resolves back to the canonical run for every hinted command.
    expect(resolveRunIdInDir(runsDir, shortId)).toBe(runId);
    const status = await runCapture(["status", shortId, "--json"]);
    expect(status.code).toBe(0);
    const payload = JSON.parse(status.out) as { run_id: string; short_id: string; status: string };
    expect(payload.run_id).toBe(runId);
    expect(payload.short_id).toBe(shortId);
    expect(payload.status).toBe("planning");

    // The exact plain `loom status <short-id>` command from the hint displays the canonical run.
    const plainStatus = await runCapture(["status", shortId]);
    expect(plainStatus.code).toBe(0);
    expect(plainStatus.out).toContain(`Run:       ${runId} (${shortId})\n`);
    expect(plainStatus.out).not.toContain(`loom status ${runId}`);

    const shown = await runCapture(["show", shortId]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`Planning is still in progress for run "${runId}" (${shortId})`);
  });

  test("loom plan --foreground prints the short ID and approve hint, and the printed ID resolves back", async () => {
    const repoRoot = await createGitRepo();

    const plan = await runCapture(["plan", "Foreground short id plan", "--base", "main", "--foreground"], {
      cwd: repoRoot,
      adapters: createPlannerAdapters(),
    });

    expect(plan.code).toBe(0);
    const runId = onlyRunId();
    const shortId = shortIdOf(runId);
    expect(plan.out).toContain(`\nRun ID: ${shortId} (${runId})\n`);
    expect(plan.out).toContain(
      `Status: awaiting_approval (run \`loom approve ${shortId}\` to start)\n`,
    );
    expect(plan.out).not.toContain(`loom approve ${runId}`);

    expect(resolveRunIdInDir(runsDir, shortId)).toBe(runId);
    const status = await runCapture(["status", shortId]);
    expect(status.code).toBe(0);
    expect(status.out).toContain(`Run:       ${runId} (${shortId})\n`);
    expect(hintRef(status.out, "show")).toBe(shortId);
    expect(hintRef(status.out, "approve")).toBe(shortId);

    const shown = await runCapture(["show", shortId]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`Run:       ${runId} (${shortId})\n`);
  });

  test("loom status for an awaiting_approval run prints short IDs in Next steps that resolve back", async () => {
    const runId = "20261228-120020-status-hints";
    writeRunFixture({ runId, repoRoot: createTempDir("loom-run-id-hints-repo-"), status: "awaiting_approval" });
    const shortId = shortIdOf(runId);

    const status = await runCapture(["status", shortId]);

    expect(status.code).toBe(0);
    expect(status.out).toContain("Next steps:\n");
    expect(hintRef(status.out, "show")).toBe(shortId);
    expect(hintRef(status.out, "approve")).toBe(shortId);
    expect(status.out).not.toContain(`loom show ${runId}`);
    expect(status.out).not.toContain(`loom approve ${runId}`);

    expect(resolveRunIdInDir(runsDir, hintRef(status.out, "approve"))).toBe(runId);
    expect(resolveRunIdInDir(runsDir, hintRef(status.out, "show"))).toBe(runId);
  });

  test("formatStatusTable honours an explicit extended colliding short ID in Next steps", async () => {
    const [runA, runB] = findSevenCharCollision();
    const repoRoot = createTempDir("loom-run-id-collide-status-repo-");
    const statePathA = writeRunFixture({ runId: runA, repoRoot, status: "awaiting_approval" });
    writeRunFixture({ runId: runB, repoRoot, status: "awaiting_approval" });

    // Both runs share their first 7 characters, so the collision-aware ID extends past 7.
    const extended = formatShortIds([runA, runB]).get(runA)!;
    expect(extended.length).toBeGreaterThanOrEqual(8);
    expect(extended.startsWith(shortIdOf(runA))).toBe(true);

    const direct = formatStatusTable(readStateFile(statePathA), false, undefined, {
      shortId: extended,
    });
    expect(direct).toContain(`Run:       ${runA} (${extended})\n`);
    expect(hintRef(direct, "show")).toBe(extended);
    expect(hintRef(direct, "approve")).toBe(extended);
    expect(direct).not.toContain(`loom approve ${runA}`);

    // Through the CLI, the extended ID is what the hints print and it resolves to runA.
    expect(resolveRunIdInDir(runsDir, extended)).toBe(runA);
    const status = await runCapture(["status", extended]);
    expect(status.code).toBe(0);
    expect(status.out).toContain(`Run:       ${runA} (${extended})\n`);
    expect(hintRef(status.out, "approve")).toBe(extended);
    expect(hintRef(status.out, "show")).toBe(extended);
  });

  test("loom show for a planning run prints the status hint with the short ID and keeps the full Plan Log path", async () => {
    const runId = "20261228-120021-show-planning";
    const statePath = writeRunFixture({
      runId,
      repoRoot: createTempDir("loom-run-id-planning-repo-"),
      status: "planning",
    });
    const planLog = join(runsDir, runId, "logs", "plan.log");
    writeStateAtomic(statePath, { ...readStateFile(statePath), plan_log: planLog });
    const shortId = shortIdOf(runId);

    const shown = await runCapture(["show", shortId]);

    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`Check progress with: loom status ${shortId}\n`);
    expect(shown.out).not.toContain(`loom status ${runId}`);
    expect(shown.out).toContain(`Plan Log:  ${planLog}\n`);
    expect(resolveRunIdInDir(runsDir, shortId)).toBe(runId);

    const status = await runCapture(["status", shortId, "--json"]);
    expect(status.code).toBe(0);
    expect((JSON.parse(status.out) as { run_id: string }).run_id).toBe(runId);
  });

  test("loom approve on a partial_failure run points at loom resume with the short ID", async () => {
    const runId = "20261228-120022-approve-partial";
    const repoRoot = createTempDir("loom-run-id-partial-repo-");
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "partial_failure",
      taskStatus: "blocked",
    });
    const shortId = shortIdOf(runId);

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["approve", shortId], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424260;
      },
    });

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(`use \`loom resume ${shortId}\``);
    expect(result.err).not.toContain(`loom resume ${runId}`);
    expect(spawned).toHaveLength(0);
    expect(readStateFile(statePath).status).toBe("partial_failure");

    expect(resolveRunIdInDir(runsDir, hintRef(result.err, "resume"))).toBe(runId);
  });

  test("loom pr push failure prints a rerun hint with the short ID and preserved flags that resolves back", async () => {
    const runId = "20261228-120023-pr-push-fail";
    const repoRoot = await createGitRepo();
    const remoteDir = createTempDir("loom-run-id-pr-push-remote-");
    await runGit(["init", "--bare", "-b", "main", remoteDir], repoRoot);
    await runGit(["remote", "add", "origin", remoteDir], repoRoot);
    await runGit(["remote", "add", "upstream", remoteDir], repoRoot);
    await runGit(["branch", `feat/${runId}`], repoRoot);
    const statePath = writeRunFixture({ runId, repoRoot, status: "completed" });
    const shortId = shortIdOf(runId);

    const result = await runCapture(
      ["pr", shortId, "--draft", "--title", "Ship it now", "--remote", "upstream"],
      { cwd: repoRoot, prCommandRunner: createPushFailingRunner() },
    );

    expect(result.code).toBe(1);
    expect(result.out).toContain(`loom pr ${shortId} --draft --title 'Ship it now' --remote upstream`);
    expect(result.out).not.toContain(`loom pr ${runId}`);
    expect(readStateFile(statePath).pr_url).toBeUndefined();

    expect(resolveRunIdInDir(runsDir, hintRef(result.out, "pr"))).toBe(runId);
  });

  test("persistMergeMetadata recovery error re-run hint uses the caller-supplied short ID", async () => {
    const runId = "20261228-120024-merge-recovery";
    const statePath = writeRunFixture({
      runId,
      repoRoot: createTempDir("loom-run-id-merge-recovery-repo-"),
      status: "completed",
    });
    const runDir = join(runsDir, runId);
    // A directory at statePath lets merge-pending.json be written into runDir, while the atomic
    // rename onto statePath fails.
    const blockedStatePath = join(runDir, "state-is-a-directory");
    mkdirSync(blockedStatePath);
    const state: StateFile = readStateFile(statePath);
    // Deliberately an extended ID so the assertion proves the caller-supplied value is printed
    // rather than a freshly computed 7-char default.
    const shortId = shortIdOf(runId, 8);
    expect(shortId).not.toBe(shortIdOf(runId));

    expect(() =>
      persistMergeMetadata(
        runId,
        { runDir, statePath: blockedStatePath },
        state,
        { merged_at: "2026-12-28T12:00:00.000Z", merge_commit: "abc1234" },
        "Merge of this run",
        shortId,
      ),
    ).toThrow(`Re-run "loom merge ${shortId}" to record the merge metadata`);
    expect(existsSync(join(runDir, "merge-pending.json"))).toBe(true);

    // The supplied short ID printed in the re-run hint resolves back to the canonical run.
    expect(resolveRunIdInDir(runsDir, shortId)).toBe(runId);
  });
});
