import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, type SpawnDaemonOptions } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import { AdapterRegistry, type AgentAdapter } from "../src/engine/adapters/index.ts";
import { branchExists, getHeadSha, runGit } from "../src/engine/git.ts";
import {
  createInitialState,
  readStateFile,
  runOrchestrator,
  writeStateAtomic,
} from "../src/engine/runner.ts";
import type { ReposMap, RunStatus, Task, TaskStatus, TasksFile } from "../src/schemas.ts";

setDefaultTimeout(30_000);

const ENV_KEYS = ["PATO_RUNS_DIR", "PATO_GLOBAL_CONFIG", "PATO_GATES_CONFIG"] as const;
const originalEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);
const tempDirs: string[] = [];

let runsDir = "";
let worktreeRoot = "";
let globalConfigPath = "";
let gatesConfigPath = "";

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  runsDir = makeTempDir("pato-rws-runs-");
  worktreeRoot = makeTempDir("pato-rws-wt-");
  const configDir = makeTempDir("pato-rws-cfg-");
  globalConfigPath = join(configDir, "config.yaml");
  gatesConfigPath = join(configDir, "gates.yaml");
  writeFileSync(
    globalConfigPath,
    JSON.stringify({
      engine: { worktree_root: worktreeRoot, max_concurrent_agents: 4, max_concurrent_gates: 4 },
      defaults: { harness: "mock", context_files: [] },
      roles: { builder: { max_retries: 0 }, investigator: { max_steered_attempts: 0 } },
    }),
    "utf-8",
  );
  writeFileSync(gatesConfigPath, "gates: {}\n", "utf-8");
  process.env.PATO_RUNS_DIR = runsDir;
  process.env.PATO_GLOBAL_CONFIG = globalConfigPath;
  process.env.PATO_GATES_CONFIG = gatesConfigPath;
});

