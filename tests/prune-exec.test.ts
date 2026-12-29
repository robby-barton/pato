import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as gitModule from "../src/engine/git.ts";
import { branchExists, runGit } from "../src/engine/git.ts";
import {
  executePrunePlan,
  formatPruneJson,
  formatPruneSummary,
  isPrunePlanEmpty,
  type PruneResult,
} from "../src/engine/prune-exec.ts";
import {
  buildPrunePlan,
  type PlannedBranchDeletion,
  type PlannedOrphanDir,
  type PlannedRunPrune,
  type PlannedWorktreeRemoval,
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
  runsRoot = makeTempDir("pato-prune-exec-runs-");
});

afterEach(() => {
  mock.restore();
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
  const base = makeTempDir("pato-prune-exec-git-");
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

/** Creates `branch` with one commit that is not reachable from `main`. */
async function createUnmergedBranch(repo: string, branch: string): Promise<void> {
  await git(repo, "checkout", "-b", branch);
  await git(repo, "commit", "--allow-empty", "-m", `work on ${branch}`);
  await git(repo, "checkout", "main");
}

function writeRun(
  runId: string,
  status: RunStatus,
  extra: { repoRoot?: string; pid?: number; merged?: boolean } = {},
): string {
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const at = "2026-01-01T00:00:00.000Z";
  const state = {
    run_id: runId,
    status,
    pid: extra.pid ?? null,
    started_at: at,
    updated_at: at,
    merged_at: extra.merged ? at : null,
    ...(extra.repoRoot !== undefined ? { repo_root: extra.repoRoot } : {}),
    tasks: {},
  };
  StateFileSchema.parse(state);
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state));
  return runDir;
}

function plan(overrides: Partial<PruneOptions> = {}): Promise<PrunePlan> {
  return buildPrunePlan({ runsRoot, isPidAlive: () => false, ...overrides });
}

const notAlive = { isPidAlive: () => false };

function emptyPlan(overrides: Partial<PrunePlan> = {}): PrunePlan {
  return {
    runsRoot,
    dryRun: false,
    keepBranches: false,
    force: false,
    runs: [],
    orphanDirs: [],
    orphanWorktrees: [],
    orphanBranches: [],
    orphanRefs: [],
    skippedBranches: [],
    warnings: [],
    estimatedBytes: 0,
    survivingRunIds: new Set(),
    survivingRunDirNames: new Set(),
    plannedRunDirNames: new Set(),
    protectedWorktreePaths: new Set(),
    protectedBranches: new Set(),
    inspectedRepoRoots: new Set(),
    recordedRepoPaths: new Set(),
    plannedWorktreePaths: new Set(),
    plannedBranchKeys: new Set(),
    ...overrides,
  };
}

function plannedRun(overrides: Partial<PlannedRunPrune> = {}): PlannedRunPrune {
  return {
    runId: "r1",
    dirName: "r1",
    shortId: "abc123",
    runDir: join(runsRoot, "r1"),
    status: "aborted",
    category: "aborted",
    pid: null,
    startedAt: "2026-01-01T00:00:00.000Z",
    referenceTimeMs: null,
    bytes: 0,
    worktrees: [],
    branches: [],
    refs: [],
    ...overrides,
  };
}

function plannedWorktree(repoRoot: string, path: string, bytes = 1): PlannedWorktreeRemoval {
  return { repoRoot, path, branch: null, runId: null, bytes, isOrphan: true };
}

function plannedBranch(repoRoot: string, branch: string, force = true): PlannedBranchDeletion {
  return { repoRoot, branch, runId: null, force, isOrphan: true, reason: "orphan" };
}

function orphanDir(path: string, bytes = 1): PlannedOrphanDir {
  return { dirName: "orphan", path, reason: "no state.json", bytes };
}

function makeOrphanDir(name: string): PlannedOrphanDir {
  const path = join(runsRoot, name);
  mkdirSync(path);
  writeFileSync(join(path, "log"), "x".repeat(100));
  return orphanDir(path, 100);
}

