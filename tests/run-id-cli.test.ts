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
  loadRunByInput,
  persistMergeMetadata,
  resolveRunByInput,
  resolveRunIdInDir,
  runCli,
  type SpawnDaemonOptions,
  type SpawnPlannerOptions,
} from "../src/cli.ts";
import { AdapterRegistry, type AgentAdapter } from "../src/engine/adapters/index.ts";
import { getHeadSha, runGit } from "../src/engine/git.ts";
import { defaultPrCommandRunner, type PrCommandRunner } from "../src/engine/pr.ts";
import { computeRunHash, formatShortIds, RunIdError } from "../src/engine/run-id.ts";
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
const originalPatoRunsDir = process.env.PATO_RUNS_DIR;
const originalPatoGlobalConfig = process.env.PATO_GLOBAL_CONFIG;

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
  const repoRoot = createTempDir("pato-run-id-repo-");
  expect((await runGit(["init", "-b", "main"], repoRoot)).exitCode).toBe(0);
  await runGit(["config", "user.email", "pato-test@example.com"], repoRoot);
  await runGit(["config", "user.name", "Pato Test"], repoRoot);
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
  runsDir = createTempDir("pato-run-id-cli-runs-");
  process.env.PATO_RUNS_DIR = runsDir;

  const globalConfigPath = join(createTempDir("pato-run-id-cli-config-"), "config.yaml");
  writeFileSync(
    globalConfigPath,
    [
      "engine:",
      `  worktree_root: "${createTempDir("pato-run-id-cli-wt-")}"`,
      "roles:",
      "  planner:",
      "    model: run-id-planner-model",
    ].join("\n"),
    "utf-8",
  );
  process.env.PATO_GLOBAL_CONFIG = globalConfigPath;
});

afterEach(() => {
  if (originalPatoRunsDir === undefined) {
    delete process.env.PATO_RUNS_DIR;
  } else {
    process.env.PATO_RUNS_DIR = originalPatoRunsDir;
  }
  if (originalPatoGlobalConfig === undefined) {
    delete process.env.PATO_GLOBAL_CONFIG;
  } else {
    process.env.PATO_GLOBAL_CONFIG = originalPatoGlobalConfig;
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("CLI <run-id> resolution by short hash", () => {
  test("pato status accepts a 7-char short hash, an uppercase short hash, and a 4-char prefix", async () => {
    const runId = "20261228-120000-status-short";
    const repoRoot = createTempDir("pato-run-id-status-repo-");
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

  test("pato show prints the plan for the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120001-show-short";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-show-repo-"),
      status: "awaiting_approval",
    });

    const result = await runCapture(["show", shortIdOf(runId)]);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`Run:       ${runId} (${shortIdOf(runId)})\n`);
    expect(result.out.endsWith(`\n\n# Plan for ${runId}\n`)).toBe(true);
  });

  test("pato approve starts the daemon for the canonical run when given a 7-char short hash", async () => {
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

  test("pato replan revises the plan of the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120003-replan-short";
    const repoRoot = createTempDir("pato-run-id-replan-repo-");
    const statePath = writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });

    const result = await runCapture(["replan", shortIdOf(runId), "Keep one task"], {
      cwd: repoRoot,
      adapters: createPlannerAdapters(),
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Updated Run ID: ${runId}`);
    expect(readStateFile(statePath).status).toBe("awaiting_approval");
    const tasks = JSON.parse(
      readFileSync(join(runsDir, runId, "tasks.json"), "utf-8"),
    ) as TasksFile;
    expect(tasks.tasks[0]?.title).toBe("Replanned task");
  });

  test("pato resume restarts the daemon for the canonical run when given a 7-char short hash", async () => {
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

  test("pato retry re-queues the blocked task of the canonical run when given a 7-char short hash", async () => {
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

  test("pato merge merges the feature branch of the canonical run when given a 7-char short hash", async () => {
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
    expect(
      (await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${featureBranch}`], repoRoot))
        .exitCode,
    ).not.toBe(0);
  });

  test("pato pr --dry-run previews the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120007-pr-short";
    const repoRoot = await createGitRepo();
    const remoteDir = createTempDir("pato-run-id-pr-remote-");
    await runGit(["init", "--bare", "-b", "main", remoteDir], repoRoot);
    await runGit(["remote", "add", "origin", remoteDir], repoRoot);
    await runGit(["branch", `feat/${runId}`], repoRoot);
    const statePath = writeRunFixture({ runId, repoRoot, status: "completed" });

    const result = await runCapture(
      ["pr", shortIdOf(runId), "--dry-run", "--title", "Ship short ids"],
      {
        cwd: repoRoot,
      },
    );

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`git push -u origin feat/${runId}`);
    expect(result.out).toContain(runId);
    expect(readStateFile(statePath).pr_url).toBeUndefined();
  });

  test("pato logs accepts a 7-char short hash, an uppercase short hash, and a 4-char prefix", async () => {
    const runId = "20261228-120008-logs-short";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-logs-repo-"),
      status: "completed",
    });
    const logsDir = join(runsDir, runId, "logs");
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, "daemon.log"), "short hash daemon line\n", "utf-8");
    const daemonLog = join(logsDir, "daemon.log");

    const byShort = await runCapture(["logs", shortIdOf(runId), "--path"]);
    expect(byShort.code).toBe(0);
    expect(byShort.out).toBe(`${daemonLog}\n`);

    const byUpper = await runCapture(["logs", shortIdOf(runId).toUpperCase(), "--path"]);
    expect(byUpper.code).toBe(0);
    expect(byUpper.out).toBe(`${daemonLog}\n`);

    const byPrefix = await runCapture(["logs", shortIdOf(runId, 4), "--daemon"], { isTTY: false });
    expect(byPrefix.code).toBe(0);
    expect(byPrefix.out).toBe(`=== daemon ===\nshort hash daemon line\n`);
  });

  test("pato abort stops the canonical run when given a 7-char short hash", async () => {
    const runId = "20261228-120008-abort-short";
    const repoRoot = createTempDir("pato-run-id-abort-repo-");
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
    const repoRoot = createTempDir("pato-run-id-prefix-repo-");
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
    const repoRoot = createTempDir("pato-run-id-replan-upper-repo-");
    const statePath = writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });

    const result = await runCapture(
      ["replan", shortIdOf(runId, 4).toUpperCase(), "Keep one task"],
      {
        cwd: repoRoot,
        adapters: createPlannerAdapters(),
      },
    );

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Updated Run ID: ${runId}`);
    expect(readStateFile(statePath).status).toBe("awaiting_approval");
    const tasks = JSON.parse(
      readFileSync(join(runsDir, runId, "tasks.json"), "utf-8"),
    ) as TasksFile;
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

    const result = await runCapture(["merge", shortIdOf(runId, 4).toUpperCase()], {
      cwd: repoRoot,
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Merged run "${runId}"`);
    const state = readStateFile(statePath);
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commit).toBe(await getHeadSha(repoRoot));
    expect(
      (await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${featureBranch}`], repoRoot))
        .exitCode,
    ).not.toBe(0);
  });

  test("an uppercase 4-char prefix resolves to the canonical run for pr --dry-run", async () => {
    const runId = "20261228-120017-pr-upper";
    const repoRoot = await createGitRepo();
    const remoteDir = createTempDir("pato-run-id-pr-upper-remote-");
    await runGit(["init", "--bare", "-b", "main", remoteDir], repoRoot);
    await runGit(["remote", "add", "origin", remoteDir], repoRoot);
    await runGit(["branch", `feat/${runId}`], repoRoot);
    const statePath = writeRunFixture({ runId, repoRoot, status: "completed" });

    const result = await runCapture(
      ["pr", shortIdOf(runId, 4).toUpperCase(), "--dry-run", "--title", "Ship upper ids"],
      {
        cwd: repoRoot,
      },
    );

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`git push -u origin feat/${runId}`);
    expect(result.out).toContain(runId);
    expect(readStateFile(statePath).pr_url).toBeUndefined();
  });

  test("an uppercase 4-char prefix resolves to the canonical run for abort", async () => {
    const runId = "20261228-120018-abort-upper";
    const repoRoot = createTempDir("pato-run-id-abort-upper-repo-");
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "running",
      pid: null,
      taskStatus: "running",
    });

    const result = await runCapture(["abort", shortIdOf(runId, 4).toUpperCase()], {
      cwd: repoRoot,
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Aborted run "${runId}"`);
    const state = readStateFile(statePath);
    expect(state.status).toBe("aborted");
    expect(state.pid).toBeNull();
  });

  test("a prefix shorter than 4 hex characters fails with a clear error", async () => {
    const runId = "20261228-120010-too-short";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-short-repo-"),
      status: "awaiting_approval",
    });

    const result = await runCapture(["status", shortIdOf(runId, 3)]);

    expect(result.code).toBe(1);
    expect(result.err).toContain("too short");
    expect(result.err).toContain("at least 4 hex characters");
  });

  test("unknown run IDs and non-matching prefixes fail with a not-found error", async () => {
    const runId = "20261228-120011-unknown";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-unknown-repo-"),
      status: "awaiting_approval",
    });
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
    const repoRoot = createTempDir("pato-run-id-ambiguous-repo-");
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
 * Command runner for `pato pr` whose `git push` is rejected, so the run reports a push failure.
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
          stdout: `https://github.com/pato-test/${basename(cwd)}.git\n`,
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