afterEach(() => {
  for (const [key, value] of originalEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

async function configureUser(repo: string): Promise<void> {
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
}

async function commitFile(repo: string, file: string): Promise<string> {
  writeFileSync(join(repo, file), `${file}\n`, "utf-8");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-m", `add ${file}`);
  return getHeadSha(repo);
}

function refSha(repo: string, branch: string): Promise<string> {
  return git(repo, "rev-parse", `refs/heads/${branch}`);
}

async function createRepo(): Promise<string> {
  const repo = makeTempDir("pato-rws-repo-");
  await git(repo, "init", "-b", "main");
  await configureUser(repo);
  await commitFile(repo, "README.md");
  return repo;
}

/** A repo with a bare `origin`, plus `publish` to advance a branch on the remote only. */
async function createRepoWithRemote() {
  const repoRoot = await createRepo();
  const base = makeTempDir("pato-rws-remote-");
  const bare = join(base, "origin.git");
  const publisher = join(base, "publisher");
  await git(base, "init", "--bare", "-b", "main", bare);
  await git(repoRoot, "remote", "add", "origin", bare);
  await git(repoRoot, "push", "origin", "main");
  await git(base, "clone", bare, publisher);
  await configureUser(publisher);

  const publish = async (branch: string, file: string): Promise<string> => {
    await git(publisher, "fetch", "origin");
    await git(publisher, "checkout", "-B", branch, `origin/${branch}`);
    const sha = await commitFile(publisher, file);
    await git(publisher, "push", "origin", branch);
    return sha;
  };

  return { repoRoot, bare, publish };
}

function makeTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Task ${id}`,
    depends_on: [],
    files: [`${id}.txt`],
    instructions: `Implement ${id}`,
    acceptance_criteria: [`${id} is implemented`],
    ...overrides,
  };
}

function repoTarget(path: string, runId: string) {
  return { path, base_branch: "main", feature_branch: `feat/${runId}` };
}

function writeRun(options: {
  runId: string;
  repos: ReposMap;
  tasks: Task[];
  status?: RunStatus;
  taskStatus?: TaskStatus;
}) {
  const { runId, repos, tasks, status = "awaiting_approval", taskStatus = "pending" } = options;
  const runDir = join(runsDir, runId);
  mkdirSync(runDir, { recursive: true });
  const tasksFile: TasksFile = {
    run_id: runId,
    base_branch: "main",
    feature_branch: `feat/${runId}`,
    repos,
    tasks,
  };
  writeFileSync(join(runDir, "spec.md"), "Remote sync\n", "utf-8");
  writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile)}\n`, "utf-8");
  const state = createInitialState(tasksFile, status);
  for (const taskState of Object.values(state.tasks)) {
    taskState.status = taskStatus;
  }
  const statePath = join(runDir, "state.json");
  writeStateAtomic(statePath, state);
  return { runDir, statePath, featureBranch: `feat/${runId}` };
}

/** Records the commit each builder's worktree started from. */
function createMockAdapters(onBuild?: (taskId: string) => Promise<void>) {
  const builderHeads: Record<string, string> = {};
  const adapter: AgentAdapter = {
    name: "mock",
    async run(opts) {
      const [taskId, role] = opts.logPath.split("/").pop()!.split(".") as [string, string];
      if (role === "builder") {
        builderHeads[taskId] = await getHeadSha(opts.cwd);
        await onBuild?.(taskId);
        writeFileSync(join(opts.cwd, `${taskId}.txt`), `${taskId}\n`, "utf-8");
        return { rawOutput: "done", exitCode: 0, timedOut: false };
      }
      return {
        rawOutput: JSON.stringify({ approved: true, issues: [] }),
        exitCode: 0,
        timedOut: false,
      };
    },
  };
  return { adapters: new AdapterRegistry([adapter]), builderHeads };
}

async function orchestrate(runDir: string, repoRoot: string, adapters: AdapterRegistry) {
  const logs: string[] = [];
  const config = loadConfig({ repoRoot, globalConfigPath, gatesConfigPath, warn: () => {} });
  const { state } = await runOrchestrator({
    repoRoot,
    runDir,
    config,
    adapters,
    log: (message) => logs.push(message),
  });
  return { state, logs };
}

async function cli(args: string[], adapters = createMockAdapters().adapters) {
  let out = "";
  let err = "";
  const spawned: SpawnDaemonOptions[] = [];
  const code = await runCli(args, {
    adapters,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    spawnDaemon: (options) => {
      spawned.push(options);
      return 4242;
    },
  });
  return { code, out, err, spawned };
}

describe("runOrchestrator remote sync", () => {
  test("fast-forwards the base branch before creating task worktrees and logs it", async () => {
    const runId = "20261229-100000-behind";
    const { repoRoot, publish } = await createRepoWithRemote();
    const remoteSha = await publish("main", "remote.txt");
    const { runDir, featureBranch } = writeRun({
      runId,
      repos: { default: repoTarget(repoRoot, runId) },
      tasks: [makeTask("t1")],
    });
    const { adapters, builderHeads } = createMockAdapters();

    const { state, logs } = await orchestrate(runDir, repoRoot, adapters);

    expect(state.status).toBe("completed");
    expect(await refSha(repoRoot, "main")).toBe(remoteSha);
    expect(builderHeads.t1).toBe(remoteSha);
    expect(await git(repoRoot, "merge-base", remoteSha, featureBranch)).toBe(remoteSha);
    expect(logs).toContain('Fast-forwarded "main" from origin/main');
  });

  test("does not re-sync the feature branch when creating task worktrees", async () => {
    const runId = "20261229-100100-once";
    const { repoRoot, publish } = await createRepoWithRemote();
    await git(repoRoot, "branch", `feat/${runId}`);
    await git(repoRoot, "push", "origin", `feat/${runId}`);
    const { runDir } = writeRun({
      runId,
      repos: { default: repoTarget(repoRoot, runId) },
      tasks: [makeTask("t1"), makeTask("t2", { depends_on: ["t1"] })],
    });
    // The remote moves mid-run: a per-worktree sync would report divergence and block t2.
    const { adapters } = createMockAdapters(async (taskId) => {
      if (taskId === "t1") {
        await publish(`feat/${runId}`, "midrun.txt");
      }
    });

    const { state } = await orchestrate(runDir, repoRoot, adapters);

    expect(state.tasks.t2?.last_error).toBeNull();
    expect(state.status).toBe("completed");
  });

  test("syncs each touched repo with a remote and leaves untouched repos alone", async () => {
    const runId = "20261229-100200-multi";
    const api = await createRepoWithRemote();
    const webRepo = await createRepo();
    const docs = await createRepoWithRemote();
    const apiRemoteSha = await api.publish("main", "api-remote.txt");
    await docs.publish("main", "docs-remote.txt");
    const webSha = await getHeadSha(webRepo);
    const docsSha = await getHeadSha(docs.repoRoot);
    const { runDir, featureBranch } = writeRun({
      runId,
      repos: {
        api: repoTarget(api.repoRoot, runId),
        web: repoTarget(webRepo, runId),
        docs: repoTarget(docs.repoRoot, runId),
      },
      tasks: [makeTask("a1", { repo: "api" }), makeTask("w1", { repo: "web" })],
    });
    const { adapters, builderHeads } = createMockAdapters();

    const { state } = await orchestrate(runDir, api.repoRoot, adapters);

    expect(state.status).toBe("completed");
    expect(builderHeads).toEqual({ a1: apiRemoteSha, w1: webSha });
    expect(await refSha(api.repoRoot, "main")).toBe(apiRemoteSha);
    expect(await refSha(webRepo, "main")).toBe(webSha);
    expect(await refSha(docs.repoRoot, "main")).toBe(docsSha);
    expect(await branchExists(docs.repoRoot, featureBranch)).toBe(false);
  });

  test.each(["diverged", "unreachable"])(
    "marks the run partial_failure and creates no worktree when the remote is %s",
    async (mode) => {
      const runId = `20261229-100300-${mode}`;
      const { repoRoot, bare, publish } = await createRepoWithRemote();
      if (mode === "diverged") {
        await publish("main", "remote.txt");
        await commitFile(repoRoot, "local.txt");
      } else {
        rmSync(bare, { recursive: true, force: true });
      }
      const { runDir, statePath, featureBranch } = writeRun({
        runId,
        repos: { default: repoTarget(repoRoot, runId) },
        tasks: [makeTask("t1")],
      });
      const { adapters, builderHeads } = createMockAdapters();

      await expect(orchestrate(runDir, repoRoot, adapters)).rejects.toThrow();

      const state = readStateFile(statePath);
      expect(state.status).toBe("partial_failure");
      expect(state.error).toStartWith("Git setup failed: ");
      expect(state.error).toContain(
        mode === "diverged" ? "has diverged" : "Failed to query remote",
      );
      expect(builderHeads).toEqual({});
      expect(await branchExists(repoRoot, featureBranch)).toBe(false);
      expect(existsSync(join(worktreeRoot, `${runId}-t1`))).toBe(false);
    },
  );
});

describe("CLI remote sync", () => {
  test("detached approve fast-forwards before spawning and the daemon builds on it", async () => {
    const runId = "20261229-110000-approve";
    const { repoRoot, publish } = await createRepoWithRemote();
    const remoteSha = await publish("main", "remote.txt");
    const { statePath, featureBranch } = writeRun({
      runId,
      repos: { default: repoTarget(repoRoot, runId) },
      tasks: [makeTask("t1")],
    });

    const approve = await cli(["approve", runId]);

    expect(approve.code).toBe(0);
    expect(approve.out).toContain('Fast-forwarded "main" from origin/main\n');
    expect(approve.spawned).toHaveLength(1);
    expect(await refSha(repoRoot, "main")).toBe(remoteSha);
    expect(await refSha(repoRoot, featureBranch)).toBe(remoteSha);

    const { adapters, builderHeads } = createMockAdapters();
    expect((await cli(["_daemon", runId], adapters)).code).toBe(0);
    expect(builderHeads.t1).toBe(remoteSha);
    expect(readStateFile(statePath).status).toBe("completed");
  });

  test("the daemon logs the fast-forward it performs", async () => {
    const runId = "20261229-110100-daemon";
    const { repoRoot, publish } = await createRepoWithRemote();
    await publish("main", "remote.txt");
    writeRun({
      runId,
      repos: { default: repoTarget(repoRoot, runId) },
      tasks: [makeTask("t1")],
      status: "running",
    });

    const daemon = await cli(["_daemon", runId]);

    expect(daemon.code).toBe(0);
    expect(daemon.out).toContain('Fast-forwarded "main" from origin/main');
  });

  test("foreground approve builds on the remote commit", async () => {
    const runId = "20261229-110200-foreground";
    const { repoRoot, publish } = await createRepoWithRemote();
    const remoteSha = await publish("main", "remote.txt");
    writeRun({
      runId,
      repos: { default: repoTarget(repoRoot, runId) },
      tasks: [makeTask("t1")],
    });
    const { adapters, builderHeads } = createMockAdapters();

    const approve = await cli(["approve", runId, "--foreground"], adapters);

    expect(approve.code).toBe(0);
    expect(approve.out).toContain('Fast-forwarded "main" from origin/main\n');
    expect(approve.out).toContain("finished with status: completed");
    expect(builderHeads.t1).toBe(remoteSha);
  });

  test.each([[[]], [["--foreground"]]])(
    "approve %j fails fast and stays awaiting_approval when the base has diverged",
    async (flags: string[]) => {
      const runId = "20261229-110300-diverged";
      const { repoRoot, publish } = await createRepoWithRemote();
      await publish("main", "remote.txt");
      const localSha = await commitFile(repoRoot, "local.txt");
      const { statePath, featureBranch } = writeRun({
        runId,
        repos: { default: repoTarget(repoRoot, runId) },
        tasks: [makeTask("t1")],
      });

      const approve = await cli(["approve", runId, ...flags]);

      expect(approve.code).toBe(1);
      expect(approve.err).toContain('has diverged from "origin/main"');
      expect(approve.spawned).toEqual([]);
      expect(readStateFile(statePath).status).toBe("awaiting_approval");
      expect(await refSha(repoRoot, "main")).toBe(localSha);
      expect(await branchExists(repoRoot, featureBranch)).toBe(false);
    },
  );

  test.each([
    { command: "resume", extraArgs: [], taskStatus: "pending" as const },
    { command: "retry", extraArgs: ["t1"], taskStatus: "blocked" as const },
  ])(
    "$command fast-forwards the remote-tracked feature branch before execution",
    async ({ command, extraArgs, taskStatus }) => {
      const runId = `20261229-110400-${command}`;
      const { repoRoot, publish } = await createRepoWithRemote();
      await git(repoRoot, "branch", `feat/${runId}`);
      await git(repoRoot, "push", "origin", `feat/${runId}`);
      const remoteSha = await publish(`feat/${runId}`, "feature-remote.txt");
      const { featureBranch } = writeRun({
        runId,
        repos: { default: repoTarget(repoRoot, runId) },
        tasks: [makeTask("t1")],
        status: "partial_failure",
        taskStatus,
      });

      const result = await cli([command, runId, ...extraArgs]);

      expect(result.code).toBe(0);
      expect(result.out).toContain(
        `Fast-forwarded "${featureBranch}" from origin/${featureBranch}\n`,
      );
      expect(result.spawned).toHaveLength(1);
      expect(await refSha(repoRoot, featureBranch)).toBe(remoteSha);

      const { adapters, builderHeads } = createMockAdapters();
      expect((await cli(["_daemon", runId], adapters)).code).toBe(0);
      expect(builderHeads.t1).toBe(remoteSha);
    },
  );
});