/** A repo with a merged run (clean + dirty worktrees), a failed run, and an orphan dir. */
async function scenario(options: Partial<PruneOptions> = {}) {
  const { repo, worktrees } = await initRepo();
  const clean = await addWorktree(repo, join(worktrees, "done-t1"), "pato/done/t1");
  const dirty = await addWorktree(repo, join(worktrees, "done-t2"), "pato/done/t2");
  writeFileSync(join(dirty, "untracked.txt"), "x".repeat(2000));
  await createUnmergedBranch(repo, "pato/done/squashed");
  await git(repo, "branch", "pato/bad/t1");
  await git(repo, "update-ref", "refs/pato/done/t1", "HEAD");
  const doneDir = writeRun("done", "completed", { repoRoot: repo, merged: true });
  const badDir = writeRun("bad", "partial_failure", { repoRoot: repo });
  const orphan = makeOrphanDir("stray");
  const built = await plan({ includeFailed: true, ...options });
  built.orphanDirs.push(orphan);
  built.estimatedBytes += orphan.bytes;

  const snapshot = async () => ({
    files: readdirSync(runsRoot, { recursive: true, encoding: "utf-8" }).sort(),
    refs: await git(repo, "for-each-ref"),
    worktrees: await git(repo, "worktree", "list", "--porcelain"),
    exists: [clean, dirty].map((path) => existsSync(path)),
  });
  return { repo, clean, dirty, doneDir, badDir, orphan, plan: built, snapshot };
}

describe("isPrunePlanEmpty", () => {
  test("ignores skipped branches and warnings", async () => {
    const skipped = { repoRoot: "/r", branch: "pato/a/b", runId: "a", reason: "kept" };
    const empty = emptyPlan({ skippedBranches: [skipped], warnings: ["careful"] });
    expect(isPrunePlanEmpty(empty)).toBe(true);

    const result = await executePrunePlan(empty);
    expect(result).toEqual({
      dryRun: false,
      nothingToPrune: true,
      prunedRuns: [],
      removedOrphanDirs: [],
      removedWorktrees: [],
      deletedBranches: [],
      deletedRefsCount: 0,
      skippedBranches: [skipped],
      warnings: ["careful"],
      bytesReclaimed: 0,
    });
    expect(formatPruneSummary(result)).toBe("Nothing to prune.\n");
  });

  test.each([
    { runs: [{} as PlannedRunPrune] },
    { orphanDirs: [{} as PlannedOrphanDir] },
    { orphanWorktrees: [{} as PlannedWorktreeRemoval] },
    { orphanBranches: [{} as PlannedBranchDeletion] },
    { orphanRefs: [{ repoRoot: "/r", ref: "refs/pato/x", runId: null, isOrphan: true }] },
  ] as Array<Partial<PrunePlan>>)("is false for %p", (contents) => {
    expect(isPrunePlanEmpty(emptyPlan(contents))).toBe(false);
  });
});

describe("executePrunePlan dry run", () => {
  test("reports everything planned without mutating anything", async () => {
    const { plan: built, snapshot } = await scenario({ dryRun: true });
    const before = await snapshot();

    const result = await executePrunePlan(built);

    expect(await snapshot()).toEqual(before);
    expect(result.dryRun).toBe(true);
    expect(result.nothingToPrune).toBe(false);
    expect(result.prunedRuns.map((run) => run.runId).sort()).toEqual(["bad", "done"]);
    expect(result.removedOrphanDirs).toHaveLength(1);
    expect(result.removedWorktrees).toHaveLength(2);
    expect(result.deletedBranches).toHaveLength(4);
    expect(result.deletedRefsCount).toBe(1);
    expect(result.bytesReclaimed).toBe(built.estimatedBytes);
  });

  test("performs no filesystem or git operations", async () => {
    const { plan: built } = await scenario({ dryRun: true });
    const spies = [
      spyOn(fs, "realpathSync"),
      spyOn(fs, "lstatSync"),
      spyOn(fs, "statSync"),
      spyOn(fs, "existsSync"),
      spyOn(fs, "readFileSync"),
      spyOn(fs, "readdirSync"),
      spyOn(fs, "rmSync"),
      spyOn(Bun, "spawn"),
    ];

    const result = await executePrunePlan(built);

    for (const spy of spies) {
      expect(spy).not.toHaveBeenCalled();
    }
    expect(result.removedWorktrees).toHaveLength(2);
    expect(result.deletedBranches).toHaveLength(4);
    expect(result.deletedRefsCount).toBe(1);
  });
});