/** Returns the run reference that follows `pato <command>` in CLI output (the first match). */
function hintRef(output: string, command: string): string {
  const match = output.match(new RegExp(`pato ${command} ([^\\s\`]+)`));
  if (!match?.[1]) {
    throw new Error(`Expected "pato ${command} <ref>" in output:\n${output}`);
  }
  return match[1];
}

describe("short hash IDs in pato plan output and next-step hints", () => {
  /** The single run directory under the (per-test, empty) runs root. */
  function onlyRunId(): string {
    const runIds = readdirSync(runsDir).filter((name) =>
      existsSync(join(runsDir, name, "state.json")),
    );
    expect(runIds).toHaveLength(1);
    return runIds[0]!;
  }

  test("detached pato plan prints the 7-char short ID, keeps full paths, and the ID resolves back", async () => {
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
      `Check progress with \`pato list\` or \`pato status ${shortId}\`, then view the plan with \`pato show ${shortId}\`.\n`,
    );
    expect(plan.out).not.toContain(`pato status ${runId}`);
    expect(plan.out).not.toContain(`pato show ${runId}`);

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

    // The exact plain `pato status <short-id>` command from the hint displays the canonical run.
    const plainStatus = await runCapture(["status", shortId]);
    expect(plainStatus.code).toBe(0);
    expect(plainStatus.out).toContain(`Run:       ${runId} (${shortId})\n`);
    expect(plainStatus.out).not.toContain(`pato status ${runId}`);

    const shown = await runCapture(["show", shortId]);
    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`Planning is still in progress for run "${runId}" (${shortId})`);
  });

  test("pato plan --foreground prints the short ID and approve hint, and the printed ID resolves back", async () => {
    const repoRoot = await createGitRepo();

    const plan = await runCapture(
      ["plan", "Foreground short id plan", "--base", "main", "--foreground"],
      {
        cwd: repoRoot,
        adapters: createPlannerAdapters(),
      },
    );

    expect(plan.code).toBe(0);
    const runId = onlyRunId();
    const shortId = shortIdOf(runId);
    expect(plan.out).toContain(`\nRun ID: ${shortId} (${runId})\n`);
    expect(plan.out).toContain(
      `Status: awaiting_approval (run \`pato approve ${shortId}\` to start)\n`,
    );
    expect(plan.out).not.toContain(`pato approve ${runId}`);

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

  test("pato status for an awaiting_approval run prints short IDs in Next steps that resolve back", async () => {
    const runId = "20261228-120020-status-hints";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-hints-repo-"),
      status: "awaiting_approval",
    });
    const shortId = shortIdOf(runId);

    const status = await runCapture(["status", shortId]);

    expect(status.code).toBe(0);
    expect(status.out).toContain("Next steps:\n");
    expect(hintRef(status.out, "show")).toBe(shortId);
    expect(hintRef(status.out, "approve")).toBe(shortId);
    expect(status.out).not.toContain(`pato show ${runId}`);
    expect(status.out).not.toContain(`pato approve ${runId}`);

    expect(resolveRunIdInDir(runsDir, hintRef(status.out, "approve"))).toBe(runId);
    expect(resolveRunIdInDir(runsDir, hintRef(status.out, "show"))).toBe(runId);
  });

  test("formatStatusTable honours an explicit extended colliding short ID in Next steps", async () => {
    const [runA, runB] = findSevenCharCollision();
    const repoRoot = createTempDir("pato-run-id-collide-status-repo-");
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
    expect(direct).not.toContain(`pato approve ${runA}`);

    // Through the CLI, the extended ID is what the hints print and it resolves to runA.
    expect(resolveRunIdInDir(runsDir, extended)).toBe(runA);
    const status = await runCapture(["status", extended]);
    expect(status.code).toBe(0);
    expect(status.out).toContain(`Run:       ${runA} (${extended})\n`);
    expect(hintRef(status.out, "approve")).toBe(extended);
    expect(hintRef(status.out, "show")).toBe(extended);
  });

  test("pato show for a planning run prints the status hint with the short ID and keeps the full Plan Log path", async () => {
    const runId = "20261228-120021-show-planning";
    const statePath = writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-planning-repo-"),
      status: "planning",
    });
    const planLog = join(runsDir, runId, "logs", "plan.log");
    writeStateAtomic(statePath, { ...readStateFile(statePath), plan_log: planLog });
    const shortId = shortIdOf(runId);

    const shown = await runCapture(["show", shortId]);

    expect(shown.code).toBe(0);
    expect(shown.out).toContain(`Check progress with: pato status ${shortId}\n`);
    expect(shown.out).not.toContain(`pato status ${runId}`);
    expect(shown.out).toContain(`Plan Log:  ${planLog}\n`);
    expect(resolveRunIdInDir(runsDir, shortId)).toBe(runId);

    const status = await runCapture(["status", shortId, "--json"]);
    expect(status.code).toBe(0);
    expect((JSON.parse(status.out) as { run_id: string }).run_id).toBe(runId);
  });

  test("pato approve on a partial_failure run points at pato resume with the short ID", async () => {
    const runId = "20261228-120022-approve-partial";
    const repoRoot = createTempDir("pato-run-id-partial-repo-");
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
    expect(result.err).toContain(`use \`pato resume ${shortId}\``);
    expect(result.err).not.toContain(`pato resume ${runId}`);
    expect(spawned).toHaveLength(0);
    expect(readStateFile(statePath).status).toBe("partial_failure");

    expect(resolveRunIdInDir(runsDir, hintRef(result.err, "resume"))).toBe(runId);
  });

  test("pato pr push failure prints a rerun hint with the short ID and preserved flags that resolves back", async () => {
    const runId = "20261228-120023-pr-push-fail";
    const repoRoot = await createGitRepo();
    const remoteDir = createTempDir("pato-run-id-pr-push-remote-");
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
    expect(result.out).toContain(
      `pato pr ${shortId} --draft --title 'Ship it now' --remote upstream`,
    );
    expect(result.out).not.toContain(`pato pr ${runId}`);
    expect(readStateFile(statePath).pr_url).toBeUndefined();

    expect(resolveRunIdInDir(runsDir, hintRef(result.out, "pr"))).toBe(runId);
  });

  test("persistMergeMetadata recovery error re-run hint uses the caller-supplied short ID", async () => {
    const runId = "20261228-120024-merge-recovery";
    const statePath = writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-merge-recovery-repo-"),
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
    ).toThrow(`Re-run "pato merge ${shortId}" to record the merge metadata`);
    expect(existsSync(join(runDir, "merge-pending.json"))).toBe(true);

    // The supplied short ID printed in the re-run hint resolves back to the canonical run.
    expect(resolveRunIdInDir(runsDir, shortId)).toBe(runId);
  });
});

