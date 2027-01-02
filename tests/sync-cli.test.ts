import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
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
import { dirname, join } from "node:path";
import { getUsageText, parseCliArgs, runCli } from "../src/cli.ts";
import {
  AdapterRegistry,
  type AgentRunOptions,
  type AgentRunResult,
} from "../src/engine/adapters/index.ts";
import { runGit } from "../src/engine/git.ts";
import { computeRunHash } from "../src/engine/run-id.ts";
import type { RunStatus, TaskStatus } from "../src/schemas.ts";

// End-to-end coverage of `pato sync` through `runCli`, using isolated temp repos, runs
// directories, and global config, with a stubbed conflict-resolver agent.

const tempDirs: string[] = [];
const children: ChildProcess[] = [];
const originalGatesConfig = process.env.PATO_GATES_CONFIG;
let runsRoot = "";
let worktreeRoot = "";
let globalConfigPath = "";
let agentCalls: AgentRunOptions[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  delete process.env.PATO_GATES_CONFIG;
  runsRoot = makeTempDir("pato-sync-cli-runs-");
  worktreeRoot = makeTempDir("pato-sync-cli-worktrees-");
  globalConfigPath = join(makeTempDir("pato-sync-cli-config-"), "config.yaml");
  writeFileSync(globalConfigPath, `engine:\n  worktree_root: ${JSON.stringify(worktreeRoot)}\n`);
  agentCalls = [];
});