describe("executePrunePlan", () => {
  test("removes worktrees, branches, refs, and state and orphan directories", async () => {
    const s = await scenario();

    const result = await executePrunePlan(s.plan, notAlive);

    expect(result.warnings).toEqual([]);
    expect(existsSync(s.clean)).toBe(false);
    expect(existsSync(s.dirty)).toBe(false);
    expect(await git(s.repo, "worktree", "list", "--porcelain")).not.toContain("done-t");
    expect(await git(s.repo, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    for (const path of [s.doneDir, s.badDir, s.orphan.path]) {
      expect(existsSync(path)).toBe(false);
    }
    expect(result.prunedRuns).toHaveLength(2);
    expect(result.removedOrphanDirs).toHaveLength(1);
    expect(result.removedWorktrees).toHaveLength(2);
    expect(result.deletedBranches).toHaveLength(4);
    expect(result.deletedRefsCount).toBe(1);
    expect(result.bytesReclaimed).toBe(s.plan.estimatedBytes);
  });

  test("never escalates a force: false deletion of a branch that became unmerged", async () => {
    const { repo } = await initRepo();
    await git(repo, "branch", "pato/bad/t1");
    await git(repo, "branch", "pato/bad/t2");
    await createUnmergedBranch(repo, "pato/forced/t1");
    const runDir = writeRun("bad", "partial_failure", { repoRoot: repo });
    const built = await plan({ includeFailed: true });
    built.orphanBranches.push(plannedBranch(repo, "pato/forced/t1", true));
    await git(repo, "checkout", "pato/bad/t1");
    await git(repo, "commit", "--allow-empty", "-m", "added after planning");
    await git(repo, "checkout", "main");

    const result = await executePrunePlan(built, notAlive);

    expect(await branchExists(repo, "pato/bad/t1")).toBe(true);
    expect(await branchExists(repo, "pato/bad/t2")).toBe(false);
    expect(await branchExists(repo, "pato/forced/t1")).toBe(false);
    expect(result.deletedBranches.map((b) => b.branch)).toEqual(["pato/bad/t2", "pato/forced/t1"]);
    expect(result.skippedBranches).toEqual([
      expect.objectContaining({ branch: "pato/bad/t1", runId: "bad" }),
    ]);
    expect(result.warnings).toHaveLength(1);
    expect(existsSync(runDir)).toBe(false);
    expect(formatPruneSummary(result)).toContain("--force");
  });

  test("refuses the primary checkout and protected worktrees and branches", async () => {
    const { repo, worktrees } = await initRepo();
    const kept = await addWorktree(repo, join(worktrees, "kept"), "pato/kept/t1");
    await git(repo, "branch", "pato/shared/t1");
    await git(repo, "branch", "feature");
    await git(repo, "branch", "master");
    // `main` must be refused by name, not merely because it is checked out.
    await git(repo, "checkout", "-b", "work");

    const result = await executePrunePlan(
      emptyPlan({
        orphanWorktrees: [plannedWorktree(repo, repo), plannedWorktree(repo, kept)],
        orphanBranches: ["main", "master", "feature", "pato/shared/t1"].map((name) =>
          plannedBranch(repo, name),
        ),
        orphanRefs: [{ repoRoot: repo, ref: "refs/heads/feature", runId: null, isOrphan: true }],
        protectedWorktreePaths: new Set([kept]),
        protectedBranches: new Set(["pato/shared/t1"]),
      }),
      notAlive,
    );

    expect(existsSync(join(repo, "README.md"))).toBe(true);
    expect(existsSync(kept)).toBe(true);
    for (const name of ["main", "master", "feature", "pato/shared/t1"]) {
      expect(await branchExists(repo, name)).toBe(true);
    }
    expect(result.removedWorktrees).toEqual([]);
    expect(result.deletedBranches).toEqual([]);
    expect(result.deletedRefsCount).toBe(0);
    expect(result.skippedBranches).toHaveLength(4);
    expect(result.warnings).toHaveLength(7);
    expect(result.bytesReclaimed).toBe(0);
  });

  test("keeps everything owned by a run whose PID became live", async () => {
    const { repo, worktrees } = await initRepo();
    const path = await addWorktree(repo, join(worktrees, "r1-t1"), "pato/r1/t1");
    await git(repo, "update-ref", "refs/pato/r1/t1", "HEAD");
    const runDir = writeRun("r1", "aborted", { repoRoot: repo, pid: 4242 });
    const built = await plan();

    const result = await executePrunePlan(built, { isPidAlive: (pid) => pid === 4242 });

    expect(existsSync(runDir)).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(await branchExists(repo, "pato/r1/t1")).toBe(true);
    expect(await git(repo, "for-each-ref", "refs/pato")).toContain("refs/pato/r1/t1");
    expect(result.prunedRuns).toEqual([]);
    expect(result.removedWorktrees).toEqual([]);
    expect(result.bytesReclaimed).toBe(0);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("4242");
  });

  test.each([
    { name: "resumed by a live process", pid: 4242 },
    { name: "restarted and since exited", pid: 9999 },
  ])("keeps a run that was $name after planning", async ({ pid }) => {
    const { repo, worktrees } = await initRepo();
    const path = await addWorktree(repo, join(worktrees, "r1-t1"), "pato/r1/t1");
    await git(repo, "update-ref", "refs/pato/r1/t1", "HEAD");
    writeRun("r1", "aborted", { repoRoot: repo });
    const built = await plan();
    const runDir = writeRun("r1", "running", { repoRoot: repo, pid });

    const result = await executePrunePlan(built, { isPidAlive: (p) => p === 4242 });

    expect(existsSync(runDir)).toBe(true);
    expect(existsSync(path)).toBe(true);
    expect(await branchExists(repo, "pato/r1/t1")).toBe(true);
    expect(await git(repo, "for-each-ref", "refs/pato")).toContain("refs/pato/r1/t1");
    expect(result.prunedRuns).toEqual([]);
    expect(result.removedWorktrees).toEqual([]);
    expect(result.deletedBranches).toEqual([]);
    expect(result.deletedRefsCount).toBe(0);
    expect(result.warnings).toHaveLength(1);
  });

  test("revalidates a run again before removing its state directory", async () => {
    const { repo } = await initRepo();
    await git(repo, "update-ref", "refs/pato/r1/t1", "HEAD");
    const runDir = writeRun("r1", "aborted", { repoRoot: repo });
    const built = await plan();
    spyOn(gitModule, "deleteRunnerRef").mockImplementation(async () => {
      writeRun("r1", "running", { repoRoot: repo, pid: 4242 });
    });

    const result = await executePrunePlan(built, { isPidAlive: (p) => p === 4242 });

    expect(existsSync(runDir)).toBe(true);
    expect(result.prunedRuns).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining("4242")]);
  });

  test.each(["added after planning", "of another repository", "whose removal fails"])(
    "keeps the parent of a nested checkout %s",
    async (kind) => {
      const { repo, worktrees } = await initRepo();
      const parent = await addWorktree(repo, join(worktrees, "r1-t1"), "pato/r1/t1");
      writeRun("r1", "aborted", { repoRoot: repo });
      const nested = join(parent, "nested");
      const owner = kind === "of another repository" ? (await initRepo()).repo : repo;
      let built = await plan();
      await addWorktree(owner, nested, "feature/nested");
      writeFileSync(join(nested, "work.txt"), "unsaved");
      if (kind === "whose removal fails") {
        built.orphanWorktrees.push(plannedWorktree(repo, nested));
        const remove = gitModule.removeLinkedWorktreeCleanly;
        spyOn(gitModule, "removeLinkedWorktreeCleanly").mockImplementation(async (root, path) => {
          if (path === nested) {
            throw new Error("busy");
          }
          await remove(root, path);
        });
      }

      const result = await executePrunePlan(built, notAlive);

      expect(existsSync(join(nested, "work.txt"))).toBe(true);
      expect(existsSync(join(parent, "README.md"))).toBe(true);
      expect(result.removedWorktrees).toEqual([]);
      expect(result.warnings).toContainEqual(expect.stringContaining("contains retained path"));
    },
  );

  test("keeps a run resumed while its worktree is being scanned", async () => {
    const { repo, worktrees } = await initRepo();
    const path = await addWorktree(repo, join(worktrees, "r1-t1"), "pato/r1/t1");
    await git(repo, "update-ref", "refs/pato/r1/t1", "HEAD");
    const runDir = writeRun("r1", "aborted", { repoRoot: repo });
    const built = await plan();
    const list = gitModule.listGitWorktrees;
    let listings = 0;
    spyOn(gitModule, "listGitWorktrees").mockImplementation(async (root) => {
      // The first listing is the baseline; the second belongs to the nested-checkout scan.
      if (++listings === 2) {
        writeRun("r1", "running", { repoRoot: repo, pid: 4242 });
      }
      return list(root);
    });
    const remove = spyOn(gitModule, "removeLinkedWorktreeCleanly");

    const result = await executePrunePlan(built, { isPidAlive: (p) => p === 4242 });

    expect(listings).toBe(2);
    expect(remove).not.toHaveBeenCalled();
    expect(existsSync(path)).toBe(true);
    expect(existsSync(runDir)).toBe(true);
    expect(await branchExists(repo, "pato/r1/t1")).toBe(true);
    expect(await git(repo, "for-each-ref", "refs/pato")).toContain("refs/pato/r1/t1");
    expect(result.removedWorktrees).toEqual([]);
    expect(result.prunedRuns).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining("4242")]);
  });

  test("keeps the parent of a nested repository created after planning", async () => {
    const { repo, worktrees } = await initRepo();
    const parent = await addWorktree(repo, join(worktrees, "r1-t1"), "pato/r1/t1");
    writeRun("r1", "aborted", { repoRoot: repo });
    const built = await plan();
    const nested = join(parent, "deeply", "nested");
    mkdirSync(nested, { recursive: true });
    await git(nested, "init");

    const result = await executePrunePlan(built, notAlive);

    expect(existsSync(join(nested, ".git"))).toBe(true);
    expect(result.removedWorktrees).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining(`retained path "${nested}"`));
  });

  /** A planned run worktree with an initialized submodule at `lib`. */
  async function addSubmoduleWorktree() {
    const { repo, worktrees } = await initRepo();
    const library = (await initRepo()).repo;
    const parent = await addWorktree(repo, join(worktrees, "r1-t1"), "pato/r1/t1");
    await git(parent, "-c", "protocol.file.allow=always", "submodule", "add", library, "lib");
    await git(parent, "commit", "-m", "add submodule");
    writeRun("r1", "aborted", { repoRoot: repo });
    return { parent };
  }

  test("removes a worktree with an initialized submodule", async () => {
    const { parent } = await addSubmoduleWorktree();

    const result = await executePrunePlan(await plan(), notAlive);

    expect(result.warnings).toEqual([]);
    expect(existsSync(parent)).toBe(false);
  });

  test("keeps the parent of a linked worktree created from a submodule", async () => {
    const { parent } = await addSubmoduleWorktree();
    const nested = await addWorktree(join(parent, "lib"), join(parent, "sub-wt"), "feature/sub");
    writeFileSync(join(nested, "work.txt"), "unsaved");

    const result = await executePrunePlan(await plan(), notAlive);

    expect(existsSync(join(nested, "work.txt"))).toBe(true);
    expect(existsSync(join(parent, "README.md"))).toBe(true);
    expect(result.removedWorktrees).toEqual([]);
    expect(result.warnings).toContainEqual(expect.stringContaining(`retained path "${nested}"`));
  });

  test("warns when the repository disappears before a removal can be confirmed", async () => {
    const { repo, worktrees } = await initRepo();
    const path = await addWorktree(repo, join(worktrees, "stale"), "pato/r1/t1");
    rmSync(path, { recursive: true, force: true });
    spyOn(gitModule, "removeLinkedWorktreeCleanly").mockImplementation(async () => {
      renameSync(repo, `${repo}-moved`);
      throw new Error("repository unavailable");
    });

    const result = await executePrunePlan(
      emptyPlan({ orphanWorktrees: [plannedWorktree(repo, path)] }),
      notAlive,
    );

    expect(result.removedWorktrees).toEqual([]);
    expect(result.bytesReclaimed).toBe(0);
    expect(result.warnings).toEqual([expect.stringContaining("repository unavailable")]);
  });

  test("uses a real PID check by default", async () => {
    const runDir = writeRun("r1", "aborted");
    const result = await executePrunePlan(emptyPlan({ runs: [plannedRun({ pid: process.pid })] }));
    expect(existsSync(runDir)).toBe(true);
    expect(result.prunedRuns).toEqual([]);
  });

  test("refuses directories outside runsRoot and symlinked orphan directories", async () => {
    const outside = makeTempDir("pato-prune-exec-outside-");
    writeFileSync(join(outside, "keep"), "keep");
    const nested = join(runsRoot, "survivor", "nested");
    mkdirSync(nested, { recursive: true });
    const link = join(runsRoot, "link");
    symlinkSync(outside, link);

    const result = await executePrunePlan(
      emptyPlan({
        runs: [plannedRun({ runDir: outside }), plannedRun({ runDir: runsRoot })],
        orphanDirs: [orphanDir(outside), orphanDir(nested), orphanDir(link)],
      }),
      notAlive,
    );

    expect(existsSync(join(outside, "keep"))).toBe(true);
    expect(existsSync(nested)).toBe(true);
    expect(existsSync(link)).toBe(true);
    expect(result.prunedRuns).toEqual([]);
    expect(result.removedOrphanDirs).toEqual([]);
    expect(result.warnings).toHaveLength(5);
  });

  test("completes the remaining items when individual operations fail", async () => {
    const { repo, worktrees } = await initRepo();
    const good = await addWorktree(repo, join(worktrees, "good"), "pato/good/t1");
    const stray = join(worktrees, "stray");
    mkdirSync(stray);
    const missingRepo = join(worktrees, "moved-away");
    const orphan = makeOrphanDir("orphan");
    writeRun("r1", "aborted");

    const result = await executePrunePlan(
      emptyPlan({
        runs: [plannedRun({ bytes: 10 })],
        orphanWorktrees: [
          plannedWorktree(repo, stray),
          plannedWorktree(missingRepo, join(worktrees, "gone")),
          plannedWorktree(repo, good, 20),
        ],
        orphanBranches: [
          plannedBranch(missingRepo, "pato/x/t1"),
          plannedBranch(repo, "pato/absent/t1"),
          plannedBranch(repo, "pato/good/t1"),
        ],
        orphanRefs: [
          { repoRoot: missingRepo, ref: "refs/pato/x/t1", runId: null, isOrphan: true },
        ],
        orphanDirs: [orphanDir(join(runsRoot, "vanished")), orphan],
      }),
      notAlive,
    );

    expect(existsSync(stray)).toBe(true);
    expect(existsSync(good)).toBe(false);
    expect(await branchExists(repo, "pato/good/t1")).toBe(false);
    expect(result.removedWorktrees.map((w) => w.path)).toEqual([good]);
    expect(result.deletedBranches.map((b) => b.branch)).toEqual(["pato/good/t1"]);
    expect(result.prunedRuns).toHaveLength(1);
    expect(result.removedOrphanDirs).toEqual([orphan]);
    expect(result.skippedBranches).toHaveLength(2);
    expect(result.warnings).toHaveLength(6);
    expect(result.bytesReclaimed).toBe(130);
  });

  test("removes several stale and nested worktrees without spurious warnings", async () => {
    const { repo, worktrees } = await initRepo();
    const stale = [
      await addWorktree(repo, join(worktrees, "r1-t1"), "pato/r1/t1"),
      await addWorktree(repo, join(worktrees, "r1-t2"), "pato/r1/t2"),
    ];
    const parent = await addWorktree(repo, join(worktrees, "r1-t3"), "pato/r1/t3");
    const nested = await addWorktree(repo, join(parent, "nested"), "pato/r1/t4");
    for (const path of stale) {
      rmSync(path, { recursive: true, force: true });
    }
    writeRun("r1", "aborted", { repoRoot: repo });

    const result = await executePrunePlan(await plan(), notAlive);

    expect(result.warnings).toEqual([]);
    expect(result.removedWorktrees).toHaveLength(4);
    expect(result.deletedBranches).toHaveLength(4);
    expect(existsSync(nested)).toBe(false);
    expect(existsSync(parent)).toBe(false);
  });
});