/** Returns the error thrown by `fn`, or fails the test when nothing is thrown. */
function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err: unknown) {
    return err;
  }
  throw new Error("expected function to throw");
}

describe("centralized <run-id> resolution helpers", () => {
  test("resolveRunIdInDir rejects the empty string with NOT_FOUND even when a stray state.json sits in the runs root", () => {
    const runId = "20261228-120020-empty-input";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-empty-repo-"),
      status: "awaiting_approval",
    });
    writeFileSync(
      join(runsDir, "state.json"),
      readFileSync(join(runsDir, runId, "state.json"), "utf-8"),
      "utf-8",
    );

    const err = thrownBy(() => resolveRunIdInDir(runsDir, ""));
    expect(err).toBeInstanceOf(RunIdError);
    expect((err as RunIdError).code).toBe("NOT_FOUND");
  });

  test("pato status with an empty run ID does not read a stray state.json in the runs root", async () => {
    const runId = "20261228-120021-empty-cli";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-empty-cli-repo-"),
      status: "awaiting_approval",
    });
    writeFileSync(
      join(runsDir, "state.json"),
      readFileSync(join(runsDir, runId, "state.json"), "utf-8"),
      "utf-8",
    );

    const result = await runCapture(["status", ""]);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain('Run "" not found');
  });

  test("resolveRunByInput resolves a 7-char short hash to the canonical run paths", () => {
    const runId = "20261228-120022-resolve-short";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-resolve-repo-"),
      status: "awaiting_approval",
    });

    const resolved = resolveRunByInput(shortIdOf(runId), { runsDir });
    const runDir = join(runsDir, runId);
    expect(resolved).toEqual({
      runsRoot: runsDir,
      runId,
      paths: {
        runDir,
        tasksPath: join(runDir, "tasks.json"),
        planPath: join(runDir, "plan.md"),
        specPath: join(runDir, "spec.md"),
        statePath: join(runDir, "state.json"),
      },
    });
  });

  test("loadRunByInput returns the state of the run a 7-char short hash resolves to", () => {
    const runId = "20261228-120023-load-short";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-load-repo-"),
      status: "planning_failed",
    });

    const loaded = loadRunByInput(shortIdOf(runId), { runsDir });
    expect(loaded.runId).toBe(runId);
    expect(loaded.state.run_id).toBe(runId);
    expect(loaded.state.status).toBe("planning_failed");
  });

  test("resolveRunByInput falls back to the most recent run only when fallbackToLatest is set", () => {
    const older = "20261228-120024-older-run";
    const newer = "20261228-120025-newer-run";
    writeRunFixture({
      runId: older,
      repoRoot: createTempDir("pato-run-id-latest-repo-"),
      status: "completed",
      startedAt: "2026-12-28T10:00:00.000Z",
    });
    writeRunFixture({
      runId: newer,
      repoRoot: createTempDir("pato-run-id-latest-repo-"),
      status: "awaiting_approval",
      startedAt: "2026-12-28T11:00:00.000Z",
    });

    expect(resolveRunByInput(undefined, { runsDir, fallbackToLatest: true }).runId).toBe(newer);

    const err = thrownBy(() => resolveRunByInput(undefined, { runsDir }));
    expect(err).toBeInstanceOf(RunIdError);
    expect((err as RunIdError).code).toBe("NOT_FOUND");
  });

  test("resolveRunByInput reports the runs root when falling back to the latest run finds none", () => {
    const emptyRoot = join(createTempDir("pato-run-id-no-runs-"), "runs");
    expect(() =>
      resolveRunByInput(undefined, { runsDir: emptyRoot, fallbackToLatest: true }),
    ).toThrow(`No pato runs found in ${emptyRoot}`);
  });
});

