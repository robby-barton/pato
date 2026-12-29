/**
 * Execution engine and output formatters for `pato prune`.
 *
 * Executes a `PrunePlan` without extending it, re-checking the safety invariants right
 * before each removal. A failed item is recorded as a warning and never aborts the rest.
 */
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  deleteLocalBranch,
  deleteRunnerRef,
  listGitWorktrees,
  removeLinkedWorktreeCleanly,
} from "./git.ts";
import { formatFileSize } from "./logs-discovery.ts";
import {
  canonicalizePath,
  classifyRunForPrune,
  type PlannedBranchDeletion,
  type PlannedOrphanDir,
  type PlannedRunPrune,
  type PlannedWorktreeRemoval,
  type PrunePlan,
  type SkippedBranch,
} from "./prune-plan.ts";
import { findOrphanClaim } from "./prune-orphans.ts";
import { readStateFile } from "./runner.ts";

// ============================================================================
// Types
// ============================================================================

export interface PruneResult {
  dryRun: boolean;
  nothingToPrune: boolean;
  /** In a dry run, this and the following collections list what would be removed. */
  prunedRuns: PlannedRunPrune[];
  removedOrphanDirs: PlannedOrphanDir[];
  removedWorktrees: PlannedWorktreeRemoval[];
  deletedBranches: PlannedBranchDeletion[];
  deletedRefsCount: number;
  skippedBranches: SkippedBranch[];
  warnings: string[];
  bytesReclaimed: number;
}

export interface ExecutePruneOptions {
  isPidAlive?: (pid: number | null) => boolean;
}

// ============================================================================
// Execution
// ============================================================================

function defaultIsPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function uniqueBy<T>(items: T[], keyOf: (item: T) => string): T[] {
  const unique = new Map<string, T>();
  for (const item of items) {
    const key = keyOf(item);
    if (!unique.has(key)) {
      unique.set(key, item);
    }
  }
  return [...unique.values()];
}

/** A planned removal and the run that owns it (`null` for orphans). */
interface Owned<T> {
  item: T;
  run: PlannedRunPrune | null;
}

function collectOwned<T>(
  plan: PrunePlan,
  itemsOf: (run: PlannedRunPrune) => T[],
  orphans: T[],
  keyOf: (item: T) => string,
): Array<Owned<T>> {
  return uniqueBy<Owned<T>>(
    [
      ...plan.runs.flatMap((run) => itemsOf(run).map((item) => ({ item, run }))),
      ...orphans.map((item) => ({ item, run: null })),
    ],
    ({ item }) => keyOf(item),
  );
}

/** `normalize` decides how paths are compared; a dry run must pass one that reads no files. */
function collectRemovals(plan: PrunePlan, normalize: (path: string) => string) {
  return {
    worktrees: collectOwned(
      plan,
      (run) => run.worktrees,
      plan.orphanWorktrees,
      (worktree) => normalize(worktree.path),
    ),
    branches: collectOwned(
      plan,
      (run) => run.branches,
      plan.orphanBranches,
      (branch) => `${normalize(branch.repoRoot)}\0${branch.branch}`,
    ),
    refs: collectOwned(
      plan,
      (run) => run.refs,
      plan.orphanRefs,
      (ref) => `${normalize(ref.repoRoot)}\0${ref.ref}`,
    ),
  };
}

/** True when there is nothing to remove (skipped branches and warnings do not count). */
export function isPrunePlanEmpty(plan: PrunePlan): boolean {
  return (
    plan.runs.length === 0 &&
    plan.orphanDirs.length === 0 &&
    plan.orphanWorktrees.length === 0 &&
    plan.orphanBranches.length === 0 &&
    plan.orphanRefs.length === 0
  );
}

function isDirectChild(parent: string, path: string): boolean {
  return dirname(resolve(path)) === resolve(parent);
}

/** Why `run` must be kept, judged from its current on-disk state; `null` when still prunable. */
function findKeepReason(
  plan: PrunePlan,
  run: PlannedRunPrune,
  isPidAlive: (pid: number | null) => boolean,
): string | null {
  if (!isDirectChild(plan.runsRoot, run.runDir)) {
    return `refusing to remove "${run.runDir}" outside of "${plan.runsRoot}"`;
  }
  if (isPidAlive(run.pid)) {
    return `process ${run.pid} is still running`;
  }
  let state: ReturnType<typeof readStateFile>;
  try {
    state = readStateFile(join(run.runDir, "state.json"));
  } catch (err) {
    return `cannot re-read its state: ${errorMessage(err)}`;
  }
  if (isPidAlive(state.pid)) {
    return `process ${state.pid} is still running`;
  }
  // `pato resume` and `pato retry` record a new PID and status.
  if (
    state.run_id !== run.runId ||
    state.pid !== run.pid ||
    classifyRunForPrune(state, false) !== run.category
  ) {
    return `changed since planning (status "${state.status}")`;
  }
  return null;
}