afterEach(() => {
  if (originalGatesConfig === undefined) {
    delete process.env.PATO_GATES_CONFIG;
  } else {
    process.env.PATO_GATES_CONFIG = originalGatesConfig;
  }
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function writeRepoFile(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content, "utf-8");
}

async function commitAll(repo: string, message: string): Promise<void> {
  await git(repo, "add", "-A");
  await git(repo, "commit", "-m", message);
}

interface RepoSetup {
  /** Shell command run by `.pato/gates.yaml` for any changed file. */
  gate?: string;
  conflict?: boolean;
  /** Leave the base branch without new commits. */
  upToDate?: boolean;
}

/** Creates a repo with a `feature` branch behind `main`, checked out on `main`. */
async function initRepo(setup: RepoSetup = {}): Promise<string> {
  const repo = makeTempDir("pato-sync-cli-repo-");
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
  await git(repo, "config", "commit.gpgsign", "false");
  writeRepoFile(repo, "shared.txt", "start\n");
  writeRepoFile(
    repo,
    ".pato/gates.yaml",
    `gates:\n  "**/*":\n    - ${JSON.stringify(setup.gate ?? "true")}\n`,
  );
  await commitAll(repo, "initial");

  await git(repo, "checkout", "-b", "feature");
  writeRepoFile(repo, "feature.txt", "feature\n");
  if (setup.conflict) {
    writeRepoFile(repo, "shared.txt", "feature change\n");
  }
  await commitAll(repo, "feature change");
  await git(repo, "checkout", "main");

  if (!setup.upToDate) {
    writeRepoFile(repo, "main.txt", "main\n");
    if (setup.conflict) {
      writeRepoFile(repo, "shared.txt", "main change\n");
    }
    await commitAll(repo, "main change");
  }
  return repo;
}

/** Gives `repo` an `origin` whose `main` is one commit ahead; returns that commit. */
async function advanceOrigin(repo: string): Promise<string> {
  const bare = makeTempDir("pato-sync-cli-origin-");
  await git(bare, "init", "--bare", "-b", "main");
  await git(repo, "remote", "add", "origin", bare);
  await git(repo, "push", "origin", "main");
  const publisher = makeTempDir("pato-sync-cli-publisher-");
  await git(publisher, "clone", bare, ".");
  await git(publisher, "config", "user.name", "Pato Publisher");
  await git(publisher, "config", "user.email", "publisher@example.com");
  await git(publisher, "config", "commit.gpgsign", "false");
  writeRepoFile(publisher, "remote.txt", "from origin\n");
  await commitAll(publisher, "remote change");
  await git(publisher, "push", "origin", "main");
  return git(publisher, "rev-parse", "HEAD");
}

interface RunSetup {
  status?: RunStatus | "building" | "reviewing";
  pid?: number;
  taskStatus?: TaskStatus;
  runId?: string;
  /** Aliases that get a task; every repo by default. */
  taskedAliases?: string[];
}

/** Writes a run targeting `repos` (alias → path) with one task per tasked repo. */
function writeRun(repos: Record<string, string>, setup: RunSetup = {}) {
  const runId = setup.runId ?? "20260601-000000-sync-cli";
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const aliases = Object.keys(repos);
  const single = aliases.length === 1 && aliases[0] === "default";
  const repoMetadata = single
    ? { repo_root: repos.default }
    : {
        repos: Object.fromEntries(
          Object.entries(repos).map(([alias, path]) => [
            alias,
            { path, base_branch: "main", feature_branch: "feature" },
          ]),
        ),
      };
  const tasks = (setup.taskedAliases ?? aliases).map((alias, index) => ({
    id: `t${index + 1}`,
    title: `Change ${alias}`,
    repo: alias,
    depends_on: [],
    files: [],
    instructions: "Change it.",
    acceptance_criteria: [],
  }));
  writeFileSync(join(runDir, "spec.md"), "# Sync me\n");
  writeFileSync(
    join(runDir, "tasks.json"),
    JSON.stringify({
      run_id: runId,
      base_branch: "main",
      feature_branch: "feature",
      ...repoMetadata,
      tasks,
    }),
  );
  writeFileSync(
    join(runDir, "state.json"),
    JSON.stringify({
      run_id: runId,
      status: setup.status ?? "completed",
      stage: "done",
      pid: setup.pid ?? null,
      started_at: "2026-06-01T00:00:00.000Z",
      updated_at: "2026-06-01T00:00:00.000Z",
      ...repoMetadata,
      tasks: Object.fromEntries(
        tasks.map((task) => [
          task.id,
          {
            repo: task.repo,
            status: setup.taskStatus ?? "merged",
            attempts: 1,
            investigated: false,
            worktree: null,
            commit_sha: null,
            last_error: null,
          },
        ]),
      ),
    }),
  );
  return { runId, runDir, shortId: computeRunHash(runId).slice(0, 7) };
}

type Resolver = (options: AgentRunOptions) => Promise<void>;

const resolveShared: Resolver = async ({ cwd }) => {
  writeRepoFile(cwd, "shared.txt", "resolved\n");
  await git(cwd, "add", "shared.txt");
};

async function pato(args: string[], resolver: Resolver = resolveShared) {
  let out = "";
  let err = "";
  const adapters = new AdapterRegistry([
    {
      name: "pi",
      async run(options: AgentRunOptions): Promise<AgentRunResult> {
        agentCalls.push(options);
        writeFileSync(options.logPath!, `${JSON.stringify({ type: "agent_start" })}\n`);
        await resolver(options);
        return { exitCode: 0, timedOut: false, rawOutput: "done" };
      },
    },
  ]);
  const code = await runCli(args, {
    cwd: runsRoot,
    runsDir: runsRoot,
    globalConfigPath,
    adapters,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

function sha(repo: string, ref = "feature"): Promise<string> {
  return git(repo, "rev-parse", `refs/heads/${ref}`);
}

async function containsMain(repo: string): Promise<boolean> {
  const res = await runGit(["merge-base", "--is-ancestor", "main", "feature"], repo);
  return res.exitCode === 0;
}

/** Every git ref plus the registered worktrees. */
async function snapshot(repo: string) {
  return {
    refs: await git(repo, "for-each-ref"),
    worktrees: await git(repo, "worktree", "list", "--porcelain"),
    head: await git(repo, "symbolic-ref", "HEAD"),
    status: await git(repo, "status", "--porcelain"),
  };
}

describe("parseCliArgs for sync", () => {
  test("treats -n as a boolean for sync in either position", () => {
    for (const argv of [
      ["sync", "abcd", "-n"],
      ["sync", "-n", "abcd"],
    ]) {
      const parsed = parseCliArgs(argv);
      expect(parsed.positionals).toEqual(["sync", "abcd"]);
      expect(parsed.flags.get("-n")).toBe(true);
    }
  });

  test("parses sync flags and keeps the value form of logs -n", () => {
    const parsed = parseCliArgs([
      "sync",
      "abcd",
      "--strategy",
      "merge",
      "--repo",
      "api",
      "--no-resolve",
      "--no-gates",
    ]);
    expect(parsed.flags.get("--strategy")).toBe("merge");
    expect(parsed.multiFlags.get("--repo")).toEqual(["api"]);
    expect(parsed.flags.get("--no-resolve")).toBe(true);
    expect(parsed.flags.get("--no-gates")).toBe(true);
    expect(parseCliArgs(["logs", "-n", "5"]).flags.get("-n")).toBe("5");
  });
});

describe("pato sync", () => {
  test("rebases by default when given a full run ID", async () => {
    const repo = await initRepo();
    const { runId, runDir } = writeRun({ default: repo });
    const previous = await sha(repo);
    const before = await snapshot(repo);

    const res = await pato(["sync", runId]);

    expect(res.code).toBe(0);
    expect(res.out).toContain(`Sync for run ${runId} (rebase)`);
    expect(res.out).toContain("default: synced");
    expect(res.out).toContain("gates: passed (1/1 commands)");
    expect(res.out).toContain(join(runDir, "logs", "sync.log"));
    expect(res.err).toBe("");
    expect(await sha(repo)).not.toBe(previous);
    expect(await containsMain(repo)).toBe(true);
    expect((await git(repo, "rev-list", "--parents", "-1", "feature")).split(" ")).toHaveLength(2);
    const after = await snapshot(repo);
    expect({ ...after, refs: "" }).toEqual({ ...before, refs: "" });
  });

  test("fast-forwards the base branch from origin before syncing", async () => {
    const repo = await initRepo();
    const remoteSha = await advanceOrigin(repo);
    const { runId } = writeRun({ default: repo });

    const res = await pato(["sync", runId]);

    expect(res.code).toBe(0);
    expect(res.out).toContain("default: synced");
    expect(await sha(repo, "main")).toBe(remoteSha);
    expect(await containsMain(repo)).toBe(true);
  });

  test("--dry-run leaves refs unchanged when origin is ahead", async () => {
    const repo = await initRepo();
    await advanceOrigin(repo);
    const { runId } = writeRun({ default: repo });
    const before = await snapshot(repo);

    const res = await pato(["sync", runId, "--dry-run"]);

    expect(res.code).toBe(0);
    expect(await snapshot(repo)).toEqual(before);
  });

  test("merges every repo of a multi-repo run when given a short ID", async () => {
    const api = await initRepo();
    const web = await initRepo();
    const { shortId } = writeRun({ api, web });

    const res = await pato(["sync", shortId, "--strategy", "merge"]);

    expect(res.code).toBe(0);
    for (const repo of [api, web]) {
      expect(await containsMain(repo)).toBe(true);
      expect((await git(repo, "rev-list", "--parents", "-1", "feature")).split(" ")).toHaveLength(
        3,
      );
    }
  });

  test("rejects invalid arguments", async () => {
    const repo = await initRepo();
    const { runId } = writeRun({ default: repo });
    const previous = await sha(repo);

    const cases: Array<[string[], string]> = [
      [["sync"], "Usage: pato sync <run-id>"],
      [["sync", runId, "--strategy", "squash"], '--strategy must be "rebase" or "merge"'],
      [["sync", runId, "--strategy="], '--strategy must be "rebase" or "merge"'],
      [["sync", runId, "--repo", "a", "--repo", "b"], "--repo may only be specified once"],
      [["sync", runId, "-n=1"], "-n does not take a value"],
    ];
    for (const [args, message] of cases) {
      const res = await pato(args);
      expect(res.code).toBe(1);
      expect(res.err).toContain(message);
    }
    expect(await sha(repo)).toBe(previous);
  });

  test("--repo syncs only the selected repo and lists aliases when unknown", async () => {
    const api = await initRepo();
    const web = await initRepo();
    const { runId } = writeRun({ api, web });
    const webBefore = await sha(web);

    const unknown = await pato(["sync", runId, "--repo", "docs"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain('Unknown repository alias "docs"');
    expect(unknown.err).toContain("Available aliases: api, web");

    const res = await pato(["sync", runId, "--repo", "api", "--json"]);
    expect(res.code).toBe(0);
    const json = JSON.parse(res.out);
    expect(json.repos.map((r: { alias: string }) => r.alias)).toEqual(["api"]);
    expect(await containsMain(api)).toBe(true);
    expect(await sha(web)).toBe(webBefore);
  });

  test("syncs untasked repos only when they have the feature branch", async () => {
    const api = await initRepo();
    const web = await initRepo();
    const docs = await initRepo();
    await git(docs, "branch", "-D", "feature");
    const { runId } = writeRun({ api, web, docs }, { taskedAliases: ["api"] });
    const docsBefore = await snapshot(docs);

    const res = await pato(["sync", runId, "--json"]);

    expect(res.code).toBe(0);
    const json = JSON.parse(res.out);
    expect(json.ok).toBe(true);
    expect(json.repos.map((r: { alias: string }) => r.alias)).toEqual(["api", "web"]);
    expect(await containsMain(api)).toBe(true);
    expect(await containsMain(web)).toBe(true);
    expect(await snapshot(docs)).toEqual(docsBefore);
  });

  test("reports a clear error when tasks.json is missing", async () => {
    const repo = await initRepo();
    const { runId, runDir } = writeRun({ default: repo });
    rmSync(join(runDir, "tasks.json"));

    const res = await pato(["sync", runId]);

    expect(res.code).toBe(1);
    expect(res.err).toContain(`Cannot sync run "${runId}": failed to read`);
  });
});

describe("pato sync guardrails", () => {
  async function expectRefused(setup: RunSetup, reason: string): Promise<void> {
    const repo = await initRepo();
    const { runId, runDir } = writeRun({ default: repo }, setup);
    const before = await snapshot(repo);

    for (const extra of [[], ["--dry-run"]]) {
      const res = await pato(["sync", runId, ...extra]);
      expect(res.code).toBe(1);
      expect(res.out).toBe("");
      expect(res.err).toContain(`Cannot sync run "${runId}": ${reason}`);
      expect(res.err).toContain("cannot be synced");
    }
    expect(await snapshot(repo)).toEqual(before);
    expect(existsSync(join(runDir, "logs"))).toBe(false);
  }

  for (const status of ["planning", "running", "building", "reviewing"] as const) {
    test(`refuses a run with status ${status}`, async () => {
      await expectRefused({ status }, `status is "${status}"`);
    });
  }

  for (const taskStatus of ["running", "verifying", "investigating", "reviewing"] as const) {
    test(`refuses a run with a ${taskStatus} task`, async () => {
      await expectRefused({ taskStatus }, `task "t1" is "${taskStatus}"`);
    });
  }

  test("refuses a run with a live PID", async () => {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    children.push(child);
    await expectRefused({ pid: child.pid }, `process ${child.pid} is still alive`);
  });
});

describe("pato sync conflicts and gates", () => {
  for (const flag of ["--dry-run", "-n"]) {
    test(`${flag} reports repo statuses without changing refs`, async () => {
      const current = await initRepo({ upToDate: true });
      const clean = await initRepo({ gate: "false" });
      const conflicted = await initRepo({ conflict: true });
      const { runId, runDir } = writeRun({ current, clean, conflicted });
      const repos = [current, clean, conflicted];
      const before = await Promise.all(repos.map(snapshot));

      const res = await pato(["sync", runId, flag, "--json"]);

      expect(res.code).toBe(1);
      const json = JSON.parse(res.out);
      expect(json).toMatchObject({ dry_run: true, ok: false, sync_log: null });
      expect(json.repos.map((r: { status: string }) => r.status)).toEqual([
        "up_to_date",
        "synced",
        "conflict",
      ]);
      expect(json.repos[2].conflicted_files).toEqual(["shared.txt"]);
      expect(await Promise.all(repos.map(snapshot))).toEqual(before);
      expect(agentCalls).toHaveLength(0);
      expect(existsSync(join(runDir, "logs"))).toBe(false);
      expect(readdirSync(worktreeRoot)).toEqual([]);
    });
  }

  test("--no-resolve reports conflicted files without invoking the agent", async () => {
    const repo = await initRepo({ conflict: true });
    const { runId } = writeRun({ default: repo });
    const before = await snapshot(repo);

    const res = await pato(["sync", runId, "--no-resolve"]);

    expect(res.code).toBe(1);
    expect(res.out).toContain("default: conflict");
    expect(res.out).toContain("conflicted files: shared.txt");
    expect(agentCalls).toHaveLength(0);
    expect(await snapshot(repo)).toEqual(before);
    expect(readdirSync(worktreeRoot)).toEqual([]);
  });

  test("--no-gates skips the configured gates", async () => {
    const repo = await initRepo({ gate: "false" });
    const { runId } = writeRun({ default: repo });
    const previous = await sha(repo);

    const failed = await pato(["sync", runId, "--json"]);
    expect(failed.code).toBe(1);
    expect(JSON.parse(failed.out).repos[0]).toMatchObject({
      status: "failed",
      previous_sha: previous,
      new_sha: null,
      gates: {
        ran: true,
        passed: false,
        commands: [{ command: "false", exit_code: 1, passed: false, timed_out: false }],
      },
    });
    expect(JSON.parse(failed.out).repos[0].error).toContain("Post-sync gates failed");
    expect(await sha(repo)).toBe(previous);

    const skipped = await pato(["sync", runId, "--no-gates", "--json"]);
    expect(skipped.code).toBe(0);
    expect(JSON.parse(skipped.out).repos[0].gates).toEqual({
      ran: false,
      skipped: true,
      passed: true,
      commands: [],
    });
    expect(await containsMain(repo)).toBe(true);
  });

  for (const strategy of ["rebase", "merge"]) {
    test(`resolves ${strategy} conflicts and exposes the logs to pato logs`, async () => {
      const repo = await initRepo({ conflict: true });
      const { runId, runDir } = writeRun({ default: repo });
      const previous = await sha(repo);

      const res = await pato(["sync", runId, "--strategy", strategy, "--json"]);

      expect(res.code).toBe(0);
      const json = JSON.parse(res.out);
      expect(json).toMatchObject({
        run_id: runId,
        strategy,
        dry_run: false,
        ok: true,
        sync_log: join(runDir, "logs", "sync.log"),
      });
      expect(json.repos[0]).toMatchObject({
        alias: "default",
        path: repo,
        base_branch: "main",
        feature_branch: "feature",
        status: "resolved",
        previous_sha: previous,
        new_sha: await sha(repo),
        conflicted_files: ["shared.txt"],
        resolved_files: ["shared.txt"],
        gates: { ran: true, passed: true },
      });
      expect(await git(repo, "show", "feature:shared.txt")).toBe("resolved");
      expect(agentCalls).toHaveLength(1);
      const [agentLog] = json.repos[0].log_paths;

      const list = await pato(["logs", runId, "--list"]);
      expect(list.code).toBe(0);
      expect(list.out).toContain(agentLog);
      expect(list.out).toContain(json.sync_log);

      const shown = await pato(["logs", runId]);
      expect(shown.code).toBe(0);
      expect(shown.out).toContain("status=resolved");

      const tail = await pato(["logs", runId, "-n", "1"]);
      expect(tail.code).toBe(0);
      expect(tail.out).not.toContain("status=resolved");
      expect(readFileSync(json.sync_log, "utf-8")).toContain("status=resolved");
    });
  }
});

describe("pato sync help", () => {
  test("is listed at the top level without its options", async () => {
    const res = await pato(["--help"]);
    expect(res.out).toBe(getUsageText());
    expect(res.out).toMatch(/^ {2}sync\s+Update feature branches/m);
    expect(res.out).not.toContain("--strategy");
  });

  test("documents the command and its options", async () => {
    const res = await pato(["sync", "--help"]);
    expect(res.code).toBe(0);
    for (const text of [
      "usage: pato sync <run-id> [options]",
      "--strategy <rebase|merge>",
      "(default: rebase)",
      "--repo <alias>",
      "--no-resolve",
      "--no-gates",
      "-n, --dry-run",
      "--json",
    ]) {
      expect(res.out).toContain(text);
    }
  });
});