describe("pato <run-id> commands resolve 7-char short hashes for every run status", () => {
  const cases: Array<{ label: string; status: RunStatus; mergedAt?: string }> = [
    { label: "awaiting-approval", status: "awaiting_approval" },
    { label: "planning", status: "planning" },
    { label: "planning-failed", status: "planning_failed" },
    { label: "completed", status: "completed" },
    { label: "merged", status: "completed", mergedAt: "2026-12-28T13:00:00.000Z" },
  ];

  for (const [index, testCase] of cases.entries()) {
    test(`show and status accept a 7-char short hash for a ${testCase.label} run`, async () => {
      const runId = `20261228-12003${index}-short-${testCase.label}`;
      writeRunFixture({
        runId,
        repoRoot: createTempDir("pato-run-id-status-matrix-repo-"),
        status: testCase.status,
        ...(testCase.mergedAt !== undefined ? { mergedAt: testCase.mergedAt } : {}),
      });
      const shortId = shortIdOf(runId);

      const shown = await runCapture(["show", shortId]);
      if (testCase.status === "planning_failed") {
        // `show` reports a failed plan on stderr and exits 1 by design.
        expect(shown.code).toBe(1);
        expect(shown.err).toContain(`Planning failed for run "${runId}" (${shortId})`);
      } else {
        expect(shown.code).toBe(0);
        expect(shown.out).toContain(runId);
      }

      const status = await runCapture(["status", shortId, "--json"]);
      expect(status.code).toBe(0);
      const payload = JSON.parse(status.out);
      expect(payload.run_id).toBe(runId);
      expect(payload.status).toBe(testCase.status);
      expect(payload.short_id).toBe(shortId);

      const logsDir = join(runsDir, runId, "logs");
      mkdirSync(logsDir, { recursive: true });
      writeFileSync(join(logsDir, "daemon.log"), "matrix daemon line\n", "utf-8");
      const logs = await runCapture(["logs", shortId, "--path"]);
      expect(logs.code).toBe(0);
      expect(logs.err).toBe("");
      expect(logs.out).toBe(`${join(logsDir, "daemon.log")}\n`);
    });
  }
});

