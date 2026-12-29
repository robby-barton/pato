import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/engine/git.ts";
import { appendOrphansToPlan } from "../src/engine/prune-orphans.ts";
import {
  buildPrunePlan,
  measureDirectoryBytes,
  type PruneOptions,
  type PrunePlan,
} from "../src/engine/prune-plan.ts";
import { StateFileSchema, type RunStatus } from "../src/schemas.ts";

const tempDirs: string[] = [];
let runsRoot = "";

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  runsRoot = makeTempDir("pato-prune-orphans-runs-");
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

async function initRepo(): Promise<{ repo: string; worktrees: string }> {
  const base = makeTempDir("pato-prune-orphans-git-");
  const repo = join(base, "repo");
  const worktrees = join(base, "worktrees");
  mkdirSync(repo);
  mkdirSync(worktrees);
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
  writeFileSync(join(repo, "README.md"), "# Test\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-m", "initial");
  return { repo, worktrees };
}

async function addWorktree(repo: string, path: string, branch: string): Promise<string> {
  await git(repo, "worktree", "add", "-b", branch, path);
  return path;
}

async function createUnmergedBranch(repo: string, branch: string): Promise<void> {
  await git(repo, "checkout", "-b", branch);
  await git(repo, "commit", "--allow-empty", "-m", `work on ${branch}`);
  await git(repo, "checkout", "main");
}

function writeRun(runId: string, status: RunStatus, repoRoot?: string): string {
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const state = {
    run_id: runId,
    status,
    pid: null,
    started_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...(repoRoot !== undefined ? { repo_root: repoRoot } : {}),
    tasks: {},
  };
  StateFileSchema.parse(state);
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state));
  return runDir;
}

function writeDir(name: string, files: Record<string, string> = {}): string {
  const dir = join(runsRoot, name);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(dir, file), content);
  }
  return dir;
}

const isPidAlive = (pid: number | null) => pid === 111;

async function discover(
  overrides: Partial<PruneOptions> = {},
  cwd?: string,
): Promise<PrunePlan> {
  const plan = await buildPrunePlan({ runsRoot, isPidAlive, ...overrides });
  return appendOrphansToPlan(plan, { cwd, isPidAlive });
}

const dirNames = (plan: PrunePlan) => plan.orphanDirs.map((d) => d.dirName).sort();
const worktreePaths = (plan: PrunePlan) => plan.orphanWorktrees.map((w) => w.path).sort();
const branchNames = (plan: PrunePlan) => plan.orphanBranches.map((b) => b.branch).sort();
const skippedNames = (plan: PrunePlan) => plan.skippedBranches.map((b) => b.branch).sort();