type RunGuard = (run: PlannedRunPrune | null, runId: string | null) => boolean;

/**
 * Returns a check to repeat before each removal. A run that fails it once is kept for the
 * rest of the prune, with a single warning. Orphans (`run` is `null`) fail it once a state
 * directory claims their run ID, e.g. one written while waiting for confirmation.
 */
function createRunGuard(
  plan: PrunePlan,
  isPidAlive: (pid: number | null) => boolean,
  result: PruneResult,
): RunGuard {
  const kept = new Set<PlannedRunPrune>();
  const claimed = new Set<string>();
  return (owner, runId) => {
    // Orphan discovery also lists what it finds of planned runs (e.g. in a moved repository).
    const run = owner ?? plan.runs.find((planned) => planned.runId === runId);
    if (run === undefined) {
      if (runId === null) {
        return true;
      }
      if (claimed.has(runId)) {
        return false;
      }
      const claim = findOrphanClaim(join(plan.runsRoot, runId), isPidAlive);
      if (claim === null) {
        return true;
      }
      claimed.add(runId);
      result.warnings.push(`${claim}; keeping the git resources of run "${runId}"`);
      return false;
    }
    if (kept.has(run)) {
      return false;
    }
    const reason = findKeepReason(plan, run, isPidAlive);
    if (reason === null) {
      return true;
    }
    kept.add(run);
    result.warnings.push(`Run ${run.shortId} (${run.runId}): ${reason}; keeping the run`);
    return false;
  };
}

/** Canonical paths registered as worktrees of `repoRoot`, or `null` when listing fails. */
async function registeredWorktreePaths(repoRoot: string): Promise<Set<string> | null> {
  try {
    const entries = await listGitWorktrees(repoRoot);
    return new Set(entries.map((entry) => canonicalizePath(entry.path)));
  } catch {
    return null;
  }
}

/** True when `path` lies anywhere below `parent`. Both must be canonical. */
function isBelow(parent: string, path: string): boolean {
  const rest = relative(parent, path);
  return rest !== "" && rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

/** False only when `path` is confirmed to be gone; unreadable paths count as present. */
function mayExist(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** The git directory named by the `.git` file of `checkout`; `null` when it has no such file. */
function readGitDirPointer(checkout: string): string | null {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(checkout, ".git"), "utf-8"));
    return match?.[1] ? canonicalizePath(resolve(checkout, match[1].trim())) : null;
  } catch {
    return null;
  }
}

/**
 * True when `gitDir` is the git directory of a submodule kept under `ownModules`. Linked
 * worktrees created from such a submodule also point below `ownModules`, but their admin
 * directory (or an ancestor of it, for their own submodules) has `commondir`/`gitdir`.
 */
function isOwnSubmoduleGitDir(ownModules: string, gitDir: string): boolean {
  if (!isBelow(ownModules, gitDir)) {
    return false;
  }
  for (let dir = gitDir; isBelow(ownModules, dir); dir = dirname(dir)) {
    if (mayExist(join(dir, "commondir")) || mayExist(join(dir, "gitdir"))) {
      return false;
    }
  }
  return true;
}

/**
 * Returns a directory below the checkout at `path` with a `.git` entry of its own, whose
 * repository the plan may know nothing about. Submodules storing their git data in this
 * worktree's git directory are part of the worktree; linked worktrees of them are not.
 * Symlinks are not followed, just as removal does not follow them. Throws when part of the
 * tree cannot be read.
 */
function findNestedCheckout(path: string): string | undefined {
  const gitDir = readGitDirPointer(path);
  const ownModules = gitDir === null ? null : canonicalizePath(join(gitDir, "modules"));
  const pending = [path];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        continue;
      }
      throw err;
    }
    if (dir !== path && entries.some((entry) => entry.name === ".git")) {
      const nestedGitDir = readGitDirPointer(dir);
      if (
        ownModules === null ||
        nestedGitDir === null ||
        !isOwnSubmoduleGitDir(ownModules, nestedGitDir)
      ) {
        return dir;
      }
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== ".git") {
        pending.push(join(dir, entry.name));
      }
    }
  }
  return undefined;
}