describe("resolveRunByInput and loadRunByInput direct resolution", () => {
  test("resolve the exact full run_id, a 7-char lowercase short hash, a 4-char uppercase short hash, and a 7-char uppercase short hash to the same run", () => {
    const runId = "20261228-130100-direct-forms";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-direct-repo-"),
      status: "awaiting_approval",
    });
    const statePath = join(runsDir, runId, "state.json");

    const inputs = [
      runId,
      shortIdOf(runId),
      shortIdOf(runId, 4).toUpperCase(),
      shortIdOf(runId).toUpperCase(),
    ];
    for (const input of inputs) {
      const resolved = resolveRunByInput(input, { runsDir });
      expect(resolved.runId).toBe(runId);
      expect(resolved.runsRoot).toBe(runsDir);
      expect(resolved.paths.statePath).toBe(statePath);

      const loaded = loadRunByInput(input, { runsDir });
      expect(loaded.runId).toBe(runId);
      expect(loaded.state.run_id).toBe(runId);
      expect(loaded.state.status).toBe("awaiting_approval");
    }
  });

  test("fallbackToLatest resolves an omitted run ID to the most recently started run", () => {
    const older = "20261228-130101-fallback-older";
    const newer = "20261228-130102-fallback-newer";
    writeRunFixture({
      runId: older,
      repoRoot: createTempDir("pato-run-id-fallback-repo-"),
      status: "completed",
      startedAt: "2026-12-28T09:00:00.000Z",
    });
    writeRunFixture({
      runId: newer,
      repoRoot: createTempDir("pato-run-id-fallback-repo-"),
      status: "awaiting_approval",
      startedAt: "2026-12-28T10:00:00.000Z",
    });

    expect(resolveRunByInput(undefined, { runsDir, fallbackToLatest: true }).runId).toBe(newer);
    expect(loadRunByInput(undefined, { runsDir, fallbackToLatest: true }).state.run_id).toBe(newer);

    // An explicit run ID always wins over the fallback.
    expect(resolveRunByInput(older, { runsDir, fallbackToLatest: true }).runId).toBe(older);
  });

  test("fallbackToLatest throws 'No pato runs found' when the runs directory holds no runs", () => {
    const emptyRoot = createTempDir("pato-run-id-empty-root-");
    expect(() =>
      resolveRunByInput(undefined, { runsDir: emptyRoot, fallbackToLatest: true }),
    ).toThrow(`No pato runs found in ${emptyRoot}`);
    expect(() => loadRunByInput(undefined, { runsDir: emptyRoot, fallbackToLatest: true })).toThrow(
      `No pato runs found in ${emptyRoot}`,
    );
  });

  test("the empty string is rejected with NOT_FOUND even when a stray state.json sits directly in the runs root", () => {
    const runId = "20261228-130103-stray-root-state";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-stray-repo-"),
      status: "awaiting_approval",
    });
    writeFileSync(
      join(runsDir, "state.json"),
      readFileSync(join(runsDir, runId, "state.json"), "utf-8"),
      "utf-8",
    );

    for (const call of [
      () => resolveRunByInput("", { runsDir }),
      () => loadRunByInput("", { runsDir }),
      () => resolveRunByInput("", { runsDir, fallbackToLatest: true }),
      () => loadRunByInput("", { runsDir, fallbackToLatest: true }),
    ]) {
      const err = thrownBy(call);
      expect(err).toBeInstanceOf(RunIdError);
      expect((err as RunIdError).code).toBe("NOT_FOUND");
      expect((err as RunIdError).message).toBe('Run "" not found');
    }
  });

  test("a hex prefix shorter than 4 characters throws RunIdError PREFIX_TOO_SHORT", () => {
    const runId = "20261228-130104-direct-too-short";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-direct-short-repo-"),
      status: "awaiting_approval",
    });

    for (const load of [resolveRunByInput, loadRunByInput]) {
      const err = thrownBy(() => load(shortIdOf(runId, 3), { runsDir }));
      expect(err).toBeInstanceOf(RunIdError);
      expect((err as RunIdError).code).toBe("PREFIX_TOO_SHORT");
      expect((err as RunIdError).message).toContain("too short");
    }
  });

  test("an input matching no run throws RunIdError NOT_FOUND", () => {
    const runId = "20261228-130105-direct-missing";
    writeRunFixture({
      runId,
      repoRoot: createTempDir("pato-run-id-direct-missing-repo-"),
      status: "awaiting_approval",
    });
    const missingPrefix = computeRunHash(runId).startsWith("0000") ? "1111" : "0000";

    for (const input of ["no-such-run", "zzzz", missingPrefix]) {
      for (const load of [resolveRunByInput, loadRunByInput]) {
        const err = thrownBy(() => load(input, { runsDir }));
        expect(err).toBeInstanceOf(RunIdError);
        expect((err as RunIdError).code).toBe("NOT_FOUND");
        expect((err as RunIdError).message).toBe(`Run "${input}" not found`);
      }
    }
  });

  test("a colliding 4-char prefix throws RunIdError AMBIGUOUS listing every matching run", () => {
    const [runA, runB] = findFourCharCollision();
    const repoRoot = createTempDir("pato-run-id-direct-ambiguous-repo-");
    writeRunFixture({ runId: runA, repoRoot, status: "awaiting_approval" });
    writeRunFixture({ runId: runB, repoRoot, status: "awaiting_approval" });
    const prefix = computeRunHash(runA).slice(0, 4);

    for (const load of [resolveRunByInput, loadRunByInput]) {
      const err = thrownBy(() => load(prefix, { runsDir }));
      expect(err).toBeInstanceOf(RunIdError);
      expect((err as RunIdError).code).toBe("AMBIGUOUS");
      expect((err as RunIdError).matches?.slice().sort()).toEqual([runA, runB].sort());
      expect((err as RunIdError).message).toContain(`Run ID prefix "${prefix}" is ambiguous`);
    }
  });
});

/** Run IDs shared by the sibling-run tests; each test starts with an empty runs directory. */
const SIBLING_RUN_IDS = ["20261228-130201-sibling-alpha", "20261228-130202-sibling-beta"] as const;

/** Writes two sibling runs (one awaiting approval, one running) next to a target run. */
function writeSiblingRuns(repoRoot: string): void {
  writeRunFixture({ runId: SIBLING_RUN_IDS[0], repoRoot, status: "awaiting_approval" });
  writeRunFixture({
    runId: SIBLING_RUN_IDS[1],
    repoRoot,
    status: "running",
    taskStatus: "running",
  });
}

/** Raw state.json and tasks.json text for every run in `runIds`, keyed by `<run>/<file>`. */
function snapshotRunFiles(runIds: readonly string[]): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const runId of runIds) {
    for (const file of ["state.json", "tasks.json"]) {
      snapshot[`${runId}/${file}`] = readFileSync(join(runsDir, runId, file), "utf-8");
    }
  }
  return snapshot;
}

/**
 * Asserts the target run's 7-char short hash is unique among the sibling runs, so resolving it
 * can only ever match the target. Returns the short ID.
 */
function sevenCharShortIdAmongSiblings(runId: string): string {
  const shortId = shortIdOf(runId);
  expect(shortId).toHaveLength(7);
  for (const sibling of SIBLING_RUN_IDS) {
    expect(shortIdOf(sibling)).not.toBe(shortId);
  }
  return shortId;
}

/** Rewrites fields of a fixture run's state.json, keeping every other field. */
function patchRunState(statePath: string, patch: Partial<StateFile>): void {
  writeStateAtomic(statePath, { ...readStateFile(statePath), ...patch });
}