describe("appendOrphansToPlan state directories", () => {
  test("detects directories with a missing or invalid state.json", async () => {
    const empty = writeDir("empty", { "plan.md": "x".repeat(100) });
    const corrupt = writeDir("corrupt", { "state.json": "{nope" });
    const schema = writeDir("schema", { "state.json": JSON.stringify({ pid: 222 }) });
    const deadMarker = writeDir("dead-marker", { ".plan-pid-handoff": "222\n" });
    writeRun("survivor", "running");
    writeRun("planned", "aborted");
    writeFileSync(join(runsRoot, "file"), "x");
    const external = makeTempDir("pato-prune-orphans-external-");
    writeFileSync(join(external, "keep"), "x");
    symlinkSync(external, join(runsRoot, "link"));

    const base = await buildPrunePlan({ runsRoot, isPidAlive });
    const result = await appendOrphansToPlan(base, { isPidAlive });

    expect(dirNames(result)).toEqual(["corrupt", "dead-marker", "empty", "schema"]);
    const byName = Object.fromEntries(result.orphanDirs.map((d) => [d.dirName, d]));
    expect(byName.empty).toEqual({
      dirName: "empty",
      path: empty,
      reason: "missing state.json",
      bytes: 100,
    });
    expect(byName.corrupt?.reason).toBe("invalid state.json");
    expect(byName.schema?.reason).toBe("invalid state.json");
    expect(result.estimatedBytes).toBe(
      base.estimatedBytes +
        [empty, corrupt, schema, deadMarker].reduce((n, d) => n + measureDirectoryBytes(d), 0),
    );
    // The input plan is not modified.
    expect(base.orphanDirs).toEqual([]);
  });

  test("protects directories with a live handoff marker or raw PID, and their git resources", async () => {
    const { repo, worktrees } = await initRepo();
    writeDir("handoff", { ".plan-pid-handoff": "111\n" });
    writeDir("rawpid", { "state.json": JSON.stringify({ pid: 111 }) });
    await addWorktree(repo, join(worktrees, "handoff-t1"), "pato/handoff/t1");
    await git(repo, "branch", "pato/rawpid/t1");
    await git(repo, "update-ref", "refs/pato/rawpid/t1", "HEAD");

    const result = await discover({ force: true }, repo);

    expect(result.orphanDirs).toEqual([]);
    expect(result.orphanWorktrees).toEqual([]);
    expect(result.orphanBranches).toEqual([]);
    expect(result.orphanRefs).toEqual([]);
    expect(result.warnings).toHaveLength(2);
  });

  test("never opens symlinked entries", async () => {
    const { repo } = await initRepo();
    await git(repo, "branch", "pato/link/t1");
    const external = makeTempDir("pato-prune-orphans-external-");
    writeFileSync(join(external, ".plan-pid-handoff"), "111\n");
    writeFileSync(join(external, "state.json"), JSON.stringify({ pid: 111, run_id: "old" }));
    symlinkSync(external, join(runsRoot, "link"));
    await git(repo, "branch", "pato/old/t1");

    const result = await discover({}, repo);

    expect(result.orphanDirs).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(branchNames(result)).toEqual(["pato/link/t1", "pato/old/t1"]);
  });

  test("revalidates a directory whose state appears during discovery", async () => {
    const { repo } = await initRepo();
    await git(repo, "branch", "pato/racing/t1");
    const dir = writeDir("racing", { ".plan-pid-handoff": "222\n" });
    const base = await buildPrunePlan({ runsRoot, isPidAlive });

    // Simulates a foreground planner writing its state just after the first inspection.
    const result = await appendOrphansToPlan(base, {
      cwd: repo,
      isPidAlive: (pid) => {
        if (pid === 222) {
          writeFileSync(join(dir, "state.json"), JSON.stringify({ pid: 111 }));
        }
        return isPidAlive(pid);
      },
    });

    expect(result.orphanDirs).toEqual([]);
    expect(result.orphanBranches).toEqual([]);
    expect(result.estimatedBytes).toBe(0);
    expect(result.warnings).toHaveLength(1);
  });

  test("keeps a directory that contains a registered worktree", async () => {
    const { repo } = await initRepo();
    const holder = writeDir("holder");
    await addWorktree(repo, join(holder, "wt"), "user/work");

    const result = await discover({}, repo);

    expect(result.orphanDirs).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  test("tolerates a missing runs root", async () => {
    const result = await discover({ runsRoot: join(runsRoot, "absent") });
    expect(result.orphanDirs).toEqual([]);
    expect(result.estimatedBytes).toBe(0);
  });
});

describe("appendOrphansToPlan git resources", () => {
  test("discovers orphans from cwd when no runs exist and leaves user work alone", async () => {
    const { repo, worktrees } = await initRepo();
    const orphan = await addWorktree(repo, join(worktrees, "old-t1"), "pato/old/t1");
    const user = await addWorktree(repo, join(worktrees, "user"), "user/work");
    await git(repo, "worktree", "add", "--detach", join(worktrees, "detached"));
    await git(repo, "checkout", "-b", "pato/primary/t1");
    await git(repo, "update-ref", "refs/pato/old/t1", "HEAD");
    writeFileSync(join(orphan, "data"), "x".repeat(1000));

    // Discovery from a linked worktree still treats the first worktree as the primary.
    const result = await discover({}, user);

    expect(result.orphanWorktrees).toEqual([
      {
        repoRoot: repo,
        path: orphan,
        branch: "pato/old/t1",
        runId: "old",
        bytes: measureDirectoryBytes(orphan),
        isOrphan: true,
      },
    ]);
    expect(branchNames(result)).toEqual(["pato/old/t1"]);
    expect(result.orphanBranches[0]).toMatchObject({ force: false, isOrphan: true });
    expect(skippedNames(result)).toEqual(["pato/primary/t1"]);
    expect(result.orphanRefs).toEqual([
      { repoRoot: repo, ref: "refs/pato/old/t1", runId: "old", isOrphan: true },
    ]);
    expect(result.plannedWorktreePaths).toEqual(new Set([orphan]));
    expect(result.estimatedBytes).toBe(measureDirectoryBytes(orphan));
  });

  test("never includes resources of surviving or planned runs", async () => {
    const { repo, worktrees } = await initRepo();
    await addWorktree(repo, join(worktrees, "live-t1"), "pato/live/t1");
    await addWorktree(repo, join(worktrees, "done-t1"), "pato/done/t1");
    const orphan = await addWorktree(repo, join(worktrees, "gone-t1"), "pato/gone/t1");
    await createUnmergedBranch(repo, "pato/live/spare");
    await createUnmergedBranch(repo, "pato/bad/unmerged");
    await git(repo, "update-ref", "refs/pato/live/t1", "HEAD");
    await git(repo, "update-ref", "refs/pato/done/t1", "HEAD");
    writeRun("live", "running", repo);
    writeRun("done", "aborted", repo);
    writeRun("bad", "partial_failure", repo);

    // The repository is known from run metadata alone.
    const result = await discover({ includeFailed: true });

    expect(worktreePaths(result)).toEqual([orphan]);
    expect(branchNames(result)).toEqual(["pato/gone/t1"]);
    expect(result.orphanRefs).toEqual([]);
    // The run-level skip is not reported a second time.
    expect(skippedNames(result)).toEqual(["pato/bad/unmerged"]);
  });

  test("never includes a linked checkout recorded as a run's repository", async () => {
    const { repo, worktrees } = await initRepo();
    const owned = await addWorktree(repo, join(worktrees, "old-t1"), "pato/old/t1");
    const nested = await addWorktree(repo, join(worktrees, "gone-t1"), "pato/gone/t1");
    const unstored = await addWorktree(repo, join(worktrees, "gone-t2"), "pato/gone/t2");
    mkdirSync(join(nested, "packages"));
    writeRun("old", "aborted", repo);
    writeRun("live", "running", owned);
    writeRun("nested", "running", join(nested, "packages"));
    // A live run whose state does not parse is retained along with its repository.
    writeDir("unstored", {
      "state.json": JSON.stringify({ pid: 111, repos: { app: { path: unstored } } }),
    });

    const result = await discover({ force: true });

    expect(result.runs.map((run) => run.runId)).toEqual(["old"]);
    expect(result.runs[0]?.worktrees).toEqual([]);
    expect(result.orphanWorktrees).toEqual([]);
    expect(result.orphanBranches).toEqual([]);
    expect(result.plannedWorktreePaths).toEqual(new Set());
  });

  test("discovers git resources a planned run could not reach in its moved repository", async () => {
    const { repo, worktrees } = await initRepo();
    const worktree = await addWorktree(repo, join(worktrees, "done-t1"), "pato/done/t1");
    await git(repo, "update-ref", "refs/pato/done/t1", "HEAD");
    writeRun("done", "aborted", join(worktrees, "old-location"));

    const result = await discover({}, repo);

    expect(result.runs.map((run) => run.runId)).toEqual(["done"]);
    expect(result.orphanDirs).toEqual([]);
    expect(worktreePaths(result)).toEqual([worktree]);
    expect(branchNames(result)).toEqual(["pato/done/t1"]);
    expect(result.orphanRefs.map((r) => r.ref)).toEqual(["refs/pato/done/t1"]);
  });

  test("protects a linked checkout on a branch deeper than pato/<runId>/<taskId>", async () => {
    const { repo, worktrees } = await initRepo();
    await addWorktree(repo, join(worktrees, "deep"), "pato/old/task/experiment");

    const result = await discover({ force: true }, repo);

    expect(result.orphanWorktrees).toEqual([]);
    expect(result.orphanBranches).toEqual([]);
    expect(skippedNames(result)).toEqual(["pato/old/task/experiment"]);
  });

  test("counts no bytes for a locked worktree recreated without its .git file", async () => {
    const { repo, worktrees } = await initRepo();
    const stale = await addWorktree(repo, join(worktrees, "old-t1"), "pato/old/t1");
    await git(repo, "worktree", "lock", stale);
    rmSync(stale, { recursive: true, force: true });
    mkdirSync(stale);
    writeFileSync(join(stale, "data"), "x".repeat(1000));

    const result = await discover({}, repo);

    expect(worktreePaths(result)).toEqual([stale]);
    expect(result.orphanWorktrees[0]?.bytes).toBe(0);
    expect(result.estimatedBytes).toBe(0);
  });

  test("applies force and keepBranches to orphan branches", async () => {
    const { repo } = await initRepo();
    await createUnmergedBranch(repo, "pato/old/unmerged");
    await git(repo, "branch", "pato/old/merged");

    const safe = await discover({}, repo);
    expect(branchNames(safe)).toEqual(["pato/old/merged"]);
    expect(safe.skippedBranches).toEqual([
      {
        repoRoot: repo,
        branch: "pato/old/unmerged",
        runId: "old",
        reason: "unmerged orphan branch (pass --force to delete)",
      },
    ]);

    const forced = await discover({ force: true }, repo);
    expect(branchNames(forced)).toEqual(["pato/old/merged", "pato/old/unmerged"]);
    expect(forced.orphanBranches.every((b) => b.force)).toBe(true);
    expect(forced.plannedBranchKeys.size).toBe(2);

    const kept = await discover({ force: true, keepBranches: true }, repo);
    expect(kept.orphanBranches).toEqual([]);
    expect(kept.skippedBranches).toEqual([]);
  });

  test("keeps an orphan worktree that contains a user worktree, and its branch", async () => {
    const { repo, worktrees } = await initRepo();
    const parent = await addWorktree(repo, join(worktrees, "old-t1"), "pato/old/t1");
    await addWorktree(repo, join(parent, "nested"), "user/work");

    const result = await discover({ force: true }, repo);

    expect(result.orphanWorktrees).toEqual([]);
    expect(result.orphanBranches).toEqual([]);
    expect(skippedNames(result)).toEqual(["pato/old/t1"]);
    expect(result.warnings).toHaveLength(1);
  });

  test("performs no filesystem or git mutations", async () => {
    const { repo, worktrees } = await initRepo();
    await addWorktree(repo, join(worktrees, "old-t1"), "pato/old/t1");
    const stale = await addWorktree(repo, join(worktrees, "old-t2"), "pato/old/t2");
    rmSync(stale, { recursive: true, force: true });
    await git(repo, "update-ref", "refs/pato/old/t1", "HEAD");
    writeDir("empty", { "plan.md": "x" });

    const snapshot = async () => ({
      files: readdirSync(runsRoot, { recursive: true, encoding: "utf-8" }).sort(),
      refs: await git(repo, "for-each-ref"),
      worktrees: await git(repo, "worktree", "list", "--porcelain"),
      staleExists: existsSync(stale),
    });
    const before = await snapshot();

    const result = await discover({ force: true }, repo);

    expect(result.orphanDirs).toHaveLength(1);
    expect(result.orphanWorktrees).toHaveLength(2);
    expect(result.orphanWorktrees.find((w) => w.path === stale)?.bytes).toBe(0);
    expect(await snapshot()).toEqual(before);
  });
});
