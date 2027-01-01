/**
 * Shared data model and side-effect-free planner for `pato prune`.
 *
 * Ownership is based strictly on pato's recorded run metadata and `git worktree list`:
 * nothing here guesses from directory names or scans the filesystem for candidates, and
 * nothing here mutates the filesystem or a git repository.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type ReposMap, type StateFile, TasksFileBaseSchema } from "../schemas.ts";
import {
  getGitCommonDir,
  isBranchMerged,
  listGitWorktrees,
  listLocalBranchesByPrefix,
  listRunnerRefsByPrefix,
  type WorktreeListEntry,
} from "./git.ts";
import { computeRunHash, formatShortIds, MIN_SHORT_ID_LENGTH } from "./run-id.ts";
import { readStateFile } from "./runner.ts";

// ============================================================================
// Data model
// ============================================================================

export type PruneRunCategory = "merged" | "aborted" | "failed";

export type RunPruneClassification = PruneRunCategory | "live" | "active" | "awaiting_merge";

export interface PruneOptions {
  runsRoot: string;
  /** Base directory for a relative `runsRoot` (default: `process.cwd()`). */
  cwd?: string;
  includeFailed?: boolean;
  includeAll?: boolean;
  olderThanMs?: number;
  keep?: number;
  orphans?: boolean;
  dryRun?: boolean;
  keepBranches?: boolean;
  force?: boolean;
  now?: Date;
  isPidAlive?: (pid: number | null) => boolean;
}

export interface PlannedWorktreeRemoval {
  repoRoot: string;
  path: string;
  /** Short branch name checked out in the worktree, or `null` when detached. */
  branch: string | null;
  runId: string | null;
  bytes: number;
  isOrphan: boolean;
}

export interface PlannedBranchDeletion {
  repoRoot: string;
  branch: string;
  runId: string | null;
  force: boolean;
  isOrphan: boolean;
  reason: string;
}

export interface SkippedBranch {
  repoRoot: string;
  branch: string;
  runId: string | null;
  reason: string;
}

export interface PlannedRefDeletion {
  repoRoot: string;
  ref: string;
  runId: string | null;
  isOrphan: boolean;
}

export interface PlannedOrphanDir {
  dirName: string;
  path: string;
  reason: string;
  bytes: number;
}

export interface PlannedRunPrune {
  runId: string;
  dirName: string;
  shortId: string;
  runDir: string;
  /** Display status (`merged` for a completed run whose merge was recorded). */
  status: string;
  category: PruneRunCategory;
  pid: number | null;
  startedAt: string;
  referenceTimeMs: number | null;
  /** Size of the run directory only; worktree sizes are recorded per worktree. */
  bytes: number;
  worktrees: PlannedWorktreeRemoval[];
  branches: PlannedBranchDeletion[];
  refs: PlannedRefDeletion[];
}

export interface PrunePlan {
  runsRoot: string;
  dryRun: boolean;
  keepBranches: boolean;
  force: boolean;
  runs: PlannedRunPrune[];
  orphanDirs: PlannedOrphanDir[];
  orphanWorktrees: PlannedWorktreeRemoval[];
  orphanBranches: PlannedBranchDeletion[];
  orphanRefs: PlannedRefDeletion[];
  skippedBranches: SkippedBranch[];
  warnings: string[];
  estimatedBytes: number;
  survivingRunIds: Set<string>;
  survivingRunDirNames: Set<string>;
  plannedRunDirNames: Set<string>;
  /** Canonical paths of worktrees to keep: recorded by surviving runs, or unreadable. */
  protectedWorktreePaths: Set<string>;
  /** Local branch names that must not be deleted. */
  protectedBranches: Set<string>;
  /** Canonical primary checkout paths of every reachable repository recorded by any run. */
  inspectedRepoRoots: Set<string>;
  /** Canonical repository paths as recorded by any run; each may be a linked checkout. */
  recordedRepoPaths: Set<string>;
  /** Canonical paths of worktrees planned for removal. */
  plannedWorktreePaths: Set<string>;
  /** `makeBranchKey` values of branches planned for deletion. */
  plannedBranchKeys: Set<string>;
}