describe("7-char short hash input with sibling runs present", () => {
  test("pato show <short-id> prints the header and plan.md for an awaiting_approval run and leaves siblings untouched", async () => {
    const runId = "20261228-130210-multi-show-ready";
    const repoRoot = createTempDir("pato-run-id-multi-show-repo-");
    writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const shown = await runCapture(["show", shortId]);

    expect(shown.code).toBe(0);
    expect(shown.err).toBe("");
    expect(shown.out).toContain(`Run:       ${runId} (${shortId})\n`);
    expect(shown.out).toContain("Status:    awaiting_approval\n");
    expect(shown.out.endsWith(`\n\n# Plan for ${runId}\n`)).toBe(true);
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato show <short-id> prints the in-progress message and status hint for a planning run", async () => {
    const runId = "20261228-130211-multi-show-planning";
    const repoRoot = createTempDir("pato-run-id-multi-planning-repo-");
    const statePath = writeRunFixture({ runId, repoRoot, status: "planning" });
    const planLog = join(runsDir, runId, "logs", "plan.log");
    patchRunState(statePath, { plan_log: planLog });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const shown = await runCapture(["show", shortId]);

    expect(shown.code).toBe(0);
    expect(shown.err).toBe("");
    expect(shown.out).toContain(
      `Planning is still in progress for run "${runId}" (${shortId}) (status: planning).\n`,
    );
    expect(shown.out).toContain(`Check progress with: pato status ${shortId}\n`);
    expect(shown.out).toContain(`Plan Log:  ${planLog}\n`);
    expect(shown.out).not.toContain(`pato status ${runId}`);
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato show <short-id> reports the planning error on stderr and exits 1 for a planning_failed run", async () => {
    const runId = "20261228-130212-multi-show-failed";
    const repoRoot = createTempDir("pato-run-id-multi-failed-repo-");
    const statePath = writeRunFixture({ runId, repoRoot, status: "planning_failed" });
    patchRunState(statePath, { planning_error: "planner exited with code 2" });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const shown = await runCapture(["show", shortId]);

    expect(shown.code).toBe(1);
    expect(shown.out).toBe("");
    expect(shown.err).toContain(
      `Planning failed for run "${runId}" (${shortId}) (status: planning_failed).\n`,
    );
    expect(shown.err).toContain("Planning Error: planner exited with code 2\n");
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato show <short-id> prints a Merged header and plan.md for a merged run, and a Status line for a completed run", async () => {
    const mergedId = "20261228-130213-multi-show-merged";
    const completedId = "20261228-130214-multi-show-completed";
    const repoRoot = createTempDir("pato-run-id-multi-merged-repo-");
    writeRunFixture({
      runId: mergedId,
      repoRoot,
      status: "completed",
      mergedAt: "2026-12-28T13:00:00.000Z",
    });
    writeRunFixture({ runId: completedId, repoRoot, status: "completed" });
    writeSiblingRuns(repoRoot);
    const mergedShort = sevenCharShortIdAmongSiblings(mergedId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const merged = await runCapture(["show", mergedShort]);
    expect(merged.code).toBe(0);
    expect(merged.err).toBe("");
    expect(merged.out).toContain(`Run:       ${mergedId} (${mergedShort})\n`);
    expect(merged.out).toContain("Status:    merged\n");
    expect(merged.out).toContain(
      `Merged:    ${formatLocalTimestamp("2026-12-28T13:00:00.000Z")}\n`,
    );
    expect(merged.out.endsWith(`\n\n# Plan for ${mergedId}\n`)).toBe(true);

    const completedShort = sevenCharShortIdAmongSiblings(completedId);
    const completed = await runCapture(["show", completedShort]);
    expect(completed.code).toBe(0);
    expect(completed.out).toContain("Status:    completed\n");
    expect(completed.out).not.toContain("Merged:");
    expect(completed.out.endsWith(`\n\n# Plan for ${completedId}\n`)).toBe(true);

    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato status <short-id> renders the table and JSON for the target run and leaves siblings untouched", async () => {
    const runId = "20261228-130215-multi-status";
    const repoRoot = createTempDir("pato-run-id-multi-status-repo-");
    writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const table = await runCapture(["status", shortId]);
    expect(table.code).toBe(0);
    expect(table.err).toBe("");
    expect(table.out).toContain(`Run:       ${runId} (${shortId})\n`);
    expect(table.out).not.toContain(SIBLING_RUN_IDS[0]);
    expect(table.out).not.toContain(SIBLING_RUN_IDS[1]);

    const json = await runCapture(["status", shortId, "--json"]);
    expect(json.code).toBe(0);
    const payload = JSON.parse(json.out) as { run_id: string; short_id: string; status: string };
    expect(payload.run_id).toBe(runId);
    expect(payload.short_id).toBe(shortId);
    expect(payload.status).toBe("awaiting_approval");

    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato approve <short-id> starts only the target run and leaves siblings untouched", async () => {
    const runId = "20261228-130216-multi-approve";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["approve", shortId], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424261;
      },
    });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`Approved run "${runId}"`);
    expect(spawned.map((opts) => opts.runId)).toEqual([runId]);
    expect(readStateFile(statePath).status).toBe("running");
    expect(readStateFile(statePath).pid).toBe(424261);
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato retry <short-id> <task-id> re-queues only the target run's blocked task and leaves siblings untouched", async () => {
    const runId = "20261228-130217-multi-retry";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "partial_failure",
      taskStatus: "blocked",
    });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["retry", shortId, "t1"], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424262;
      },
    });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(spawned.map((opts) => opts.runId)).toEqual([runId]);
    expect(readStateFile(statePath).tasks.t1?.status).not.toBe("blocked");
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato merge <short-id> merges only the target run's feature branch and leaves siblings untouched", async () => {
    const runId = "20261228-130218-multi-merge";
    const featureBranch = `feat/${runId}`;
    const repoRoot = await createGitRepo();
    expect((await runGit(["checkout", "-b", featureBranch], repoRoot)).exitCode).toBe(0);
    writeFileSync(join(repoRoot, "feature.txt"), "feature\n", "utf-8");
    await runGit(["add", "-A"], repoRoot);
    expect((await runGit(["commit", "-m", "feature work"], repoRoot)).exitCode).toBe(0);
    expect((await runGit(["checkout", "main"], repoRoot)).exitCode).toBe(0);
    const statePath = writeRunFixture({ runId, repoRoot, status: "completed" });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const result = await runCapture(["merge", shortId], { cwd: repoRoot });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`Merged run "${runId}"`);
    const state = readStateFile(statePath);
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commit).toBe(await getHeadSha(repoRoot));
    expect(
      (await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${featureBranch}`], repoRoot))
        .exitCode,
    ).not.toBe(0);
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato abort <short-id> aborts only the target run and leaves a running sibling untouched", async () => {
    const runId = "20261228-130219-multi-abort";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "running",
      pid: null,
      taskStatus: "running",
    });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const result = await runCapture(["abort", shortId], { cwd: repoRoot });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`Aborted run "${runId}"`);
    const state = readStateFile(statePath);
    expect(state.status).toBe("aborted");
    expect(state.pid).toBeNull();
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato pr <short-id> pushes, opens the PR, prints its URL, and persists pr_url on the target run only", async () => {
    const runId = "20261228-130220-multi-pr-create";
    const repoRoot = await createGitRepo();
    const remoteDir = createTempDir("pato-run-id-multi-pr-remote-");
    await runGit(["init", "--bare", "-b", "main", remoteDir], repoRoot);
    await runGit(["remote", "add", "origin", remoteDir], repoRoot);
    await runGit(["branch", `feat/${runId}`], repoRoot);
    const statePath = writeRunFixture({ runId, repoRoot, status: "completed" });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);
    const prUrl = "https://github.com/pato-test/short-id-target/pull/7";

    const pushes: string[][] = [];
    const ghCalls: string[][] = [];
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    const runner: PrCommandRunner = {
      async runGit(args, cwd) {
        if (args[0] === "push") {
          pushes.push(args);
          return ok("");
        }
        if (args[0] === "remote" && args[1] === "get-url" && args[2] === "--push") {
          return ok("https://github.com/pato-test/short-id-target.git\n");
        }
        return defaultPrCommandRunner.runGit(args, cwd);
      },
      async runGh(args) {
        ghCalls.push(args);
        if (args[0] === "auth") {
          return ok("Logged in to github.com\n");
        }
        if (args[0] === "pr" && args[1] === "create") {
          return ok(`${prUrl}\n`);
        }
        return { exitCode: 1, stdout: "", stderr: "no pull request found" };
      },
    };

    const result = await runCapture(["pr", shortId, "--title", "Ship short ids"], {
      cwd: repoRoot,
      prCommandRunner: runner,
    });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`Pull requests for run "${runId}":`);
    expect(result.out).toContain(`${prUrl} (created)`);
    expect(pushes).toEqual([["push", "-u", "origin", `feat/${runId}`]]);
    const create = ghCalls.find((args) => args[0] === "pr" && args[1] === "create");
    expect(create?.[create.indexOf("--title") + 1]).toBe("Ship short ids");

    const state = readStateFile(statePath);
    expect(state.pr_url).toBe(prUrl);
    expect(state.pr_urls).toEqual({ default: prUrl });
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato replan <short-id> revises only the target run's plan and leaves siblings untouched", async () => {
    const runId = "20261228-130221-multi-replan";
    const repoRoot = createTempDir("pato-run-id-multi-replan-repo-");
    const statePath = writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const result = await runCapture(["replan", shortId, "Keep one task"], {
      cwd: repoRoot,
      adapters: createPlannerAdapters(),
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Updated Run ID: ${runId}`);
    expect(readStateFile(statePath).status).toBe("awaiting_approval");
    const tasks = JSON.parse(
      readFileSync(join(runsDir, runId, "tasks.json"), "utf-8"),
    ) as TasksFile;
    expect(tasks.tasks[0]?.title).toBe("Replanned task");
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato logs <short-id> prints only the target run's logs and leaves siblings untouched", async () => {
    const runId = "20261228-130212-multi-logs-target";
    const repoRoot = createTempDir("pato-run-id-multi-logs-repo-");
    writeRunFixture({ runId, repoRoot, status: "running", taskStatus: "running" });
    writeSiblingRuns(repoRoot);
    for (const dir of [runId, ...SIBLING_RUN_IDS]) {
      mkdirSync(join(runsDir, dir, "logs"), { recursive: true });
      writeFileSync(join(runsDir, dir, "logs", "daemon.log"), `daemon of ${dir}\n`, "utf-8");
    }
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const logs = await runCapture(["logs", shortId, "--raw"]);

    expect(logs.code).toBe(0);
    expect(logs.err).toBe("");
    expect(logs.out).toBe(`daemon of ${runId}\n`);
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato resume <short-id> restarts only the target run's daemon and leaves siblings untouched", async () => {
    const runId = "20261228-130222-multi-resume";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "running",
      pid: 999999,
      taskStatus: "running",
    });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const spawned: SpawnDaemonOptions[] = [];
    const result = await runCapture(["resume", shortId], {
      cwd: repoRoot,
      spawnDaemon: (opts) => {
        spawned.push(opts);
        return 424263;
      },
    });

    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`Resumed run "${runId}"`);
    expect(spawned.map((opts) => opts.runId)).toEqual([runId]);
    expect(readStateFile(statePath).pid).toBe(424263);
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato _plan <short-id> runs the planner for only the target run and leaves siblings untouched", async () => {
    const runId = "20261228-130223-multi-worker-plan";
    const repoRoot = await createGitRepo();
    const runDir = join(runsDir, runId);
    const statePath = writeRunFixture({ runId, repoRoot, status: "planning" });
    writeFileSync(join(runDir, "spec.md"), "# Spec\n\nShort ids everywhere.\n", "utf-8");
    patchRunState(statePath, {
      repos: {
        default: { path: repoRoot, base_branch: "main", feature_branch: `feat/${runId}` },
      },
    });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    const result = await runCapture(["_plan", shortId], {
      cwd: repoRoot,
      adapters: createPlannerAdapters(),
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain(`Planner worker finished for run "${runId}"`);
    expect(readStateFile(statePath).status).toBe("awaiting_approval");
    const tasks = JSON.parse(readFileSync(join(runDir, "tasks.json"), "utf-8")) as TasksFile;
    expect(tasks.tasks[0]?.title).toBe("Replanned task");
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato _daemon <short-id> reports a failure for a corrupt tasks.json, marks only the target partial_failure, and leaves siblings untouched", async () => {
    const runId = "20261228-130224-multi-worker-daemon";
    const repoRoot = createTempDir("pato-run-id-multi-daemon-repo-");
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "running",
      pid: null,
      taskStatus: "running",
    });
    // A corrupt tasks.json makes the daemon fail before any task runs, so the target is marked
    // partial_failure deterministically without spawning agents.
    writeFileSync(join(runsDir, runId, "tasks.json"), "{ invalid json", "utf-8");
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    let stderr = "";
    const code = await runCli(["_daemon", shortId], {
      cwd: repoRoot,
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
    });

    expect(code).toBe(1);
    expect(stderr).toContain("Daemon failed:");
    const state = readStateFile(statePath);
    expect(state.run_id).toBe(runId);
    expect(state.status).toBe("partial_failure");
    expect(state.pid).toBeNull();
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });

  test("pato _daemon <short-id> runs a valid target run to completion, exits 0, and leaves siblings untouched", async () => {
    const runId = "20261228-130225-multi-worker-daemon-ok";
    const repoRoot = await createGitRepo();
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      status: "running",
      pid: null,
      taskStatus: "running",
    });
    // An empty task list lets the daemon finish without invoking any agent, so the only
    // state transition is the target's running -> completed.
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [],
    };
    writeFileSync(
      join(runsDir, runId, "tasks.json"),
      `${JSON.stringify(tasksFile, null, 2)}\n`,
      "utf-8",
    );
    patchRunState(statePath, { tasks: {} });
    writeSiblingRuns(repoRoot);
    const shortId = sevenCharShortIdAmongSiblings(runId);
    const before = snapshotRunFiles(SIBLING_RUN_IDS);

    let out = "";
    let err = "";
    const code = await runCli(["_daemon", shortId], {
      cwd: repoRoot,
      adapters: createPlannerAdapters(),
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    });

    expect(code).toBe(0);
    expect(err).not.toContain("Daemon failed:");
    expect(out).toContain(`Daemon started for run "${runId}"`);
    expect(out).toContain(`Daemon finished for run "${runId}" with status: completed`);
    const state = readStateFile(statePath);
    expect(state.run_id).toBe(runId);
    expect(state.status).toBe("completed");
    expect(state.stage).toBe("done");
    expect(state.error).toBeNull();
    expect(snapshotRunFiles(SIBLING_RUN_IDS)).toEqual(before);
  });
});

