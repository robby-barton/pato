/**
 * `pato prune --orphans` discovery: augments a run-level `PrunePlan` with state directories,
 * linked worktrees, branches, and runner refs that no known run references.
 *
 * Read-only: neither the filesystem nor any git repository is modified. Git resources are
 * found strictly through `git worktree list` and the `pato/*` / `refs/pato/*` namespaces.
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  getGitCommonDir,
  getRepoRoot,
  isBranchMerged,
  listGitWorktrees,
  listLocalBranchesByPrefix,
  listRunnerRefsByPrefix,
  type WorktreeListEntry,
} from "./git.ts";
import {
  canonicalizePath,
  makeBranchKey,
  measureDirectoryBytes,
  type PlannedOrphanDir,
  type PlannedWorktreeRemoval,
  type PrunePlan,
} from "./prune-plan.ts";
import { readStateFile } from "./runner.ts";

export interface DiscoverOrphansOptions {
  /** When inside a git repository, that repository is inspected too. */
  cwd?: string;
  isPidAlive?: (pid: number | null) => boolean;
}

const PLAN_PID_HANDOFF_MARKER = ".plan-pid-handoff";

interface OrphanRepo {
  /** Canonical primary checkout. */
  root: string;
  commonDir: string;
  worktrees: WorktreeListEntry[];
}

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

/** Canonicalizes through the nearest existing ancestor, so deleted worktrees still compare. */
function canonicalizeMissingPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute
      ? absolute
      : join(canonicalizeMissingPath(parent), basename(absolute));
  }
}

/** True when `path` is `parent` or lies anywhere below it. Both must be canonical. */
function containsPath(parent: string, path: string): boolean {
  const rest = relative(parent, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Returns `null` for a missing file; other read failures are thrown. */
function readOptionalFile(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return null;
    }
    throw err;
  }
}

type CandidateDir =
  | { retain: true; runId?: string; repoPaths?: string[]; warning?: string }
  | { retain: false; reason: "missing state.json" | "invalid state.json"; runId?: string };

/**
 * Decides whether an entry under the runs root without a known run is abandoned. A live
 * planner or daemon, a run created after planning, or an unreadable file retains it.
 */
function inspectCandidateDir(
  path: string,
  isPidAlive: (pid: number | null) => boolean,
): CandidateDir {
  const liveWarning = (pid: number) =>
    `Skipped state directory "${path}": process ${pid} is still running`;
  try {
    // Marker before state: the spawning parent records the worker PID in `state.json` and
    // only then removes the marker, so this order cannot miss both.
    const marker = readOptionalFile(join(path, PLAN_PID_HANDOFF_MARKER))?.trim();
    const statePath = join(path, "state.json");
    let stateRaw: string | null;
    let stateIsDirectory = false;
    try {
      stateRaw = readOptionalFile(statePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EISDIR") {
        throw err;
      }
      stateRaw = null;
      stateIsDirectory = true;
    }

    let raw: {
      pid?: unknown;
      run_id?: unknown;
      repo_root?: unknown;
      repos?: Record<string, { path?: unknown } | null> | null;
    } | null = null;
    try {
      raw = stateRaw === null ? null : JSON.parse(stateRaw);
    } catch {
      // Corrupt JSON records neither a PID nor a run ID.
    }
    const runId = typeof raw?.run_id === "string" ? raw.run_id : undefined;
    const repoPaths = [
      raw?.repo_root,
      ...Object.values(raw?.repos ?? {}).map((target) => target?.path),
    ].filter((repoPath) => typeof repoPath === "string");

    const markerPid = marker !== undefined && /^\d+$/.test(marker) ? Number(marker) : null;
    if (markerPid !== null && isPidAlive(markerPid)) {
      return { retain: true, runId, repoPaths, warning: liveWarning(markerPid) };
    }
    if (typeof raw?.pid === "number" && isPidAlive(raw.pid)) {
      return { retain: true, runId, repoPaths, warning: liveWarning(raw.pid) };
    }

    if (stateRaw === null) {
      return {
        retain: false,
        reason: stateIsDirectory ? "invalid state.json" : "missing state.json",
      };
    }
    try {
      // A valid state means the run appeared after the plan was built.
      return { retain: true, runId: readStateFile(statePath).run_id, repoPaths };
    } catch {
      return { retain: false, reason: "invalid state.json", runId };
    }
  } catch (err) {
    return {
      retain: true,
      warning: `Skipped state directory "${path}": it could not be inspected: ${errorDetail(err)}`,
    };
  }
}