// ============================================================================
// CLI value parsers
// ============================================================================

const DURATION_UNIT_MS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** Parses a duration such as `30m`, `24h`, `7d`, or `4w` into milliseconds. */
export function parseDurationMs(raw: string): number {
  const match = /^(\d+)([smhdw])$/i.exec(raw);
  const amount = Number(match?.[1]);
  const unitMs = DURATION_UNIT_MS[match?.[2]?.toLowerCase() ?? ""];
  const total = amount * (unitMs ?? Number.NaN);
  if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(total) || total <= 0) {
    throw new Error(
      `Invalid duration "${raw}": expected a positive integer followed by s, m, h, d, or w (e.g. 30m, 24h, 7d, 4w)`,
    );
  }
  return total;
}

/** Parses the `--keep` count: a non-negative integer. */
export function parseKeepCount(raw: string): number {
  const count = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(count)) {
    throw new Error(`Invalid keep count "${raw}": expected a non-negative integer (e.g. 0, 1, 5)`);
  }
  return count;
}

// ============================================================================
// Paths, sizes, and classification
// ============================================================================

/** Resolves symlinks when possible so path comparisons are reliable. */
export function canonicalizePath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Like `canonicalizePath`, but resolves the nearest existing ancestor of a missing path so
 * a deleted worktree still compares equal to the real path git recorded for it.
 */
function canonicalizeWorktreePath(p: string): string {
  const absolute = resolve(p);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute
      ? absolute
      : join(canonicalizeWorktreePath(parent), basename(absolute));
  }
}

export function makeBranchKey(repoCommonDir: string, branch: string): string {
  return `${canonicalizePath(repoCommonDir)}\0${branch}`;
}

function isIgnorableFsError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "EACCES" || code === "EPERM";
}

/** Total size of the non-directory entries under `dirPath`; symlinks are never followed. */
export function measureDirectoryBytes(dirPath: string): number {
  try {
    const stats = lstatSync(dirPath);
    if (!stats.isDirectory()) {
      return stats.size;
    }
    let total = 0;
    for (const name of readdirSync(dirPath)) {
      total += measureDirectoryBytes(join(dirPath, name));
    }
    return total;
  } catch (err) {
    if (isIgnorableFsError(err)) {
      return 0;
    }
    throw err;
  }
}