/** Every subcommand that accepts a `<run-id>`, with a builder for its argv given the run reference. */
const RUN_REF_COMMANDS: ReadonlyArray<{ name: string; argv: (ref: string) => string[] }> = [
  { name: "show", argv: (ref) => ["show", ref] },
  { name: "status", argv: (ref) => ["status", ref] },
  { name: "approve", argv: (ref) => ["approve", ref] },
  { name: "retry", argv: (ref) => ["retry", ref, "t1"] },
  { name: "merge", argv: (ref) => ["merge", ref] },
  { name: "abort", argv: (ref) => ["abort", ref] },
  { name: "pr", argv: (ref) => ["pr", ref] },
  { name: "replan", argv: (ref) => ["replan", ref, "Keep one task"] },
  { name: "resume", argv: (ref) => ["resume", ref] },
  { name: "logs", argv: (ref) => ["logs", ref] },
];

/**
 * Runs a command with every side-effecting dependency recorded rather than performed, so a test
 * can assert that a rejected reference triggered no daemon, planner, or `gh`/`git push` call.
 */
async function runRecordingSideEffects(
  argv: string[],
  cwd: string,
): Promise<{ code: number; out: string; err: string; effects: string[] }> {
  const effects: string[] = [];
  const result = await runCapture(argv, {
    cwd,
    spawnDaemon: () => {
      effects.push("spawnDaemon");
      return 1;
    },
    spawnPlanner: () => {
      effects.push("spawnPlanner");
      return 1;
    },
    prCommandRunner: {
      async runGit(args) {
        effects.push(`git ${args.join(" ")}`);
        return { exitCode: 1, stdout: "", stderr: "" };
      },
      async runGh(args) {
        effects.push(`gh ${args.join(" ")}`);
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    },
    adapters: createPlannerAdapters(),
  });
  return { ...result, effects };
}

describe("cross-subcommand <run-id> error consistency", () => {
  test("a 3-char hex prefix fails with PREFIX_TOO_SHORT on every subcommand, without touching any run", async () => {
    const runId = "20261228-130230-consistency-short";
    const repoRoot = createTempDir("pato-run-id-consistency-short-repo-");
    writeRunFixture({ runId, repoRoot, status: "awaiting_approval" });
    writeSiblingRuns(repoRoot);
    const allRuns = [runId, ...SIBLING_RUN_IDS];
    const before = snapshotRunFiles(allRuns);
    const threeChar = shortIdOf(runId, 3);
    const outside = createTempDir("pato-run-id-consistency-cwd-");

    for (const command of RUN_REF_COMMANDS) {
      const result = await runRecordingSideEffects(command.argv(threeChar), outside);
      expect({ command: command.name, code: result.code }).toEqual({
        command: command.name,
        code: 1,
      });
      expect({ command: command.name, out: result.out }).toEqual({
        command: command.name,
        out: "",
      });
      expect(result.err).toContain("Short hash prefix");
      expect(result.err).toContain("too short");
      expect(result.err).toContain("at least 4 hex characters");
      expect({ command: command.name, effects: result.effects }).toEqual({
        command: command.name,
        effects: [],
      });
    }

    expect(snapshotRunFiles(allRuns)).toEqual(before);
  });

  test("an ambiguous 4-char prefix fails with AMBIGUOUS on every subcommand, lists both runs, and touches neither", async () => {
    const [runA, runB] = findFourCharCollision();
    const repoRoot = createTempDir("pato-run-id-consistency-ambiguous-repo-");
    writeRunFixture({ runId: runA, repoRoot, status: "awaiting_approval" });
    writeRunFixture({ runId: runB, repoRoot, status: "running", taskStatus: "running" });
    const prefix = computeRunHash(runA).slice(0, 4);
    const before = snapshotRunFiles([runA, runB]);
    const outside = createTempDir("pato-run-id-consistency-ambiguous-cwd-");

    for (const command of RUN_REF_COMMANDS) {
      const result = await runRecordingSideEffects(command.argv(prefix), outside);
      expect({ command: command.name, code: result.code }).toEqual({
        command: command.name,
        code: 1,
      });
      expect({ command: command.name, out: result.out }).toEqual({
        command: command.name,
        out: "",
      });
      expect(result.err).toContain(`Run ID prefix "${prefix}" is ambiguous`);
      expect(result.err).toContain(runA);
      expect(result.err).toContain(runB);
      expect({ command: command.name, effects: result.effects }).toEqual({
        command: command.name,
        effects: [],
      });
    }

    expect(snapshotRunFiles([runA, runB])).toEqual(before);
  });
});