describe("formatters", () => {
  function result(overrides: Partial<PruneResult> = {}): PruneResult {
    return {
      dryRun: false,
      nothingToPrune: false,
      prunedRuns: [plannedRun({ bytes: 1536 })],
      removedOrphanDirs: [],
      removedWorktrees: [plannedWorktree("/repo", "/wt/one")],
      deletedBranches: [plannedBranch("/repo", "pato/r1/t1")],
      deletedRefsCount: 1,
      skippedBranches: [],
      warnings: [],
      bytesReclaimed: 3 * 1024 * 1024,
      ...overrides,
    };
  }

  test("summarizes a real prune", () => {
    const text = formatPruneSummary(result());
    expect(text).toContain("abc123  aborted  r1  (1.5 KB)");
    expect(text).toContain("/wt/one");
    expect(text).toContain("pato/r1/t1");
    expect(text).not.toContain("orphan");
    expect(text).not.toContain("Dry run");
    expect(text).toEndWith(
      "Pruned 1 run, removed 1 worktree, deleted 1 branch; reclaimed 3.0 MB.\n",
    );
  });

  test("summarizes a dry run with orphans, skipped branches, and warnings", () => {
    const text = formatPruneSummary(
      result({
        dryRun: true,
        removedOrphanDirs: [orphanDir("/runs/orphan")],
        skippedBranches: [
          { repoRoot: "/repo", branch: "pato/r2/t1", runId: "r2", reason: "not merged into HEAD" },
        ],
        warnings: ["repository is gone"],
        bytesReclaimed: 2048,
      }),
    );
    expect(text).toStartWith("Dry run: nothing was deleted.\n");
    expect(text).toContain("/runs/orphan");
    expect(text).toContain("pato/r2/t1  (/repo): not merged into HEAD");
    expect(text).toContain("repository is gone");
    expect(text).toEndWith(
      "Would prune 1 run, remove 1 worktree, delete 1 branch, remove 1 orphan directory; would reclaim 2.0 KB.\n",
    );
  });

  test("emits the JSON schema", () => {
    const text = formatPruneJson(
      result({
        removedOrphanDirs: [orphanDir("/runs/orphan")],
        skippedBranches: [{ repoRoot: "/repo", branch: "pato/r2/t1", runId: "r2", reason: "x" }],
        warnings: ["w"],
      }),
    );
    expect(text).toEndWith("}\n");
    expect(JSON.parse(text)).toEqual({
      dry_run: false,
      runs: [
        {
          run_id: "r1",
          short_id: "abc123",
          status: "aborted",
          category: "aborted",
          run_dir: join(runsRoot, "r1"),
          bytes: 1536,
        },
      ],
      orphan_dirs: [
        { dir_name: "orphan", path: "/runs/orphan", reason: "no state.json", bytes: 1 },
      ],
      worktrees: [
        {
          repo_root: "/repo",
          path: "/wt/one",
          branch: null,
          run_id: null,
          bytes: 1,
          is_orphan: true,
        },
      ],
      branches: [
        {
          repo_root: "/repo",
          branch: "pato/r1/t1",
          run_id: null,
          force: true,
          is_orphan: true,
          reason: "orphan",
        },
      ],
      skipped_branches: [{ repo_root: "/repo", branch: "pato/r2/t1", run_id: "r2", reason: "x" }],
      warnings: ["w"],
      summary: {
        runs_pruned: 1,
        orphan_dirs_removed: 1,
        worktrees_removed: 1,
        branches_deleted: 1,
        bytes_reclaimed: 3 * 1024 * 1024,
        reclaimed_human: "3.0 MB",
      },
    });
  });
});