/**
 * Returns a checkout or protected path still on disk below `path`, which removing `path`
 * would destroy. Registrations are listed afresh to catch checkouts added after planning,
 * and the tree is searched for checkouts of repositories outside the plan. Throws when the
 * worktrees of `repoRoot` itself cannot be listed, or the tree cannot be read.
 */
async function findRetainedDescendant(
  plan: PrunePlan,
  repoRoot: string,
  path: string,
  registeredBefore: ReadonlyMap<string, Set<string> | null>,
  unremoved: ReadonlySet<string>,
): Promise<string | undefined> {
  const retained = [...unremoved, ...plan.protectedWorktreePaths, ...plan.inspectedRepoRoots];
  for (const [root, before] of registeredBefore) {
    const registered = await registeredWorktreePaths(root);
    if (registered === null && root === repoRoot) {
      throw new Error(`cannot list the worktrees of "${repoRoot}" to check for nested checkouts`);
    }
    retained.push(...(registered ?? before ?? []));
  }
  return (
    retained.map(canonicalizePath).find((other) => isBelow(path, other) && mayExist(other)) ??
    findNestedCheckout(path)
  );
}

async function removeWorktrees(
  plan: PrunePlan,
  worktrees: Array<Owned<PlannedWorktreeRemoval>>,
  isStillPrunable: RunGuard,
  result: PruneResult,
): Promise<void> {
  const registeredBefore = new Map<string, Set<string> | null>();
  const repoRoots = [...plan.inspectedRepoRoots, ...worktrees.map(({ item }) => item.repoRoot)];
  for (const repoRoot of repoRoots) {
    if (!registeredBefore.has(repoRoot)) {
      registeredBefore.set(repoRoot, await registeredWorktreePaths(repoRoot));
    }
  }

  // Nested worktrees first, so that a parent is free of them by the time it is checked.
  const deepestFirst = [...worktrees].sort(
    (a, b) => canonicalizePath(b.item.path).length - canonicalizePath(a.item.path).length,
  );

  // Planned worktrees left in place; their parents must be left in place too.
  const unremoved = new Set<string>();
  for (const { item: worktree, run } of deepestFirst) {
    const path = canonicalizePath(worktree.path);
    if (!isStillPrunable(run, worktree.runId)) {
      unremoved.add(path);
      continue;
    }
    if (path === canonicalizePath(worktree.repoRoot)) {
      result.warnings.push(`Refusing to remove primary checkout "${worktree.path}"`);
      unremoved.add(path);
      continue;
    }
    if (plan.protectedWorktreePaths.has(path)) {
      result.warnings.push(`Refusing to remove protected worktree "${worktree.path}"`);
      unremoved.add(path);
      continue;
    }

    try {
      const descendant = await findRetainedDescendant(
        plan,
        worktree.repoRoot,
        path,
        registeredBefore,
        unremoved,
      );
      if (descendant !== undefined) {
        result.warnings.push(
          `Keeping worktree "${worktree.path}" because it contains retained path "${descendant}"`,
        );
        unremoved.add(path);
        continue;
      }
      // The scan is asynchronous: `pato resume` may have claimed the run meanwhile.
      if (!isStillPrunable(run, worktree.runId)) {
        unremoved.add(path);
        continue;
      }
      await removeLinkedWorktreeCleanly(worktree.repoRoot, worktree.path);
    } catch (err) {
      // Each removal runs `git worktree prune`, which also drops the registrations of
      // other missing checkouts, including ones still waiting in this list.
      let alreadyPruned = false;
      if (
        !existsSync(join(worktree.path, ".git")) &&
        registeredBefore.get(worktree.repoRoot)?.has(path)
      ) {
        const registered = await registeredWorktreePaths(worktree.repoRoot);
        alreadyPruned = registered !== null && !registered.has(path);
      }
      if (!alreadyPruned) {
        result.warnings.push(`Failed to remove worktree "${worktree.path}": ${errorMessage(err)}`);
        unremoved.add(path);
        continue;
      }
    }
    result.removedWorktrees.push(worktree);
    result.bytesReclaimed += worktree.bytes;
  }
}