export function classifyRunForPrune(state: StateFile, pidAlive: boolean): RunPruneClassification {
  if (pidAlive) {
    return "live";
  }
  switch (state.status) {
    case "planning":
    case "awaiting_approval":
    case "running":
      return "active";
    case "completed":
      return state.merged_at != null ? "merged" : "awaiting_merge";
    case "aborted":
      return "aborted";
    case "planning_failed":
    case "partial_failure":
      return "failed";
  }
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

// ============================================================================
// Stored runs
// ============================================================================

const TasksMetadataSchema = TasksFileBaseSchema.pick({
  repo_root: true,
  repos: true,
  base_branch: true,
  feature_branch: true,
}).partial();

interface StoredRun {
  dirName: string;
  runDir: string;
  state: StateFile;
  repos: ReposMap | undefined;
  repoPaths: string[];
  baseBranches: Set<string>;
  featureBranches: Set<string>;
}

interface RunCandidate {
  run: StoredRun;
  category: PruneRunCategory;
  referenceTimeMs: number | null;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function readTasksMetadata(runDir: string) {
  try {
    const parsed = TasksMetadataSchema.safeParse(
      JSON.parse(readFileSync(join(runDir, "tasks.json"), "utf-8")),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    // Missing, unreadable, or malformed tasks.json: metadata is unavailable.
    return undefined;
  }
}

function toStoredRun(dirName: string, runDir: string, state: StateFile): StoredRun {
  const tasksFile = readTasksMetadata(runDir);
  const repoRoot = state.repo_root ?? tasksFile?.repo_root;
  const repos = state.repos ?? tasksFile?.repos;
  const targets = [...Object.values(state.repos ?? {}), ...Object.values(tasksFile?.repos ?? {})];

  const repoPaths = new Set(Object.values(repos ?? {}).map((target) => target.path));
  if (repoRoot !== undefined) {
    repoPaths.add(repoRoot);
  }
  const baseBranches = new Set(targets.map((target) => target.base_branch));
  const featureBranches = new Set(targets.map((target) => target.feature_branch));
  if (tasksFile?.base_branch !== undefined) {
    baseBranches.add(tasksFile.base_branch);
  }
  if (tasksFile?.feature_branch !== undefined) {
    featureBranches.add(tasksFile.feature_branch);
  }

  return {
    dirName,
    runDir,
    state,
    repos,
    repoPaths: [...repoPaths],
    baseBranches,
    featureBranches,
  };
}

/** Runs with a valid `state.json`; anything else is left for orphan discovery. */
function readStoredRuns(runsRoot: string): StoredRun[] {
  if (!existsSync(runsRoot)) {
    return [];
  }
  const runs: StoredRun[] = [];
  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    const runDir = join(runsRoot, entry.name);
    // Symlinked run directories count as runs, matching `pato list`.
    if (!entry.isDirectory() && !isDirectory(runDir)) {
      continue;
    }
    let state: StateFile;
    try {
      state = readStateFile(join(runDir, "state.json"));
    } catch {
      continue;
    }
    runs.push(toStoredRun(entry.name, runDir, state));
  }
  return runs;
}

/**
 * Canonical paths of the task and E2E heal worktrees recorded in a run's state. Legacy runs
 * may record repo-relative paths, which resolve against the record's repo alias. A relative
 * record whose repo cannot be determined is ambiguous: it is left out of `owned`, and resolved
 * against every repo in `protect` so that it can only ever keep a worktree alive.
 */
function recordedWorktreePaths(run: StoredRun): { owned: Set<string>; protect: Set<string> } {
  const owned = new Set<string>();
  const protect = new Set<string>();
  const e2e = run.state.e2e_gates;
  const recorded = [
    ...Object.values(run.state.tasks),
    { repo: undefined, worktree: e2e.healing?.worktree?.path },
    ...Object.entries(e2e.repos ?? {}).map(([repo, { healing }]) => ({
      repo,
      worktree: healing?.worktree?.path,
    })),
  ];
  for (const { repo, worktree } of recorded) {
    if (!worktree) {
      continue;
    }
    const repoPath =
      (repo === undefined ? undefined : run.repos?.[repo]?.path) ??
      (run.repoPaths.length === 1 ? run.repoPaths[0] : undefined);
    if (isAbsolute(worktree) || repoPath !== undefined) {
      const path = canonicalizeWorktreePath(resolve(repoPath ?? "/", worktree));
      owned.add(path);
      protect.add(path);
    } else {
      for (const repoPath of run.repoPaths) {
        protect.add(canonicalizeWorktreePath(resolve(repoPath, worktree)));
      }
    }
  }
  return { owned, protect };
}

function getReferenceTimeMs(run: StoredRun): number | null {
  const { merged_at, updated_at, started_at } = run.state;
  for (const value of [merged_at, updated_at, started_at]) {
    const time = value ? Date.parse(value) : Number.NaN;
    if (Number.isFinite(time)) {
      return time;
    }
  }
  try {
    return statSync(run.runDir).mtimeMs;
  } catch {
    return null;
  }
}

/** Sorts newest first by reference time, then start time, then run ID. */
function compareNewestFirst(a: RunCandidate, b: RunCandidate): number {
  const aRef = a.referenceTimeMs ?? Number.MIN_SAFE_INTEGER;
  const bRef = b.referenceTimeMs ?? Number.MIN_SAFE_INTEGER;
  if (aRef !== bRef) {
    return bRef - aRef;
  }
  const aStart = Date.parse(a.run.state.started_at);
  const bStart = Date.parse(b.run.state.started_at);
  const byStarted =
    Number.isFinite(aStart) && Number.isFinite(bStart)
      ? bStart - aStart
      : b.run.state.started_at.localeCompare(a.run.state.started_at);
  return byStarted || b.run.state.run_id.localeCompare(a.run.state.run_id);
}

// ============================================================================
// Repositories
// ============================================================================

interface InspectedRepo {
  /** Primary checkout; git commands run here so removing a linked worktree is safe. */
  root: string;
  commonDir: string;
  worktrees: WorktreeListEntry[];
}

type RepoLookup = { repo: InspectedRepo } | { problem: string };

async function inspectRepo(repoPath: string): Promise<RepoLookup> {
  if (!existsSync(repoPath)) {
    return { problem: `repository "${repoPath}" no longer exists` };
  }
  if (!isDirectory(repoPath)) {
    return { problem: `repository "${repoPath}" is not a git repository` };
  }
  try {
    const commonDir = await getGitCommonDir(repoPath);
    if (commonDir === null) {
      return { problem: `repository "${repoPath}" is not a git repository` };
    }
    const worktrees = await listGitWorktrees(repoPath);
    const primary = worktrees[0]?.path;
    return {
      repo: {
        root: canonicalizePath(primary && existsSync(primary) ? primary : repoPath),
        commonDir: canonicalizePath(commonDir),
        worktrees,
      },
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { problem: `failed to inspect repository "${repoPath}": ${detail}` };
  }
}

function shortBranchName(ref: string | null): string | null {
  return ref === null ? null : ref.replace(/^refs\/heads\//, "");
}

/** True when `branch` is in the `pato/<id>/*` namespace of any of `runIds`. */
function isOwnedByAny(branch: string, runIds: ReadonlySet<string>): boolean {
  const [namespace, runId, ...rest] = branch.split("/");
  return namespace === "pato" && rest.length > 0 && runIds.has(runId ?? "");
}

// ============================================================================
// Planner
// ============================================================================

interface WorktreeCandidate {
  repo: InspectedRepo;
  run: PlannedRunPrune;
  listed: WorktreeListEntry;
}

/** Linked worktrees of `repo` that are owned by `run`, keyed by canonical path. */
function findOwnedWorktrees(
  plan: PrunePlan,
  repo: InspectedRepo,
  run: StoredRun,
): Array<[string, WorktreeListEntry]> {
  const runId = run.state.run_id;
  const recorded = recordedWorktreePaths(run).owned;
  const owned: Array<[string, WorktreeListEntry]> = [];

  // `git worktree list` reports the primary checkout first; never remove it.
  for (const listed of repo.worktrees.slice(1)) {
    const path = canonicalizeWorktreePath(listed.path);
    const branch = shortBranchName(listed.branch);
    if (
      ((listed.branch?.startsWith(`refs/heads/pato/${runId}/`) ?? false) || recorded.has(path)) &&
      !(branch !== null && isOwnedByAny(branch, plan.survivingRunIds))
    ) {
      owned.push([path, listed]);
    }
  }
  return owned;
}

/** True when `path` is `parent` or lies anywhere below it. Both must be canonical. */
function containsPath(parent: string, path: string): boolean {
  const rest = relative(parent, path);
  return rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
}

/**
 * Bytes freed by removing a linked worktree. Throws when the checkout cannot be read;
 * `existsSync` would instead report an I/O failure as a missing (stale) checkout.
 */
function measureWorktreeBytes(listed: WorktreeListEntry): number {
  // Removing a stale registration leaves whatever is at its path, so it frees nothing.
  if (listed.prunable) {
    return 0;
  }
  try {
    lstatSync(join(listed.path, ".git"));
  } catch (err) {
    if (isIgnorableFsError(err) || (err as NodeJS.ErrnoException)?.code === "ENOTDIR") {
      return 0;
    }
    throw err;
  }
  return measureDirectoryBytes(listed.path);
}

/**
 * Schedules the candidates that can be removed safely. Removing a worktree may delete its
 * whole directory tree, so a candidate that is, or contains, a protected path is retained:
 * recorded repositories, surviving runs' worktrees and state, every registered worktree
 * that is not itself a candidate, and every candidate that cannot be measured. All
 * candidates are measured before any is scheduled, so an unreadable one also retains its
 * ancestors regardless of candidate order.
 */
function planWorktrees(
  plan: PrunePlan,
  candidates: ReadonlyMap<string, WorktreeCandidate>,
  repos: Iterable<InspectedRepo>,
  protectedPaths: Set<string>,
): void {
  for (const repo of repos) {
    for (const listed of repo.worktrees) {
      const path = canonicalizeWorktreePath(listed.path);
      if (!candidates.has(path)) {
        protectedPaths.add(path);
      }
    }
  }

  const findBlocker = (path: string) =>
    [...protectedPaths].find((other) => containsPath(path, other));

  const sizes = new Map<string, number>();
  for (const [path, { run, listed }] of candidates) {
    if (findBlocker(path) !== undefined) {
      continue;
    }
    try {
      sizes.set(path, measureWorktreeBytes(listed));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      plan.warnings.push(
        `Run ${run.shortId} (${run.runId}): keeping worktree "${listed.path}" because it could not be measured: ${detail}`,
      );
      plan.protectedWorktreePaths.add(path);
      protectedPaths.add(path);
    }
  }

  for (const [path, { repo, run, listed }] of candidates) {
    const blocker = findBlocker(path);
    if (blocker !== undefined) {
      // An exact match is ordinary shared ownership or an already reported failure.
      if (blocker !== path) {
        plan.warnings.push(
          `Run ${run.shortId} (${run.runId}): keeping worktree "${listed.path}" because it contains protected path "${blocker}"`,
        );
      }
      continue;
    }
    plan.plannedWorktreePaths.add(path);
    run.worktrees.push({
      repoRoot: repo.root,
      path: listed.path,
      branch: shortBranchName(listed.branch),
      runId: run.runId,
      // Every unblocked candidate was either measured or added to `protectedPaths`.
      bytes: sizes.get(path)!,
      isOrphan: false,
    });
  }
}

async function planBranches(
  plan: PrunePlan,
  repo: InspectedRepo,
  run: StoredRun,
  category: PruneRunCategory,
): Promise<PlannedBranchDeletion[]> {
  const runId = run.state.run_id;
  const force = category === "failed" ? plan.force : true;
  const planned: PlannedBranchDeletion[] = [];

  for (const branch of await listLocalBranchesByPrefix(repo.root, `pato/${runId}`)) {
    const key = makeBranchKey(repo.commonDir, branch);
    if (plan.plannedBranchKeys.has(key)) {
      continue;
    }
    const retainedCheckout = repo.worktrees.find(
      (entry) =>
        shortBranchName(entry.branch) === branch &&
        !plan.plannedWorktreePaths.has(canonicalizeWorktreePath(entry.path)),
    );

    let skipReason: string | undefined;
    if (branch === "main" || branch === "master") {
      skipReason = "protected branch";
    } else if (run.baseBranches.has(branch)) {
      skipReason = "base branch of the run";
    } else if (plan.protectedBranches.has(branch)) {
      skipReason = "used by a surviving run";
    } else if (retainedCheckout) {
      skipReason = `checked out in worktree "${retainedCheckout.path}"`;
    } else if (!force && !(await isBranchMerged(repo.root, branch, "HEAD"))) {
      skipReason = "not merged into HEAD (pass --force to delete)";
    }

    if (skipReason !== undefined) {
      plan.skippedBranches.push({ repoRoot: repo.root, branch, runId, reason: skipReason });
      continue;
    }

    plan.plannedBranchKeys.add(key);
    planned.push({
      repoRoot: repo.root,
      branch,
      runId,
      force,
      isOrphan: false,
      reason:
        category !== "failed"
          ? `${category} run`
          : force
            ? "failed run (--force)"
            : "failed run, merged into HEAD",
    });
  }
  return planned;
}

/**
 * Computes what `pato prune` would remove. Read-only: neither the filesystem nor any git
 * repository is modified. Orphan collections are left empty for orphan discovery.
 */
export async function buildPrunePlan(options: PruneOptions): Promise<PrunePlan> {
  const runsRoot = resolve(options.cwd ?? process.cwd(), options.runsRoot);
  const pidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const nowMs = (options.now ?? new Date()).getTime();

  const plan: PrunePlan = {
    runsRoot,
    dryRun: Boolean(options.dryRun),
    keepBranches: Boolean(options.keepBranches),
    force: Boolean(options.force),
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
  };

  const stored = readStoredRuns(runsRoot);
  const shortIds = formatShortIds(stored.map((run) => run.state.run_id));
  const shortIdOf = (runId: string) =>
    shortIds.get(runId) ?? computeRunHash(runId).slice(0, MIN_SHORT_ID_LENGTH);

  // Status, then age, then `keep`.
  const includeFailed = Boolean(options.includeFailed || options.includeAll);
  let candidates: RunCandidate[] = [];
  for (const run of stored) {
    const alive = pidAlive(run.state.pid);
    const category = classifyRunForPrune(run.state, alive);
    if (category === "live") {
      const terminal = classifyRunForPrune(run.state, false);
      if (terminal === "merged" || terminal === "aborted" || terminal === "failed") {
        plan.warnings.push(
          `Skipped ${terminal} run ${shortIdOf(run.state.run_id)} (${run.state.run_id}): process ${run.state.pid} is still running`,
        );
      }
      continue;
    }
    if (category === "active" || category === "awaiting_merge") {
      continue;
    }
    if (category === "failed" && !includeFailed) {
      continue;
    }
    const referenceTimeMs = getReferenceTimeMs(run);
    if (
      options.olderThanMs !== undefined &&
      (referenceTimeMs === null || referenceTimeMs >= nowMs - options.olderThanMs)
    ) {
      continue;
    }
    candidates.push({ run, category, referenceTimeMs });
  }
  candidates.sort(compareNewestFirst);
  candidates = candidates.slice(options.keep ?? 0);

  const prunedRuns = new Set(candidates.map((candidate) => candidate.run));
  const surviving = stored.filter((run) => !prunedRuns.has(run));
  const protectedPaths = new Set<string>();
  for (const run of surviving) {
    plan.survivingRunIds.add(run.state.run_id);
    plan.survivingRunDirNames.add(run.dirName);
    for (const path of recordedWorktreePaths(run).protect) {
      plan.protectedWorktreePaths.add(path);
      protectedPaths.add(path);
    }
    protectedPaths.add(canonicalizeWorktreePath(run.runDir));
    for (const branch of [...run.baseBranches, ...run.featureBranches]) {
      plan.protectedBranches.add(branch);
    }
  }

  // Inspect every recorded repository once, before planning any removal.
  const lookups = new Map<string, RepoLookup>();
  const reposByCommonDir = new Map<string, InspectedRepo>();
  for (const repoPath of new Set(stored.flatMap((run) => run.repoPaths))) {
    const recordedPath = canonicalizeWorktreePath(repoPath);
    plan.recordedRepoPaths.add(recordedPath);
    protectedPaths.add(recordedPath);
    const lookup = await inspectRepo(repoPath);
    lookups.set(repoPath, lookup);
    if ("repo" in lookup && !reposByCommonDir.has(lookup.repo.commonDir)) {
      reposByCommonDir.set(lookup.repo.commonDir, lookup.repo);
      plan.inspectedRepoRoots.add(lookup.repo.root);
    }
  }
  for (const repo of reposByCommonDir.values()) {
    try {
      for (const branch of await listLocalBranchesByPrefix(repo.root, "pato")) {
        if (isOwnedByAny(branch, plan.survivingRunIds)) {
          plan.protectedBranches.add(branch);
        }
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      plan.warnings.push(`Failed to list branches in "${repo.root}": ${detail}`);
    }
  }

  // Collect worktrees across all pruned runs before planning removals or branches, since
  // both depend on everything that will be retained.
  const worktreeCandidates = new Map<string, WorktreeCandidate>();
  const cleanups: Array<{
    run: StoredRun;
    entry: PlannedRunPrune;
    repoPath: string;
    repo: InspectedRepo;
  }> = [];
  const warnForRun = (entry: PlannedRunPrune, message: string) =>
    plan.warnings.push(`Run ${entry.shortId} (${entry.runId}): ${message}`);

  for (const { run, category, referenceTimeMs } of candidates) {
    const { state, dirName, runDir } = run;
    const runId = state.run_id;
    const shortId = shortIdOf(runId);
    const entry: PlannedRunPrune = {
      runId,
      dirName,
      shortId,
      runDir,
      status: category === "merged" ? "merged" : state.status,
      category,
      pid: state.pid,
      startedAt: state.started_at,
      referenceTimeMs,
      bytes: measureDirectoryBytes(runDir),
      worktrees: [],
      branches: [],
      refs: [],
    };
    plan.runs.push(entry);
    plan.plannedRunDirNames.add(dirName);

    // A surviving copy of the same run ID still owns the git resources, and a run ID that
    // is not a single ref component could reach into another run's namespace.
    if (plan.survivingRunIds.has(runId)) {
      warnForRun(
        entry,
        "a surviving run has the same run ID; only the state directory will be removed",
      );
      continue;
    }
    if (/[/\\]|\.\./.test(runId)) {
      warnForRun(entry, "unsafe run ID; only the state directory will be removed");
      continue;
    }

    const visited = new Set<string>();
    for (const repoPath of run.repoPaths) {
      const lookup = lookups.get(repoPath);
      if (!lookup) {
        continue;
      }
      if ("problem" in lookup) {
        warnForRun(entry, `${lookup.problem}; skipping its git cleanup`);
        continue;
      }
      const { repo } = lookup;
      if (visited.has(repo.commonDir)) {
        continue;
      }
      visited.add(repo.commonDir);
      cleanups.push({ run, entry, repoPath, repo });
      for (const [path, listed] of findOwnedWorktrees(plan, repo, run)) {
        if (!worktreeCandidates.has(path)) {
          worktreeCandidates.set(path, { repo, run: entry, listed });
        }
      }
    }
  }

  planWorktrees(plan, worktreeCandidates, reposByCommonDir.values(), protectedPaths);

  const plannedRefKeys = new Set<string>();
  for (const { run, entry, repoPath, repo } of cleanups) {
    const { runId, category } = entry;
    try {
      if (!plan.keepBranches) {
        entry.branches.push(...(await planBranches(plan, repo, run, category)));
      }
      const refPrefix = `refs/pato/${runId}`;
      for (const ref of await listRunnerRefsByPrefix(repo.root, refPrefix)) {
        const key = `${repo.commonDir}\0${ref}`;
        // `for-each-ref` treats glob characters as patterns; require a literal match.
        if ((ref !== refPrefix && !ref.startsWith(`${refPrefix}/`)) || plannedRefKeys.has(key)) {
          continue;
        }
        plannedRefKeys.add(key);
        entry.refs.push({ repoRoot: repo.root, ref, runId, isOrphan: false });
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      warnForRun(entry, `failed to inspect repository "${repoPath}": ${detail}`);
    }
  }

  for (const run of plan.runs) {
    plan.estimatedBytes += run.bytes;
    for (const worktree of run.worktrees) {
      plan.estimatedBytes += worktree.bytes;
    }
  }

  return plan;
}