/**
 * Why the state directory at `path` is no longer abandoned, judged from its current
 * contents; `null` while it still is (including when it does not exist). Orphan discovery
 * is only a snapshot, so this is repeated right before anything orphaned is removed.
 */
export function findOrphanClaim(
  path: string,
  isPidAlive: (pid: number | null) => boolean,
): string | null {
  const candidate = inspectCandidateDir(path, isPidAlive);
  if (!candidate.retain) {
    return null;
  }
  return candidate.warning ?? `State directory "${path}" now has a valid state.json`;
}

/**
 * Bytes freed by removing a linked worktree. A missing directory, or one without its `.git`
 * file, is a stale registration (git never reports a locked one as prunable): cleanup only
 * drops the metadata and leaves the files. Throws when the checkout cannot be read.
 */
function measureWorktreeBytes(worktree: WorktreeListEntry): number {
  if (worktree.prunable) {
    return 0;
  }
  try {
    statSync(join(worktree.path, ".git"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
      return 0;
    }
    throw err;
  }
  return measureDirectoryBytes(worktree.path);
}

/** Inspects each distinct repository once, deduplicated by its git common directory. */
async function inspectRepos(repoPaths: string[], warnings: string[]): Promise<OrphanRepo[]> {
  const repos = new Map<string, OrphanRepo>();
  for (const repoPath of repoPaths) {
    try {
      const gitCommonDir = await getGitCommonDir(repoPath);
      if (gitCommonDir === null) {
        warnings.push(`Skipped orphan discovery in "${repoPath}": not a git repository`);
        continue;
      }
      const commonDir = canonicalizePath(gitCommonDir);
      if (repos.has(commonDir)) {
        continue;
      }
      const worktrees = await listGitWorktrees(repoPath);
      const primary = worktrees[0]?.path;
      repos.set(commonDir, {
        root: canonicalizePath(primary && existsSync(primary) ? primary : repoPath),
        commonDir,
        worktrees,
      });
    } catch (err) {
      warnings.push(`Skipped orphan discovery in "${repoPath}": ${errorDetail(err)}`);
    }
  }
  return [...repos.values()];
}

/**
 * Returns a copy of `plan` extended with orphaned state directories, `pato/*` worktrees and
 * branches, and `refs/pato/*` refs. Resources of surviving runs are never included. Those of
 * planned runs are included only when the run-level plan did not reach them (for example,
 * because the repository moved), so nothing is scheduled or reported twice.
 */
export async function appendOrphansToPlan(
  plan: PrunePlan,
  options: DiscoverOrphansOptions = {},
): Promise<PrunePlan> {
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const result: PrunePlan = {
    ...plan,
    orphanDirs: [...plan.orphanDirs],
    orphanWorktrees: [...plan.orphanWorktrees],
    orphanBranches: [...plan.orphanBranches],
    orphanRefs: [...plan.orphanRefs],
    skippedBranches: [...plan.skippedBranches],
    warnings: [...plan.warnings],
    plannedWorktreePaths: new Set(plan.plannedWorktreePaths),
    plannedBranchKeys: new Set(plan.plannedBranchKeys),
  };

  const repoPaths = [...plan.inspectedRepoRoots];
  /** Paths that no removal may take with it. */
  const protectedPaths = new Set([...plan.protectedWorktreePaths, ...plan.recordedRepoPaths]);
  for (const root of plan.inspectedRepoRoots) {
    protectedPaths.add(canonicalizeMissingPath(root));
  }
  if (options.cwd !== undefined && existsSync(options.cwd)) {
    // Never remove the checkout the command is running from.
    protectedPaths.add(canonicalizePath(options.cwd));
    try {
      const cwdRoot = await getRepoRoot(options.cwd);
      if (cwdRoot !== null) {
        repoPaths.push(cwdRoot);
      }
    } catch (err) {
      result.warnings.push(`Skipped orphan discovery in "${options.cwd}": ${errorDetail(err)}`);
    }
  }
  const repos = await inspectRepos(repoPaths, result.warnings);

  const retainedRunIds = new Set(plan.survivingRunIds);
  for (const dirName of plan.survivingRunDirNames) {
    protectedPaths.add(canonicalizeMissingPath(join(plan.runsRoot, dirName)));
  }

  // State directories
  const retainDir = (path: string, dirName: string, candidate: CandidateDir & { retain: true }) => {
    retainedRunIds.add(dirName);
    if (candidate.runId !== undefined) {
      retainedRunIds.add(candidate.runId);
    }
    protectedPaths.add(canonicalizeMissingPath(path));
    for (const repoPath of candidate.repoPaths ?? []) {
      protectedPaths.add(canonicalizeMissingPath(repoPath));
    }
    if (candidate.warning !== undefined) {
      result.warnings.push(candidate.warning);
    }
  };

  const candidateDirs: Array<{ dirName: string; path: string }> = [];
  if (existsSync(plan.runsRoot)) {
    for (const entry of readdirSync(plan.runsRoot, { withFileTypes: true })) {
      const { name } = entry;
      // Symlinks are skipped without being opened: their targets lie outside the runs root.
      if (
        !entry.isDirectory() ||
        plan.survivingRunDirNames.has(name) ||
        plan.plannedRunDirNames.has(name)
      ) {
        continue;
      }
      const path = join(plan.runsRoot, name);
      const candidate = inspectCandidateDir(path, isPidAlive);
      if (candidate.retain) {
        retainDir(path, name, candidate);
      } else {
        candidateDirs.push({ dirName: name, path });
      }
    }
  }

  // A state directory must not take a checkout or a protected path with it.
  const checkoutPaths = repos.flatMap((repo) =>
    repo.worktrees.map((worktree) => canonicalizeMissingPath(worktree.path)),
  );
  for (const { dirName, path } of candidateDirs) {
    const canonical = canonicalizeMissingPath(path);
    const blocker = [...protectedPaths, ...checkoutPaths].find((other) =>
      containsPath(canonical, other),
    );
    if (blocker !== undefined) {
      result.warnings.push(
        `Keeping orphaned state directory "${path}" because it contains "${blocker}"`,
      );
      continue;
    }
    const bytes = measureDirectoryBytes(path);
    // Revalidate: a planner may have written its state since the directory was first read.
    const candidate = inspectCandidateDir(path, isPidAlive);
    if (candidate.retain) {
      retainDir(path, dirName, candidate);
      continue;
    }
    result.orphanDirs.push({ dirName, path, reason: candidate.reason, bytes });
    result.estimatedBytes += bytes;
  }

  // Linked worktrees
  const candidates = new Map<string, PlannedWorktreeRemoval>();
  for (const repo of repos) {
    for (const listed of repo.worktrees.slice(1)) {
      const path = canonicalizeMissingPath(listed.path);
      const runId = /^refs\/heads\/pato\/([^/]+)\/[^/]+$/.exec(listed.branch ?? "")?.[1];
      if (
        runId === undefined ||
        retainedRunIds.has(runId) ||
        path === repo.root ||
        result.plannedWorktreePaths.has(path) ||
        plan.protectedWorktreePaths.has(path) ||
        // A recorded repository may be a linked checkout that its run still uses.
        plan.recordedRepoPaths.has(path)
      ) {
        continue;
      }
      candidates.set(path, {
        repoRoot: repo.root,
        path: listed.path,
        branch: listed.branch!.slice("refs/heads/".length),
        runId,
        bytes: 0,
        isOrphan: true,
      });
    }
  }
  for (const path of checkoutPaths) {
    if (!candidates.has(path) && !result.plannedWorktreePaths.has(path)) {
      protectedPaths.add(path);
    }
  }
  // Measure everything first so that an unreadable worktree also retains its ancestors.
  const listedByPath = new Map(
    repos.flatMap((repo) => repo.worktrees.map((w) => [w.path, w] as const)),
  );
  for (const [path, candidate] of candidates) {
    try {
      candidate.bytes = measureWorktreeBytes(listedByPath.get(candidate.path)!);
    } catch (err) {
      result.warnings.push(
        `Keeping orphaned worktree "${candidate.path}" because it could not be measured: ${errorDetail(err)}`,
      );
      candidates.delete(path);
      protectedPaths.add(path);
    }
  }
  for (const [path, candidate] of candidates) {
    const blocker = [...protectedPaths].find((other) => containsPath(path, other));
    if (blocker !== undefined) {
      result.warnings.push(
        `Keeping orphaned worktree "${candidate.path}" because it contains protected path "${blocker}"`,
      );
      continue;
    }
    result.plannedWorktreePaths.add(path);
    result.orphanWorktrees.push(candidate);
    result.estimatedBytes += candidate.bytes;
  }

  // Branches and runner refs
  const scheduledRefs = new Set(
    [...result.orphanRefs, ...plan.runs.flatMap((run) => run.refs)].map(
      (ref) => `${ref.repoRoot}\0${ref.ref}`,
    ),
  );
  for (const repo of repos) {
    try {
      if (!plan.keepBranches) {
        await appendOrphanBranches(result, repo, retainedRunIds);
      }
      for (const ref of await listRunnerRefsByPrefix(repo.root, "refs/pato/")) {
        const runId = /^refs\/pato\/([^/]+)\/./.exec(ref)?.[1];
        const key = `${repo.root}\0${ref}`;
        if (runId === undefined || retainedRunIds.has(runId) || scheduledRefs.has(key)) {
          continue;
        }
        scheduledRefs.add(key);
        result.orphanRefs.push({ repoRoot: repo.root, ref, runId, isOrphan: true });
      }
    } catch (err) {
      result.warnings.push(`Failed to inspect repository "${repo.root}": ${errorDetail(err)}`);
    }
  }

  return result;
}

/**
 * Schedules `pato/<runId>/*` branches of non-surviving runs that are neither planned nor
 * already skipped. The required `pato/` namespace already excludes `main` and `master`.
 */
async function appendOrphanBranches(
  plan: PrunePlan,
  repo: OrphanRepo,
  retainedRunIds: ReadonlySet<string>,
): Promise<void> {
  const alreadySkipped = new Set(
    plan.skippedBranches.map((skipped) => `${skipped.repoRoot}\0${skipped.branch}`),
  );
  // Branch to the path of a worktree that keeps it checked out; the primary always does.
  const checkedOut = new Map<string, string>();
  repo.worktrees.forEach((worktree, index) => {
    if (
      worktree.branch !== null &&
      (index === 0 || !plan.plannedWorktreePaths.has(canonicalizeMissingPath(worktree.path)))
    ) {
      checkedOut.set(worktree.branch.replace(/^refs\/heads\//, ""), worktree.path);
    }
  });

  for (const branch of await listLocalBranchesByPrefix(repo.root, "pato")) {
    const runId = /^pato\/([^/]+)\/./.exec(branch)?.[1];
    const key = makeBranchKey(repo.commonDir, branch);
    if (
      runId === undefined ||
      retainedRunIds.has(runId) ||
      alreadySkipped.has(`${repo.root}\0${branch}`) ||
      plan.plannedBranchKeys.has(key) ||
      plan.protectedBranches.has(branch)
    ) {
      continue;
    }

    const checkoutPath = checkedOut.get(branch);
    let skipReason: string | undefined;
    if (checkoutPath !== undefined) {
      skipReason = `checked out in worktree "${checkoutPath}"`;
    } else if (!plan.force && !(await isBranchMerged(repo.root, branch, "HEAD"))) {
      skipReason = "unmerged orphan branch (pass --force to delete)";
    }
    if (skipReason !== undefined) {
      plan.skippedBranches.push({ repoRoot: repo.root, branch, runId, reason: skipReason });
      continue;
    }

    plan.plannedBranchKeys.add(key);
    plan.orphanBranches.push({
      repoRoot: repo.root,
      branch,
      runId,
      force: plan.force,
      isOrphan: true,
      reason: plan.force ? "orphaned branch (--force)" : "orphaned branch, merged into HEAD",
    });
  }
}