async function deleteBranches(
  plan: PrunePlan,
  branches: Array<Owned<PlannedBranchDeletion>>,
  isStillPrunable: RunGuard,
  result: PruneResult,
): Promise<void> {
  for (const { item: planned, run } of branches) {
    const { repoRoot, branch, runId, force } = planned;
    if (!isStillPrunable(run, runId)) {
      continue;
    }
    const skip = (reason: string) => {
      result.skippedBranches.push({ repoRoot, branch, runId, reason });
      result.warnings.push(`Kept branch "${branch}" in "${repoRoot}": ${reason}`);
    };

    if (!branch.startsWith("pato/") || branch === "main" || branch === "master") {
      skip("not a prunable pato branch");
      continue;
    }
    if (plan.protectedBranches.has(branch)) {
      skip("protected branch");
      continue;
    }
    try {
      await deleteLocalBranch(repoRoot, branch, { force });
      result.deletedBranches.push(planned);
    } catch (err) {
      skip(errorMessage(err));
    }
  }
}

function removeStateDirectories(
  plan: PrunePlan,
  isStillPrunable: RunGuard,
  isPidAlive: (pid: number | null) => boolean,
  result: PruneResult,
): void {
  for (const run of plan.runs) {
    if (!isStillPrunable(run, run.runId)) {
      continue;
    }
    try {
      rmSync(run.runDir, { recursive: true, force: true });
      result.prunedRuns.push(run);
      result.bytesReclaimed += run.bytes;
    } catch (err) {
      result.warnings.push(
        `Run ${run.shortId} (${run.runId}): failed to remove "${run.runDir}": ${errorMessage(err)}`,
      );
    }
  }

  for (const orphan of plan.orphanDirs) {
    if (!isDirectChild(plan.runsRoot, orphan.path)) {
      result.warnings.push(
        `Refusing to remove orphan directory "${orphan.path}" outside of "${plan.runsRoot}"`,
      );
      continue;
    }
    try {
      if (lstatSync(orphan.path).isSymbolicLink()) {
        result.warnings.push(`Refusing to remove symlinked orphan directory "${orphan.path}"`);
        continue;
      }
      const claim = findOrphanClaim(orphan.path, isPidAlive);
      if (claim !== null) {
        result.warnings.push(`${claim}; keeping the directory`);
        continue;
      }
      rmSync(orphan.path, { recursive: true, force: true });
      result.removedOrphanDirs.push(orphan);
      result.bytesReclaimed += orphan.bytes;
    } catch (err) {
      result.warnings.push(
        `Failed to remove orphan directory "${orphan.path}": ${errorMessage(err)}`,
      );
    }
  }
}

/**
 * Executes `plan`: worktrees first, then branches and runner refs, then state directories.
 * A dry run only reports the planned entries, without touching the filesystem or git.
 */
export async function executePrunePlan(
  plan: PrunePlan,
  options: ExecutePruneOptions = {},
): Promise<PruneResult> {
  const result: PruneResult = {
    dryRun: plan.dryRun,
    nothingToPrune: isPrunePlanEmpty(plan),
    prunedRuns: [],
    removedOrphanDirs: [],
    removedWorktrees: [],
    deletedBranches: [],
    deletedRefsCount: 0,
    skippedBranches: [...plan.skippedBranches],
    warnings: [...plan.warnings],
    bytesReclaimed: 0,
  };
  if (result.nothingToPrune) {
    return result;
  }

  if (plan.dryRun) {
    // `resolve` is purely lexical; `canonicalizePath` would read the filesystem.
    const planned = collectRemovals(plan, (path) => resolve(path));
    result.prunedRuns = [...plan.runs];
    result.removedOrphanDirs = [...plan.orphanDirs];
    result.removedWorktrees = planned.worktrees.map(({ item }) => item);
    result.deletedBranches = planned.branches.map(({ item }) => item);
    result.deletedRefsCount = planned.refs.length;
    result.bytesReclaimed = plan.estimatedBytes;
    return result;
  }

  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const isStillPrunable = createRunGuard(plan, isPidAlive, result);
  const { worktrees, branches, refs } = collectRemovals(plan, canonicalizePath);

  await removeWorktrees(plan, worktrees, isStillPrunable, result);
  await deleteBranches(plan, branches, isStillPrunable, result);
  for (const { item, run } of refs) {
    if (!isStillPrunable(run, item.runId)) {
      continue;
    }
    try {
      await deleteRunnerRef(item.repoRoot, item.ref);
      result.deletedRefsCount += 1;
    } catch (err) {
      result.warnings.push(
        `Failed to delete ref "${item.ref}" in "${item.repoRoot}": ${errorMessage(err)}`,
      );
    }
  }
  removeStateDirectories(plan, isStillPrunable, isPidAlive, result);

  return result;
}

// ============================================================================
// Formatting
// ============================================================================

function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

function section(title: string, lines: string[]): string[] {
  return lines.length === 0 ? [] : [`${title}:`, ...lines.map((line) => `  ${line}`)];
}

export function formatPruneSummary(result: PruneResult): string {
  if (result.nothingToPrune) {
    return "Nothing to prune.\n";
  }

  const { dryRun } = result;
  const lines = dryRun ? ["Dry run: nothing was deleted."] : [];
  lines.push(
    ...section(
      dryRun ? "Runs to prune" : "Pruned runs",
      result.prunedRuns.map(
        (run) => `${run.shortId}  ${run.status}  ${run.runId}  (${formatFileSize(run.bytes)})`,
      ),
    ),
    ...section(
      dryRun ? "Orphan directories to remove" : "Removed orphan directories",
      result.removedOrphanDirs.map((dir) => `${dir.path}  (${formatFileSize(dir.bytes)})`),
    ),
    ...section(
      dryRun ? "Worktrees to remove" : "Removed worktrees",
      result.removedWorktrees.map(
        (worktree) => `${worktree.path}  (${formatFileSize(worktree.bytes)})`,
      ),
    ),
    ...section(
      dryRun ? "Branches to delete" : "Deleted branches",
      result.deletedBranches.map((branch) => `${branch.branch}  (${branch.repoRoot})`),
    ),
    ...section(
      "Skipped branches",
      result.skippedBranches.map(
        (skipped) => `${skipped.branch}  (${skipped.repoRoot}): ${skipped.reason}`,
      ),
    ),
    ...section("Warnings", result.warnings),
  );
  if (result.skippedBranches.some((skipped) => /not (fully )?merged/.test(skipped.reason))) {
    lines.push("Hint: unmerged branches were kept; --force deletes those of failed runs.");
  }

  const runs = count(result.prunedRuns.length, "run");
  const worktrees = count(result.removedWorktrees.length, "worktree");
  const branches = count(result.deletedBranches.length, "branch", "branches");
  const orphans = result.removedOrphanDirs.length;
  const orphanDirs = count(orphans, "orphan directory", "orphan directories");
  const size = formatFileSize(result.bytesReclaimed);
  lines.push(
    dryRun
      ? `Would prune ${runs}, remove ${worktrees}, delete ${branches}` +
          `${orphans > 0 ? `, remove ${orphanDirs}` : ""}; would reclaim ${size}.`
      : `Pruned ${runs}, removed ${worktrees}, deleted ${branches}` +
          `${orphans > 0 ? `, removed ${orphanDirs}` : ""}; reclaimed ${size}.`,
  );

  return `${lines.join("\n")}\n`;
}

export function formatPruneJson(result: PruneResult): string {
  const payload = {
    dry_run: result.dryRun,
    runs: result.prunedRuns.map((run) => ({
      run_id: run.runId,
      short_id: run.shortId,
      status: run.status,
      category: run.category,
      run_dir: run.runDir,
      bytes: run.bytes,
    })),
    orphan_dirs: result.removedOrphanDirs.map((dir) => ({
      dir_name: dir.dirName,
      path: dir.path,
      reason: dir.reason,
      bytes: dir.bytes,
    })),
    worktrees: result.removedWorktrees.map((worktree) => ({
      repo_root: worktree.repoRoot,
      path: worktree.path,
      branch: worktree.branch,
      run_id: worktree.runId,
      bytes: worktree.bytes,
      is_orphan: worktree.isOrphan,
    })),
    branches: result.deletedBranches.map((branch) => ({
      repo_root: branch.repoRoot,
      branch: branch.branch,
      run_id: branch.runId,
      force: branch.force,
      is_orphan: branch.isOrphan,
      reason: branch.reason,
    })),
    skipped_branches: result.skippedBranches.map((skipped) => ({
      repo_root: skipped.repoRoot,
      branch: skipped.branch,
      run_id: skipped.runId,
      reason: skipped.reason,
    })),
    warnings: result.warnings,
    summary: {
      runs_pruned: result.prunedRuns.length,
      orphan_dirs_removed: result.removedOrphanDirs.length,
      worktrees_removed: result.removedWorktrees.length,
      branches_deleted: result.deletedBranches.length,
      bytes_reclaimed: result.bytesReclaimed,
      reclaimed_human: formatFileSize(result.bytesReclaimed),
    },
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}
