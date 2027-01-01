import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export type GitErrorCode =
  | "GIT_COMMAND_FAILED"
  | "SETUP_COMMAND_FAILED"
  | "REBASE_CONFLICT"
  | "MERGE_FAILED"
  | "MERGE_CONFLICT"
  | "DIRTY_WORKING_TREE"
  | "BRANCH_NOT_FOUND"
  | "REMOTE_SYNC_FAILED"
  | "REMOTE_DIVERGED";

export class GitError extends Error {
  readonly code: GitErrorCode;
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;

  constructor(
    code: GitErrorCode,
    message: string,
    details?: { exitCode?: number; stdout?: string; stderr?: string },
  ) {
    super(message);
    this.name = "GitError";
    this.code = code;
    this.exitCode = details?.exitCode;
    this.stdout = details?.stdout;
    this.stderr = details?.stderr;
  }
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * FIFO async mutex used to serialize rebase & fast-forward merges into `feat/<run-id>`.
 */
export class MergeLock {
  private locked = false;
  private queue: Array<() => void> = [];

  acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      const grant = () => {
        let released = false;
        const release = () => {
          if (released) {
            return;
          }
          released = true;
          const next = this.queue.shift();
          if (next) {
            next();
          } else {
            this.locked = false;
          }
        };
        resolve(release);
      };

      if (!this.locked) {
        this.locked = true;
        grant();
      } else {
        this.queue.push(grant);
      }
    });
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export interface WorktreeInfo {
  path: string;
  branch: string;
  taskId: string;
  runId: string;
}

export interface CreateWorktreeOptions {
  repoRoot: string;
  worktreeRoot: string;
  runId: string;
  taskId: string;
  featureBranch: string;
  worktreeSetup?: string[];
  /** Remove an existing worktree/branch with the same path/name before creating. */
  force?: boolean;
  /** Fast-forward `featureBranch` from its remote before creating (default: true). */
  syncRemote?: boolean;
  /** Commit-ish the new branch starts from (default: `featureBranch`). */
  startRef?: string;
  /** Defaults to `getTaskBranchName(runId, taskId)`. */
  branch?: string;
  /** Defaults to `getWorktreePath(worktreeRoot, runId, taskId)`. */
  worktreePath?: string;
}

export type RemoteBranchSyncStatus =
  "no_remote" | "no_remote_branch" | "up_to_date" | "ahead" | "updated";

export interface SyncBranchWithRemoteResult {
  status: RemoteBranchSyncStatus;
  branch: string;
  remote: string | null;
  remoteBranch: string | null;
  previousSha: string;
  currentSha: string;
}

export interface EnsureFeatureBranchOptions {
  /** Fast-forward the target branch from its remote first (default: true). */
  syncRemote?: boolean;
  log?: (message: string) => void;
}

export interface RemoveWorktreeOptions {
  repoRoot: string;
  worktreePath: string;
  branch?: string;
}

export interface CommitWorktreeOptions {
  worktreePath: string;
  taskId: string;
  title: string;
  message?: string;
}

export interface CommitResult {
  commitSha: string;
  committed: boolean;
}

export interface MergeFeatureBranchOptions {
  repoRoot: string;
  baseBranch: string;
  featureBranch: string;
  message: string;
  squash?: boolean;
  keepBranch?: boolean;
}

export interface MergeFeatureBranchResult {
  mergeCommit: string;
  /** Base branch head before the merge. */
  mergeBase: string;
  branchDeleted: boolean;
  /**
   * Set when the merge succeeded but the feature branch could not be deleted
   * (for example, because it is checked out in another worktree). Callers
   * should surface this rather than treating the merge itself as failed.
   */
  branchDeleteError?: string;
  /**
   * Set when a squash merge had nothing to commit because the base branch already
   * holds the result; `mergeCommit` is then the unchanged base branch head.
   */
  alreadyIntegrated?: boolean;
}

export interface CommitDiffSummaryOptions {
  /** Maximum number of characters in the combined stat + patch output (default: 8000). */
  maxChars?: number;
  /** Maximum number of characters reserved for the diffstat summary (default: 2000). */
  maxStatChars?: number;
}

export interface MergePreflightOptions {
  repoRoot: string;
  baseBranch: string;
  featureBranch: string;
}

export interface CleanupRunRefsResult {
  removedWorktrees: number;
  deletedRefs: number;
}

export interface MergeWorktreeOptions {
  repoRoot: string;
  worktreePath: string;
  /**
   * Runner-owned task branch (e.g. `pato/<runId>/<taskId>`) to delete when
   * `removeAfterMerge` is true. Omit when merging from a detached HEAD or
   * runner-owned ref (`mergeRef`) so no `refs/heads/*` branch is deleted.
   */
  taskBranch?: string;
  /**
   * Optional runner-owned ref under `refs/pato/` (e.g. `refs/pato/<runId>/<taskId>`)
   * used to anchor and merge the resulting commit without touching user branches.
   */
  mergeRef?: string;
  featureBranch: string;
  mergeLock: MergeLock;
  /** Remove worktree and delete temporary task branch / merge ref after merging (default: true). */
  removeAfterMerge?: boolean;
  /**
   * Supply together with `expectedCandidateSha` to publish by verified fast-forward:
   * no rebase, and `featureBranch` must still be at this SHA. `mergeRef` is unused.
   */
  expectedTargetSha?: string;
  /** Commit the worktree's `HEAD` must be at when publishing by verified fast-forward. */
  expectedCandidateSha?: string;
}

export interface MergeResult {
  commitSha: string;
  rebased: boolean;
}

export interface CreateReviewSnapshotOptions {
  worktreePath: string;
  /** Optional runner-owned ref under `refs/pato/` used to anchor the snapshot commit. */
  snapshotRef?: string;
}

export interface GetDeltaDiffOptions {
  worktreePath: string;
  previousRef: string;
  /** Defaults to a fresh snapshot of the worktree's current state. */
  currentRef?: string;
  previousBaseRef?: string;
  currentBaseRef?: string;
}

export interface DeltaDiffResult {
  available: boolean;
  diff: string;
  fallbackReason?: string;
}

export async function runGit(
  args: string[],
  cwd: string,
  env?: Record<string, string | undefined>,
): Promise<CommandResult> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    ...(env ? { env: { ...process.env, ...env } } : {}),
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stdout, stderr };
}

export async function runShellCommand(command: string, cwd: string): Promise<CommandResult> {
  const proc = Bun.spawn(["sh", "-c", command], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stdout, stderr };
}

async function execGitOrThrow(
  args: string[],
  cwd: string,
  code: GitErrorCode = "GIT_COMMAND_FAILED",
  context?: string,
  env?: Record<string, string | undefined>,
): Promise<CommandResult> {
  const res = await runGit(args, cwd, env);
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    const prefix = context ? `${context}: ` : "";
    throw new GitError(
      code,
      `${prefix}git ${args.join(" ")} failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
      res,
    );
  }
  return res;
}

export function getTaskBranchName(runId: string, taskId: string): string {
  return `pato/${runId}/${taskId}`;
}

export function getTaskMergeRefName(runId: string, taskId: string): string {
  return `refs/pato/${runId}/${taskId}`;
}

/**
 * Runner-owned ref anchoring a review snapshot. Kept flat under `refs/pato/<runId>/`
 * so it cannot directory/file conflict with `getTaskMergeRefName`.
 */
export function getTaskReviewRefName(runId: string, taskId: string, attempt: number): string {
  return `refs/pato/${runId}/review-${taskId}-${attempt}`;
}

export function getE2eHealBranchName(runId: string, repoKey: string, suffix: string): string {
  return `pato/${runId}/e2e-heal-${repoKey}-${suffix}`;
}

export function getE2eReviewRefName(runId: string, repoKey: string, attempt: number): string {
  return `refs/pato/${runId}/e2e-review-${repoKey}-${attempt}`;
}

export function getWorktreePath(worktreeRoot: string, runId: string, taskId: string): string {
  return join(worktreeRoot, `${runId}-${taskId}`);
}

/**
 * Detaches `HEAD` in `worktreePath` at its current commit SHA without modifying
 * the index, working tree, or the previously checked-out branch ref.
 */
export async function detachWorktreeHead(worktreePath: string): Promise<string> {
  const headSha = await getHeadSha(worktreePath);
  await execGitOrThrow(
    ["update-ref", "--no-deref", "HEAD", headSha],
    worktreePath,
    "GIT_COMMAND_FAILED",
    `Failed to detach HEAD in worktree "${worktreePath}"`,
  );
  return headSha;
}

export async function branchExists(repoRoot: string, branch: string): Promise<boolean> {
  const res = await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot);
  return res.exitCode === 0;
}

/**
 * Returns `true` when the repository at `repoRoot` has no uncommitted, staged, or
 * untracked non-ignored changes. Throws `GitError` when `git status` fails.
 */
export async function isWorkingTreeClean(repoRoot: string): Promise<boolean> {
  // Explicitly request normal untracked-file reporting: a repository config
  // (`status.showUntrackedFiles=no`) must not mask untracked changes.
  // `--no-optional-locks` keeps the check read-only: without it a clean `git status`
  // may refresh and rewrite the index, which is not acceptable for pre-flight checks.
  const res = await execGitOrThrow(
    ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"],
    repoRoot,
  );
  return res.stdout.trim().length === 0;
}

export async function getHeadSha(cwd: string): Promise<string> {
  const res = await execGitOrThrow(["rev-parse", "HEAD"], cwd);
  return res.stdout.trim();
}

/**
 * Returns the absolute path to the git repository top-level directory containing `cwd`,
 * or `null` when `cwd` is not inside a git repository.
 */
export async function getRepoRoot(cwd: string): Promise<string | null> {
  const res = await runGit(["rev-parse", "--show-toplevel"], cwd);
  if (res.exitCode !== 0) {
    return null;
  }
  const root = res.stdout.trim();
  return root.length > 0 ? root : null;
}

/**
 * Returns the absolute path to the shared Git common directory (`.git`) for the
 * repository containing `cwd`, or `null` when `cwd` is not inside a git repository.
 * Linked worktrees of the same repository share a common directory even though their
 * working-tree top-level paths differ.
 */
export async function getGitCommonDir(cwd: string): Promise<string | null> {
  const res = await runGit(["rev-parse", "--git-common-dir"], cwd);
  if (res.exitCode !== 0) {
    return null;
  }
  const commonDir = res.stdout.trim();
  return commonDir.length > 0 ? resolve(cwd, commonDir) : null;
}

export async function getCurrentBranch(cwd: string): Promise<string | null> {
  const res = await runGit(["symbolic-ref", "--short", "-q", "HEAD"], cwd);
  if (res.exitCode !== 0) {
    return null;
  }
  const branch = res.stdout.trim();
  return branch.length > 0 ? branch : null;
}

/**
 * Returns the remote and remote branch that local `branch` syncs with: its configured
 * upstream, else the same-named branch on `origin` or on the sole remote. Returns
 * `null` when there is no unambiguous remote.
 */
async function resolveRemoteBranch(
  repoRoot: string,
  branch: string,
): Promise<{ remote: string; remoteBranch: string } | null> {
  const readConfig = async (key: string) =>
    (await runGit(["config", "--get", `branch.${branch}.${key}`], repoRoot)).stdout.trim();
  const configured = await readConfig("remote");
  // `.` means the upstream is another local branch.
  if (configured && configured !== ".") {
    const merge = (await readConfig("merge")).replace(/^refs\/heads\//, "");
    return { remote: configured, remoteBranch: merge || branch };
  }

  const res = await execGitOrThrow(["remote"], repoRoot);
  const remotes = res.stdout.split(/\r?\n/).filter((name) => name.length > 0);
  const remote = remotes.includes("origin")
    ? "origin"
    : remotes.length === 1
      ? remotes[0]
      : undefined;
  return remote ? { remote, remoteBranch: branch } : null;
}

async function isAncestor(
  repoRoot: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const res = await runGit(["merge-base", "--is-ancestor", ancestor, descendant], repoRoot);
  return res.exitCode === 0;
}

/**
 * Fast-forwards local `branch` to its remote counterpart when it is strictly behind,
 * updating the working tree of whichever worktree has it checked out. Local commits
 * are never discarded: a diverged branch throws `GitError("REMOTE_DIVERGED")`.
 */
export async function ensureBranchUpToDateWithRemote(
  repoRoot: string,
  branch: string,
): Promise<SyncBranchWithRemoteResult> {
  const localRef = `refs/heads/${branch}`;
  const localRes = await execGitOrThrow(
    ["rev-parse", "--verify", localRef],
    repoRoot,
    "BRANCH_NOT_FOUND",
    `Branch "${branch}" does not exist in ${repoRoot}`,
  );
  const localSha = localRes.stdout.trim();

  const target = await resolveRemoteBranch(repoRoot, branch);
  const result = (
    status: RemoteBranchSyncStatus,
    currentSha = localSha,
  ): SyncBranchWithRemoteResult => ({
    status,
    branch,
    remote: target?.remote ?? null,
    remoteBranch: target?.remoteBranch ?? null,
    previousSha: localSha,
    currentSha,
  });
  if (!target) {
    return result("no_remote");
  }

  const { remote, remoteBranch } = target;
  const remoteLabel = `${remote}/${remoteBranch}`;
  const remoteRef = `refs/heads/${remoteBranch}`;
  const env = { GIT_TERMINAL_PROMPT: "0" };

  const lsRes = await runGit(
    ["ls-remote", "--exit-code", "--heads", "--", remote, remoteRef],
    repoRoot,
    env,
  );
  // `--exit-code` reports "no matching refs" as 2.
  if (lsRes.exitCode !== 0 && lsRes.exitCode !== 2) {
    const detail = (lsRes.stderr || lsRes.stdout).trim();
    throw new GitError(
      "REMOTE_SYNC_FAILED",
      `Failed to query remote "${remote}" for branch "${remoteBranch}"${detail ? `: ${detail}` : ""}`,
      lsRes,
    );
  }
  // Patterns match ref suffixes, so require the exact ref name.
  const match = lsRes.stdout.split(/\r?\n/).find((line) => line.endsWith(`\t${remoteRef}`));
  if (!match) {
    return result("no_remote_branch");
  }
  if (match.split("\t")[0] === localSha) {
    return result("up_to_date");
  }

  const trackingRef = `refs/remotes/${remoteLabel}`;
  await execGitOrThrow(
    ["fetch", "--no-tags", "--", remote, `+${remoteRef}:${trackingRef}`],
    repoRoot,
    "REMOTE_SYNC_FAILED",
    `Failed to fetch "${remoteLabel}"`,
    env,
  );
  const fetchedRes = await execGitOrThrow(
    ["rev-parse", "--verify", trackingRef],
    repoRoot,
    "REMOTE_SYNC_FAILED",
    `Failed to resolve fetched ref "${trackingRef}"`,
  );
  const fetchedSha = fetchedRes.stdout.trim();

  if (localSha === fetchedSha) {
    return result("up_to_date");
  }
  if (await isAncestor(repoRoot, fetchedSha, localSha)) {
    return result("ahead");
  }
  if (!(await isAncestor(repoRoot, localSha, fetchedSha))) {
    throw new GitError(
      "REMOTE_DIVERGED",
      `Branch "${branch}" in ${repoRoot} has diverged from "${remoteLabel}". Rebase or merge "${remoteLabel}" into "${branch}" (or reset it), then retry.`,
    );
  }

  const failure = `Failed to fast-forward "${branch}" from "${remoteLabel}"`;
  const checkout = (await listGitWorktrees(repoRoot)).find((entry) => entry.branch === localRef);
  if (checkout) {
    if (!existsSync(checkout.path)) {
      throw new GitError(
        "REMOTE_SYNC_FAILED",
        `${failure}: its checkout "${checkout.path}" is missing. Run "git worktree prune" and retry.`,
      );
    }
    const operation = await findInProgressGitOperation(checkout.path);
    if (operation !== null) {
      throw new GitError(
        "DIRTY_WORKING_TREE",
        `${failure}: another git operation is in progress in ${checkout.path} (${operation} exists). Conclude or abort it and retry.`,
      );
    }
    await execGitOrThrow(
      ["merge", "--ff-only", "--no-overwrite-ignore", fetchedSha],
      checkout.path,
      "REMOTE_SYNC_FAILED",
      failure,
    );
  } else {
    await execGitOrThrow(
      [
        "update-ref",
        "-m",
        `pato: fast-forward ${branch} from ${remoteLabel}`,
        localRef,
        fetchedSha,
        localSha,
      ],
      repoRoot,
      "REMOTE_SYNC_FAILED",
      failure,
    );
  }

  return result("updated", fetchedSha);
}

/**
 * Ensures `featureBranch` exists in `repoRoot`, creating it from `baseBranch` if absent.
 * Unless `syncRemote` is false, the existing feature branch (or the local base branch
 * it is created from) is first brought up to date with its remote.
 */
export async function ensureFeatureBranch(
  repoRoot: string,
  featureBranch: string,
  baseBranch: string,
  options: EnsureFeatureBranchOptions = {},
): Promise<void> {
  const { syncRemote = true, log } = options;
  const sync = async (branch: string) => {
    const result = await ensureBranchUpToDateWithRemote(repoRoot, branch);
    if (result.status === "updated") {
      log?.(`Fast-forwarded "${branch}" from ${result.remote}/${result.remoteBranch}`);
    }
  };

  if (await branchExists(repoRoot, featureBranch)) {
    if (syncRemote) {
      await sync(featureBranch);
    }
    return;
  }

  if (syncRemote && (await branchExists(repoRoot, baseBranch))) {
    await sync(baseBranch);
  }

  const baseCheck = await runGit(["rev-parse", "--verify", "--quiet", baseBranch], repoRoot);
  if (baseCheck.exitCode !== 0) {
    throw new GitError(
      "BRANCH_NOT_FOUND",
      `Base branch "${baseBranch}" does not exist in ${repoRoot}`,
      baseCheck,
    );
  }

  await execGitOrThrow(
    // `--no-track`: inheriting the base's upstream would sync the feature branch against it.
    ["branch", "--no-track", featureBranch, baseBranch],
    repoRoot,
    "GIT_COMMAND_FAILED",
    `Failed to create feature branch "${featureBranch}" from "${baseBranch}"`,
  );
}

/**
 * Creates a task worktree at `<worktreeRoot>/<runId>-<taskId>` checked out on a dedicated
 * task branch starting from `featureBranch`, then executes any `worktreeSetup` commands.
 * `worktreePath`, `branch`, and `startRef` override those defaults.
 */
export async function createWorktree(options: CreateWorktreeOptions): Promise<WorktreeInfo> {
  const {
    repoRoot,
    worktreeRoot,
    runId,
    taskId,
    featureBranch,
    worktreeSetup = [],
    force = false,
    syncRemote = true,
    startRef,
    branch = getTaskBranchName(runId, taskId),
  } = options;

  if (!(await branchExists(repoRoot, featureBranch))) {
    throw new GitError(
      "BRANCH_NOT_FOUND",
      `Feature branch "${featureBranch}" does not exist in ${repoRoot}`,
    );
  }

  // Before the `force` removal so a sync failure leaves existing worktrees untouched.
  if (syncRemote) {
    await ensureBranchUpToDateWithRemote(repoRoot, featureBranch);
  }

  const worktreePath = resolve(
    repoRoot,
    options.worktreePath ?? getWorktreePath(resolve(repoRoot, worktreeRoot), runId, taskId),
  );

  // Also before the `force` removal. Resolved to a SHA so the start point stays pinned.
  let startPoint = featureBranch;
  if (startRef !== undefined) {
    const startRes = await execGitOrThrow(
      ["rev-parse", "--verify", `${startRef}^{commit}`],
      repoRoot,
      "GIT_COMMAND_FAILED",
      `Start ref "${startRef}" does not resolve to a commit in ${repoRoot}`,
    );
    startPoint = startRes.stdout.trim();
  }

  if (force) {
    await removeWorktree({ repoRoot, worktreePath, branch });
  }

  mkdirSync(dirname(worktreePath), { recursive: true });

  await execGitOrThrow(
    ["worktree", "add", "-b", branch, worktreePath, startPoint],
    repoRoot,
    "GIT_COMMAND_FAILED",
    `Failed to create worktree for task "${taskId}"`,
  );

  for (const cmd of worktreeSetup) {
    const res = await runShellCommand(cmd, worktreePath);
    if (res.exitCode !== 0) {
      // Best-effort cleanup of the newly created worktree on setup failure
      await removeWorktree({ repoRoot, worktreePath, branch }).catch(() => {});
      const detail = (res.stderr || res.stdout).trim();
      throw new GitError(
        "SETUP_COMMAND_FAILED",
        `worktree_setup command "${cmd}" failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
        res,
      );
    }
  }

  return {
    path: worktreePath,
    branch,
    taskId,
    runId,
  };
}

/**
 * Removes a worktree directory, prunes git worktree metadata, and optionally deletes its branch.
 */
export async function removeWorktree(options: RemoveWorktreeOptions): Promise<void> {
  const { repoRoot, worktreePath, branch } = options;
  // Legacy runs may record a repo-relative worktree path; normalize against repoRoot so
  // git and the filesystem fallback never operate relative to an unrelated process cwd.
  const resolvedWorktreePath = resolve(repoRoot, worktreePath);

  const removeRes = await runGit(["worktree", "remove", "--force", resolvedWorktreePath], repoRoot);
  if (removeRes.exitCode !== 0 && existsSync(resolvedWorktreePath)) {
    rmSync(resolvedWorktreePath, { recursive: true, force: true });
  }
  await runGit(["worktree", "prune"], repoRoot);

  if (branch && (await branchExists(repoRoot, branch))) {
    await runGit(["branch", "-D", branch], repoRoot);
  }
}

/**
 * Returns a sorted, deduplicated list of changed files (staged, unstaged, and untracked)
 * relative to `baseRef` (defaults to `HEAD`).
 */
export async function getChangedFiles(worktreePath: string, baseRef = "HEAD"): Promise<string[]> {
  const [diffRes, untrackedRes] = await Promise.all([
    execGitOrThrow(["diff", "--name-only", baseRef], worktreePath),
    execGitOrThrow(["ls-files", "--others", "--exclude-standard"], worktreePath),
  ]);

  const files = new Set<string>();
  for (const raw of [diffRes.stdout, untrackedRes.stdout]) {
    for (const line of raw.split(/\r?\n/)) {
      const normalized = line.trim().replace(/\\/g, "/");
      if (normalized.length > 0) {
        files.add(normalized);
      }
    }
  }

  return [...files].sort();
}

const TRUNCATED_SUFFIX = "\n...[truncated]";

/**
 * Returns a bounded `git show` diff summary for `commitSha` in `repoRoot`.
 *
 * The diffstat is emitted first and capped at `maxStatChars` so it is preserved even
 * when the patch is truncated to satisfy `maxChars`. Whenever any part is truncated the
 * output ends with `\n...[truncated]`; when `maxChars` is too small to fit that suffix
 * the content is simply sliced to `maxChars` rather than ending with a partial marker.
 */
export async function getCommitDiffSummary(
  repoRoot: string,
  commitSha: string,
  options: CommitDiffSummaryOptions = {},
): Promise<string> {
  const maxChars = Math.max(0, Math.floor(options.maxChars ?? 8_000));
  const maxStatChars = Math.max(0, Math.floor(options.maxStatChars ?? 2_000));

  const statRes = await runGit(["show", "--stat", "--format=", "--no-color", commitSha], repoRoot);
  if (statRes.exitCode !== 0) {
    const detail = (statRes.stderr || statRes.stdout).trim();
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `Failed to inspect commit "${commitSha}" in ${repoRoot}${detail ? `: ${detail}` : ""}`,
      statRes,
    );
  }

  const patchRes = await runGit(
    ["show", "--patch", "--format=", "--no-color", commitSha],
    repoRoot,
  );
  if (patchRes.exitCode !== 0) {
    const detail = (patchRes.stderr || patchRes.stdout).trim();
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `Failed to inspect commit "${commitSha}" in ${repoRoot}${detail ? `: ${detail}` : ""}`,
      patchRes,
    );
  }

  const statRaw = statRes.stdout.trimEnd();
  const patchRaw = patchRes.stdout.trimEnd();

  const separator = statRaw.length > 0 && patchRaw.length > 0 ? "\n" : "";
  const fullOutput = `${statRaw}${separator}${patchRaw}`;

  const statNeedsTruncation = statRaw.length > maxStatChars;
  const combinedNeedsTruncation = fullOutput.length > maxChars;
  if (!statNeedsTruncation && !combinedNeedsTruncation) {
    return fullOutput;
  }

  if (maxChars >= TRUNCATED_SUFFIX.length) {
    // Reserve room for the complete truncation marker up front so a cut patch can
    // never be emitted without a marker (or with only a partial one).
    const contentLimit = maxChars - TRUNCATED_SUFFIX.length;
    const statBudget = Math.min(maxStatChars, contentLimit);
    const statPart = statRaw.slice(0, Math.max(0, statBudget)).trimEnd();

    const sep = statPart.length > 0 && patchRaw.length > 0 ? "\n" : "";
    const remaining = contentLimit - statPart.length - sep.length;
    const patchPart =
      patchRaw.length > 0 && remaining > 0 ? patchRaw.slice(0, remaining).trimEnd() : "";

    const content = patchPart.length > 0 ? `${statPart}${sep}${patchPart}` : statPart;
    return `${content}${TRUNCATED_SUFFIX}`;
  }

  // Not enough room for even the marker; return a plain bounded prefix.
  return fullOutput.slice(0, maxChars);
}

/**
 * Returns the unified diff of tracked changes against `baseRef` (defaults to `HEAD`),
 * plus unified diffs for any untracked non-ignored files.
 */
export async function getDiff(worktreePath: string, baseRef = "HEAD"): Promise<string> {
  const [trackedRes, untrackedRes] = await Promise.all([
    execGitOrThrow(["diff", baseRef], worktreePath),
    execGitOrThrow(["ls-files", "--others", "--exclude-standard"], worktreePath),
  ]);

  const chunks: string[] = [];
  if (trackedRes.stdout.trim().length > 0) {
    chunks.push(trackedRes.stdout.trimEnd());
  }

  const untrackedFiles = untrackedRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();

  for (const file of untrackedFiles) {
    // `git diff --no-index` exits with 1 when differences exist, which is expected.
    const res = await runGit(["diff", "--no-index", "--", "/dev/null", file], worktreePath);
    if (res.stdout.trim().length > 0) {
      chunks.push(res.stdout.trimEnd());
    }
  }

  return chunks.length > 0 ? `${chunks.join("\n")}\n` : "";
}

/**
 * Stages all changes in `worktreePath` and commits them as `feat(<taskId>): <title>`
 * (unless there are no staged changes).
 */
export async function commitWorktreeChanges(options: CommitWorktreeOptions): Promise<CommitResult> {
  const { worktreePath, taskId, title } = options;
  const message = options.message ?? `feat(${taskId}): ${title}`;

  await execGitOrThrow(["add", "-A"], worktreePath);

  const statusRes = await runGit(["diff", "--cached", "--quiet"], worktreePath);
  if (statusRes.exitCode === 0) {
    return {
      commitSha: await getHeadSha(worktreePath),
      committed: false,
    };
  }

  await execGitOrThrow(["commit", "-m", message], worktreePath);
  return {
    commitSha: await getHeadSha(worktreePath),
    committed: true,
  };
}

/**
 * Serializes rebase and fast-forward merge of a task worktree into `featureBranch`
 * using `mergeLock`. Supports both runner-owned task branches (`taskBranch`) and
 * detached-HEAD / runner-owned ref merges (`mergeRef` under `refs/pato/`), never
 * rebasing or deleting a non-runner-owned branch. On rebase conflict, aborts the
 * rebase, leaves the worktree intact, releases the lock, and throws
 * `GitError("REBASE_CONFLICT")`.
 *
 * With `expectedTargetSha` and `expectedCandidateSha`, publishes exactly that candidate
 * by fast-forward or throws, never rebasing.
 */
export async function mergeWorktree(options: MergeWorktreeOptions): Promise<MergeResult> {
  const {
    repoRoot,
    worktreePath,
    taskBranch,
    mergeRef,
    featureBranch,
    mergeLock,
    removeAfterMerge = true,
    expectedTargetSha,
    expectedCandidateSha,
  } = options;

  if ((expectedTargetSha === undefined) !== (expectedCandidateSha === undefined)) {
    throw new GitError(
      "MERGE_FAILED",
      "expectedTargetSha and expectedCandidateSha must be supplied together",
    );
  }

  if (mergeRef !== undefined && !mergeRef.startsWith("refs/pato/")) {
    throw new GitError(
      "MERGE_FAILED",
      `Refusing to use non-runner-owned mergeRef "${mergeRef}": must start with "refs/pato/"`,
    );
  }

  return mergeLock.runExclusive(async () => {
    const oldFeatureRes = await execGitOrThrow(
      ["rev-parse", `refs/heads/${featureBranch}`],
      repoRoot,
      "BRANCH_NOT_FOUND",
      `Feature branch "${featureBranch}" not found`,
    );
    const oldFeatureSha = oldFeatureRes.stdout.trim();

    if (expectedTargetSha !== undefined && expectedCandidateSha !== undefined) {
      if (oldFeatureSha !== expectedTargetSha) {
        throw new GitError(
          "MERGE_FAILED",
          `"${featureBranch}" moved: expected ${expectedTargetSha}, found ${oldFeatureSha}`,
        );
      }
      const headSha = await getHeadSha(worktreePath);
      if (headSha !== expectedCandidateSha) {
        throw new GitError(
          "MERGE_FAILED",
          `Candidate HEAD changed: expected ${expectedCandidateSha}, found ${headSha}`,
        );
      }
      if (!(await isAncestor(repoRoot, expectedTargetSha, expectedCandidateSha))) {
        throw new GitError(
          "MERGE_FAILED",
          `Fast-forward check failed: ${expectedTargetSha} is not an ancestor of ${expectedCandidateSha}`,
        );
      }

      if ((await getCurrentBranch(repoRoot)) === featureBranch) {
        const operation = await findInProgressGitOperation(repoRoot);
        if (operation !== null || !(await isWorkingTreeClean(repoRoot))) {
          throw new GitError(
            "DIRTY_WORKING_TREE",
            `Cannot fast-forward "${featureBranch}" in ${repoRoot}: ${
              operation !== null
                ? `another git operation is in progress (${operation} exists)`
                : "the working tree has uncommitted, staged, or untracked changes"
            }`,
          );
        }
        await execGitOrThrow(
          ["merge", "--ff-only", "--no-overwrite-ignore", expectedCandidateSha],
          repoRoot,
          "MERGE_FAILED",
          `Fast-forward merge into checked-out "${featureBranch}" failed`,
        );
      } else {
        await execGitOrThrow(
          ["update-ref", `refs/heads/${featureBranch}`, expectedCandidateSha, expectedTargetSha],
          repoRoot,
          "MERGE_FAILED",
          `Failed to fast-forward "${featureBranch}" to ${expectedCandidateSha}`,
        );
      }

      if (removeAfterMerge) {
        const ownsBranch = (await getCurrentBranch(worktreePath)) === taskBranch;
        await removeWorktree({
          repoRoot,
          worktreePath,
          branch: ownsBranch ? taskBranch : undefined,
        });
      }
      return { commitSha: expectedCandidateSha, rebased: false };
    }

    // Never rebase a branch other than the explicit runner-owned `taskBranch`.
    const currentBranch = await getCurrentBranch(worktreePath);
    if (currentBranch !== null && currentBranch !== taskBranch) {
      await detachWorktreeHead(worktreePath);
    }

    const beforeRebaseSha = await getHeadSha(worktreePath);
    const sourceLabel = taskBranch ?? mergeRef ?? beforeRebaseSha.slice(0, 7);

    if (mergeRef) {
      await execGitOrThrow(
        ["update-ref", mergeRef, beforeRebaseSha],
        repoRoot,
        "MERGE_FAILED",
        `Failed to update runner-owned merge ref "${mergeRef}"`,
      );
    }

    try {
      const rebaseRes = await runGit(["rebase", featureBranch], worktreePath);
      if (rebaseRes.exitCode !== 0) {
        await runGit(["rebase", "--abort"], worktreePath);
        const detail = (rebaseRes.stderr || rebaseRes.stdout).trim();
        throw new GitError(
          "REBASE_CONFLICT",
          `Rebase conflict while rebasing "${sourceLabel}" onto "${featureBranch}"${detail ? `: ${detail}` : ""}`,
          rebaseRes,
        );
      }

      const rebasedSha = await getHeadSha(worktreePath);
      let mergeTargetSha = rebasedSha;

      if (mergeRef) {
        await execGitOrThrow(
          ["update-ref", mergeRef, rebasedSha],
          repoRoot,
          "MERGE_FAILED",
          `Failed to update runner-owned merge ref "${mergeRef}"`,
        );
        const resolvedRefRes = await execGitOrThrow(
          ["rev-parse", "--verify", mergeRef],
          repoRoot,
          "MERGE_FAILED",
          `Failed to resolve runner-owned merge ref "${mergeRef}"`,
        );
        mergeTargetSha = resolvedRefRes.stdout.trim();
      }

      const ffCheck = await runGit(
        ["merge-base", "--is-ancestor", oldFeatureSha, mergeTargetSha],
        repoRoot,
      );
      if (ffCheck.exitCode !== 0) {
        throw new GitError(
          "MERGE_FAILED",
          `Fast-forward check failed: ${oldFeatureSha} is not an ancestor of ${mergeTargetSha}`,
          ffCheck,
        );
      }

      const currentRepoBranch = await getCurrentBranch(repoRoot);
      if (currentRepoBranch === featureBranch) {
        await execGitOrThrow(
          ["merge", "--ff-only", mergeTargetSha],
          repoRoot,
          "MERGE_FAILED",
          `Fast-forward merge into checked-out "${featureBranch}" failed`,
        );
      } else {
        await execGitOrThrow(
          ["update-ref", `refs/heads/${featureBranch}`, mergeTargetSha, oldFeatureSha],
          repoRoot,
          "MERGE_FAILED",
          `Failed to fast-forward "${featureBranch}" to ${mergeTargetSha}`,
        );
      }

      if (removeAfterMerge) {
        const branchToDelete = taskBranch && currentBranch === taskBranch ? taskBranch : undefined;
        await removeWorktree({ repoRoot, worktreePath, branch: branchToDelete });
      }

      return {
        commitSha: mergeTargetSha,
        rebased: mergeTargetSha !== beforeRebaseSha,
      };
    } finally {
      if (mergeRef) {
        await runGit(["update-ref", "-d", mergeRef], repoRoot);
      }
    }
  });
}

async function resolveGitPath(repoRoot: string, name: string): Promise<string> {
  const res = await runGit(["rev-parse", "--git-path", name], repoRoot);
  if (res.exitCode !== 0) {
    return resolve(repoRoot, ".git", name);
  }
  const out = res.stdout.trim();
  return out.length > 0 ? resolve(repoRoot, out) : resolve(repoRoot, ".git", name);
}

function looksLikeConflict(res: CommandResult): boolean {
  const output = `${res.stdout}\n${res.stderr}`;
  return /CONFLICT/i.test(output) || /unmerged/i.test(output);
}

const IN_PROGRESS_GIT_OPERATION_MARKERS = [
  "MERGE_HEAD",
  "SQUASH_MSG",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "rebase-merge",
  "rebase-apply",
] as const;

async function findInProgressGitOperation(repoRoot: string): Promise<string | null> {
  for (const marker of IN_PROGRESS_GIT_OPERATION_MARKERS) {
    const markerPath = await resolveGitPath(repoRoot, marker);
    if (existsSync(markerPath)) {
      return marker;
    }
  }
  return null;
}

/**
 * Validates all pre-flight conditions for merging `featureBranch` into `baseBranch`
 * in `repoRoot` without mutating repository state: no in-progress git operation,
 * a clean working tree, and both branches present.
 */
export async function checkMergePreflight(options: MergePreflightOptions): Promise<void> {
  const { repoRoot, baseBranch, featureBranch } = options;

  // An in-progress merge/squash/rebase/cherry-pick/revert can leave `git status
  // --porcelain` clean (for example, when conflicts were resolved by keeping the
  // base branch's versions) while its state markers remain. Reject before
  // checkout or merge so rollback can never abort or discard a pre-existing
  // operation that does not belong to us.
  const inProgressOperation = await findInProgressGitOperation(repoRoot);
  if (inProgressOperation !== null) {
    throw new GitError(
      "DIRTY_WORKING_TREE",
      `Cannot merge in ${repoRoot} while another git operation is in progress (${inProgressOperation} exists). Conclude or abort it before running mergeFeatureBranch.`,
    );
  }

  if (!(await isWorkingTreeClean(repoRoot))) {
    throw new GitError(
      "DIRTY_WORKING_TREE",
      `Working tree at ${repoRoot} has uncommitted, staged, or untracked changes`,
    );
  }

  if (!(await branchExists(repoRoot, baseBranch))) {
    throw new GitError(
      "BRANCH_NOT_FOUND",
      `Base branch "${baseBranch}" does not exist in ${repoRoot}`,
    );
  }

  if (!(await branchExists(repoRoot, featureBranch))) {
    throw new GitError(
      "BRANCH_NOT_FOUND",
      `Feature branch "${featureBranch}" does not exist in ${repoRoot}`,
    );
  }
}

/**
 * Merges `featureBranch` into `baseBranch` inside `repoRoot`, either as a standard
 * `--no-ff` merge commit or (with `squash: true`) a squash merge + commit, then
 * deletes `featureBranch` unless `keepBranch` is true or it is the base branch.
 * A squash merge that changes nothing succeeds without creating a commit.
 * On failure the repository is restored to its pre-merge `HEAD` and left clean
 * without `MERGE_HEAD` / `SQUASH_MSG` artifacts before throwing `GitError`.
 */
export async function mergeFeatureBranch(
  options: MergeFeatureBranchOptions,
): Promise<MergeFeatureBranchResult> {
  const {
    repoRoot,
    baseBranch,
    featureBranch,
    message,
    squash = false,
    keepBranch = false,
  } = options;

  await checkMergePreflight({ repoRoot, baseBranch, featureBranch });

  const previousBranch = await getCurrentBranch(repoRoot);
  if (previousBranch !== baseBranch) {
    const previousHead = previousBranch === null ? await getHeadSha(repoRoot) : null;
    await execGitOrThrow(
      ["checkout", "--no-overwrite-ignore", baseBranch],
      repoRoot,
      "GIT_COMMAND_FAILED",
      `Failed to check out base branch "${baseBranch}"`,
    );

    // The base branch may have different ignore rules than the branch that was
    // checked out. A file that was ignored before checkout can become untracked
    // afterwards; reject it now instead of letting rollback's `git clean` delete
    // a file that existed before the merge.
    if (!(await isWorkingTreeClean(repoRoot))) {
      if (previousBranch !== null) {
        await runGit(["checkout", "--no-overwrite-ignore", previousBranch], repoRoot);
      } else if (previousHead !== null) {
        await runGit(["checkout", "--detach", previousHead], repoRoot);
      }
      throw new GitError(
        "DIRTY_WORKING_TREE",
        `Working tree at ${repoRoot} has untracked or ignored-local changes after checking out "${baseBranch}"`,
      );
    }
  }

  const baseHeadBefore = await getHeadSha(repoRoot);
  // Merge the verified local branch ref explicitly so a same-named tag cannot win.
  const featureRef = `refs/heads/${featureBranch}`;

  const restoreCleanState = async (deleteSquashMsg: boolean): Promise<string[]> => {
    const issues: string[] = [];

    await runGit(["merge", "--abort"], repoRoot);

    const resetRes = await runGit(["reset", "--hard", baseHeadBefore], repoRoot);
    if (resetRes.exitCode !== 0) {
      const detail = (resetRes.stderr || resetRes.stdout).trim();
      issues.push(`git reset --hard failed${detail ? `: ${detail}` : ""}`);
    }

    // A failing hook can create untracked output that reset --hard leaves behind.
    // The tree was clean before the merge, so non-ignored untracked files are safe to remove.
    const cleanRes = await runGit(["clean", "-fd"], repoRoot);
    if (cleanRes.exitCode !== 0) {
      const detail = (cleanRes.stderr || cleanRes.stdout).trim();
      issues.push(`git clean -fd failed${detail ? `: ${detail}` : ""}`);
    }

    if (deleteSquashMsg) {
      const squashMsgPath = await resolveGitPath(repoRoot, "SQUASH_MSG");
      if (existsSync(squashMsgPath)) {
        rmSync(squashMsgPath, { force: true });
        if (existsSync(squashMsgPath)) {
          issues.push(`failed to remove ${squashMsgPath}`);
        }
      }
    }

    const mergeHeadPath = await resolveGitPath(repoRoot, "MERGE_HEAD");
    if (existsSync(mergeHeadPath)) {
      await runGit(["merge", "--quit"], repoRoot);
      if (existsSync(mergeHeadPath)) {
        rmSync(mergeHeadPath, { force: true });
        if (existsSync(mergeHeadPath)) {
          issues.push(`failed to remove ${mergeHeadPath}`);
        }
      }
    }

    const headAfter = await getHeadSha(repoRoot).catch(() => null);
    if (headAfter !== baseHeadBefore) {
      issues.push(`HEAD is ${headAfter ?? "<unreadable>"} instead of pre-merge ${baseHeadBefore}`);
    }

    const clean = await isWorkingTreeClean(repoRoot).catch(() => false);
    if (!clean) {
      issues.push("working tree is not clean after rollback");
    }

    return issues;
  };

  const failMerge = async (
    code: "MERGE_CONFLICT" | "MERGE_FAILED",
    summary: string,
    res: CommandResult,
    deleteSquashMsg: boolean,
  ): Promise<never> => {
    const issues = await restoreCleanState(deleteSquashMsg);
    const detail = (res.stderr || res.stdout).trim();
    const rollbackNote =
      issues.length > 0
        ? ` Rollback incomplete: ${issues.join("; ")}`
        : " Rolled back to pre-merge state.";
    throw new GitError(code, `${summary}${detail ? `: ${detail}` : ""}${rollbackNote}`, res);
  };

  let alreadyIntegrated = false;

  const isConflictFailure = async (res: CommandResult): Promise<boolean> => {
    if (looksLikeConflict(res)) {
      return true;
    }
    const unmergedRes = await runGit(["ls-files", "-u"], repoRoot).catch(() => null);
    return Boolean(unmergedRes && unmergedRes.stdout.trim().length > 0);
  };

  if (!squash) {
    const mergeRes = await runGit(
      ["merge", "--no-ff", "--commit", "--no-overwrite-ignore", featureRef, "-m", message],
      repoRoot,
    );
    if (mergeRes.exitCode !== 0) {
      const code = (await isConflictFailure(mergeRes)) ? "MERGE_CONFLICT" : "MERGE_FAILED";
      await failMerge(
        code,
        `Failed to merge "${featureBranch}" into "${baseBranch}"`,
        mergeRes,
        false,
      );
    }

    const mergeHeadPath = await resolveGitPath(repoRoot, "MERGE_HEAD");
    if (existsSync(mergeHeadPath)) {
      await failMerge(
        "MERGE_FAILED",
        `Merge of "${featureBranch}" into "${baseBranch}" did not commit`,
        { exitCode: 1, stdout: "", stderr: "MERGE_HEAD remains after merge" },
        false,
      );
    }
  } else {
    const squashRes = await runGit(
      ["merge", "--squash", "--no-overwrite-ignore", featureRef],
      repoRoot,
    );
    if (squashRes.exitCode !== 0) {
      const code = (await isConflictFailure(squashRes)) ? "MERGE_CONFLICT" : "MERGE_FAILED";
      await failMerge(
        code,
        `Squash merge of "${featureBranch}" into "${baseBranch}" failed`,
        squashRes,
        true,
      );
    }

    // `git commit` fails when nothing is staged, e.g. a conflict was resolved by keeping
    // the base version or the changes reached the base branch some other way.
    // Submodule ignore settings must not hide a staged gitlink update: treating one as
    // nothing to commit would delete the only branch that holds it.
    const stagedRes = await runGit(
      ["diff", "--cached", "--quiet", "--ignore-submodules=none"],
      repoRoot,
    );
    if (stagedRes.exitCode === 0) {
      alreadyIntegrated = true;
      // Left behind, it would read as a pending squash merge on the next pre-flight.
      rmSync(await resolveGitPath(repoRoot, "SQUASH_MSG"), { force: true });
    } else {
      const commitRes = await runGit(["commit", "-m", message], repoRoot);
      if (commitRes.exitCode !== 0) {
        await failMerge(
          "MERGE_FAILED",
          `Failed to commit squash merge of "${featureBranch}" into "${baseBranch}"`,
          commitRes,
          true,
        );
      }
    }
  }

  const mergeCommit = await getHeadSha(repoRoot);

  let branchDeleted = false;
  let branchDeleteError: string | undefined;
  if (!keepBranch && featureBranch !== baseBranch) {
    const deleteFlag = squash ? "-D" : "-d";
    const deleteRes = await runGit(["branch", deleteFlag, featureBranch], repoRoot);
    if (deleteRes.exitCode === 0) {
      branchDeleted = true;
    } else {
      // The merge has landed; do not turn this into a generic merge failure that
      // hides the merge commit from callers or implies a rollback occurred.
      const detail = (deleteRes.stderr || deleteRes.stdout).trim();
      branchDeleteError = detail
        ? `Failed to delete feature branch "${featureBranch}": ${detail}`
        : `Failed to delete feature branch "${featureBranch}"`;
    }
  }

  return {
    mergeCommit,
    mergeBase: baseHeadBefore,
    branchDeleted,
    ...(branchDeleteError ? { branchDeleteError } : {}),
    ...(alreadyIntegrated ? { alreadyIntegrated } : {}),
  };
}

export interface WorktreeListEntry {
  path: string;
  /** Full ref name (e.g. `refs/heads/main`), or `null` when no branch is checked out. */
  branch: string | null;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

/**
 * Parses `git worktree list --porcelain -z`. NUL-delimited fields avoid Git's
 * C-style path quoting (e.g. for non-ASCII or special characters) so paths are
 * preserved verbatim. Records are separated by an empty field.
 */
function parseWorktreeListPorcelainZ(output: string): WorktreeListEntry[] {
  const entries: WorktreeListEntry[] = [];
  let current: WorktreeListEntry | null = null;

  const flush = () => {
    if (current !== null) {
      entries.push(current);
      current = null;
    }
  };

  for (const token of output.split("\0")) {
    if (token.length === 0) {
      flush();
      continue;
    }
    if (token.startsWith("worktree ")) {
      flush();
      current = {
        path: token.slice("worktree ".length),
        branch: null,
        detached: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (current === null) {
      continue;
    }
    if (token.startsWith("branch ")) {
      current.branch = token.slice("branch ".length);
    } else if (token === "detached") {
      current.detached = true;
    } else if (token === "locked" || token.startsWith("locked ")) {
      current.locked = true;
    } else if (token === "prunable" || token.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  flush();

  return entries;
}

async function removeLinkedWorktreeForCleanup(
  worktreePath: string,
  commandCwd: string,
): Promise<void> {
  let res = await runGit(["worktree", "remove", "--force", "--", worktreePath], commandCwd);
  if (res.exitCode === 0) {
    return;
  }

  // A single `--force` cannot remove a locked worktree. Unlock it and retry so
  // Git removes the registration instead of leaving it behind after a prune.
  const unlockRes = await runGit(["worktree", "unlock", "--", worktreePath], commandCwd);
  if (unlockRes.exitCode === 0) {
    res = await runGit(["worktree", "remove", "--force", "--", worktreePath], commandCwd);
    if (res.exitCode === 0) {
      return;
    }
  }

  // Newer Git accepts `-f -f` to override a lock directly.
  const doubleForceRes = await runGit(
    ["worktree", "remove", "--force", "--force", "--", worktreePath],
    commandCwd,
  );
  if (doubleForceRes.exitCode === 0) {
    return;
  }

  const detail = (
    doubleForceRes.stderr ||
    doubleForceRes.stdout ||
    res.stderr ||
    res.stdout
  ).trim();
  throw new GitError(
    "GIT_COMMAND_FAILED",
    `Failed to remove worktree "${worktreePath}"${detail ? `: ${detail}` : ""}`,
    doubleForceRes,
  );
}

/**
 * Lists all worktrees of the repository containing `repoRoot`. Index 0 is always
 * the primary repository checkout; the remaining entries are linked worktrees.
 */
export async function listGitWorktrees(repoRoot: string): Promise<WorktreeListEntry[]> {
  const res = await execGitOrThrow(
    ["worktree", "list", "--porcelain", "-z"],
    repoRoot,
    "GIT_COMMAND_FAILED",
    "Failed to list worktrees",
  );
  return parseWorktreeListPorcelainZ(res.stdout);
}

/**
 * Resolves `path` against `repoRoot` and follows symlinks. For a path that no
 * longer exists, the nearest existing ancestor is resolved so a deleted worktree
 * still compares equal to the real path git recorded for it.
 */
function canonicalizeWorktreePath(repoRoot: string, path: string): string {
  const absolute = resolve(repoRoot, path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute
      ? absolute
      : join(canonicalizeWorktreePath(repoRoot, parent), basename(absolute));
  }
}

/**
 * Returns `true` only when `resolvedPath` is a linked worktree registered to the
 * repository at `repoRoot`, never the primary checkout or `repoRoot` itself.
 */
export async function isRegisteredLinkedWorktree(
  repoRoot: string,
  resolvedPath: string,
): Promise<boolean> {
  const canonical = (path: string) => canonicalizeWorktreePath(repoRoot, path);
  const dotGitPath = join(resolvedPath, ".git");
  let linkedGitDir: string;
  let backlink: string;
  try {
    // A linked worktree's `.git` is a pointer file; reading a standalone checkout's
    // `.git` directory throws.
    const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitPath, "utf-8"))?.[1];
    if (!pointer) {
      return false;
    }
    linkedGitDir = canonical(resolve(resolvedPath, pointer.trim()));
    backlink = readFileSync(join(linkedGitDir, "gitdir"), "utf-8").trim();
  } catch {
    return false;
  }

  const commonDir = await getGitCommonDir(repoRoot);
  if (commonDir === null || dirname(linkedGitDir) !== canonical(join(commonDir, "worktrees"))) {
    return false;
  }
  if (backlink === "" || canonical(resolve(linkedGitDir, backlink)) !== canonical(dotGitPath)) {
    return false;
  }

  const target = canonical(resolvedPath);
  const linked = (await listGitWorktrees(repoRoot)).slice(1);
  return target !== canonical(repoRoot) && linked.some((entry) => canonical(entry.path) === target);
}

/**
 * Removes the registered linked worktree at `worktreePath`, preferring a clean
 * removal and falling back to forced removal for dirty or locked worktrees.
 * Never removes the primary checkout or an unregistered directory, and never
 * deletes a branch.
 */
export async function removeLinkedWorktreeCleanly(
  repoRoot: string,
  worktreePath: string,
): Promise<void> {
  const worktrees = await listGitWorktrees(repoRoot);
  const primary = worktrees[0];
  const target = canonicalizeWorktreePath(repoRoot, worktreePath);
  const matchesTarget = (entry: WorktreeListEntry) =>
    canonicalizeWorktreePath(repoRoot, entry.path) === target;

  if (primary && matchesTarget(primary)) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `Refusing to remove primary worktree "${worktreePath}"`,
    );
  }
  const entry = worktrees.slice(1).find(matchesTarget);
  if (!entry) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `Refusing to remove "${worktreePath}": not a linked worktree of ${repoRoot}`,
    );
  }

  // `repoRoot` may itself be the linked worktree being removed.
  const commandCwd = primary && existsSync(primary.path) ? primary.path : repoRoot;

  // A missing directory, or one recreated without the worktree's `.git` file, is a
  // stale registration: git refuses to `remove` it, so only its metadata is pruned
  // and whatever is at that path is left alone. Git never reports a locked entry as
  // prunable, hence the explicit `.git` check.
  const stale = entry.prunable || !existsSync(join(entry.path, ".git"));
  if (!stale) {
    const res = await runGit(["worktree", "remove", "--", entry.path], commandCwd);
    if (res.exitCode !== 0) {
      await removeLinkedWorktreeForCleanup(entry.path, commandCwd);
    }
  } else if (entry.locked) {
    // `git worktree prune` skips locked registrations.
    await execGitOrThrow(
      ["worktree", "unlock", "--", entry.path],
      commandCwd,
      "GIT_COMMAND_FAILED",
      `Failed to unlock worktree "${entry.path}"`,
    );
  }

  await execGitOrThrow(
    ["worktree", "prune"],
    commandCwd,
    "GIT_COMMAND_FAILED",
    "Failed to prune worktrees",
  );
}

/**
 * Returns the sorted local branches equal to `prefix` or nested under `prefix/`,
 * so `pato/run-1` never matches `pato/run-10/t1`.
 */
export async function listLocalBranchesByPrefix(
  repoRoot: string,
  prefix: string,
): Promise<string[]> {
  const cleanPrefix = prefix.replace(/\/+$/, "");
  const res = await execGitOrThrow(
    // `lstrip=2` rather than `short`: the latter yields `heads/<name>` when a tag
    // shares the branch's name.
    ["for-each-ref", "--format=%(refname:lstrip=2)", `refs/heads/${cleanPrefix}`],
    repoRoot,
    "GIT_COMMAND_FAILED",
    `Failed to list branches under "${cleanPrefix}"`,
  );
  return res.stdout
    .split("\n")
    .filter((branch) => branch === cleanPrefix || branch.startsWith(`${cleanPrefix}/`))
    .sort();
}

/** Returns `true` when local `branch` is an ancestor of `targetRef`. */
export async function isBranchMerged(
  repoRoot: string,
  branch: string,
  targetRef = "HEAD",
): Promise<boolean> {
  const res = await runGit(
    ["merge-base", "--is-ancestor", `refs/heads/${branch}`, targetRef],
    repoRoot,
  );
  return res.exitCode === 0;
}

/**
 * Deletes a local branch, refusing `main`, `master`, and the checked-out branch.
 * `branch` must be the literal name of an existing local branch: git would expand
 * shorthand such as `@{-1}` to another, possibly protected, branch.
 *
 * Without `force`, the branch must be merged into `HEAD`. `git branch -d` checks
 * the upstream instead when one is configured, so both checks have to pass.
 */
export async function deleteLocalBranch(
  repoRoot: string,
  branch: string,
  options: { force: boolean },
): Promise<void> {
  if (branch === "main" || branch === "master") {
    throw new GitError("GIT_COMMAND_FAILED", `Refusing to delete protected branch "${branch}"`);
  }
  // Exact comparison against listed refs, which also rejects case variants such as
  // `Main` on case-insensitive filesystems.
  const ref = `refs/heads/${branch}`;
  const refsRes = await execGitOrThrow(
    ["for-each-ref", "--format=%(refname)", ref],
    repoRoot,
    "GIT_COMMAND_FAILED",
    `Failed to look up branch "${branch}"`,
  );
  if (!refsRes.stdout.split("\n").includes(ref)) {
    throw new GitError(
      "BRANCH_NOT_FOUND",
      `Refusing to delete "${branch}": not the literal name of a local branch`,
    );
  }
  if ((await getCurrentBranch(repoRoot)) === branch) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `Refusing to delete currently checked-out branch "${branch}"`,
    );
  }
  if (!options.force && !(await isBranchMerged(repoRoot, branch))) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `Refusing to delete branch "${branch}": not merged into HEAD`,
    );
  }
  await execGitOrThrow(
    ["branch", options.force ? "-D" : "-d", "--", branch],
    repoRoot,
    "GIT_COMMAND_FAILED",
    `Failed to delete branch "${branch}"`,
  );
}

function assertRunnerRef(ref: string): void {
  if (!ref.startsWith("refs/pato/") || ref.includes("..")) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `Refusing to use non-runner-owned ref "${ref}": must start with "refs/pato/"`,
    );
  }
}

/** Returns the runner-owned refs matching `prefix`, which must be under `refs/pato/`. */
export async function listRunnerRefsByPrefix(repoRoot: string, prefix: string): Promise<string[]> {
  assertRunnerRef(prefix);
  const res = await execGitOrThrow(
    ["for-each-ref", "--format=%(refname)", prefix],
    repoRoot,
    "GIT_COMMAND_FAILED",
    "Failed to list runner refs",
  );
  return res.stdout.split("\n").filter((ref) => ref.length > 0);
}

/** Deletes one runner-owned ref under `refs/pato/`. */
export async function deleteRunnerRef(repoRoot: string, ref: string): Promise<void> {
  assertRunnerRef(ref);
  await execGitOrThrow(
    // `--no-deref`: a symbolic runner ref must not delete its target branch.
    ["update-ref", "--no-deref", "-d", ref],
    repoRoot,
    "GIT_COMMAND_FAILED",
    `Failed to delete runner ref "${ref}"`,
  );
}

/**
 * Removes linked worktrees checked out on `pato/<runId>/*` branches (never the
 * primary checkout), prunes worktree metadata, and deletes all runner-owned refs
 * under `refs/pato/<runId>` and `refs/heads/pato/<runId>`.
 *
 * All mutating commands run from the primary worktree so `repoRoot` can itself be
 * a linked task worktree that gets removed during cleanup.
 */
export async function cleanupRunRefs(
  repoRoot: string,
  runId: string,
): Promise<CleanupRunRefsResult> {
  const worktrees = await listGitWorktrees(repoRoot);
  const branchPrefix = `refs/heads/pato/${runId}/`;
  // `git worktree list` reports the primary worktree first; never remove it.
  const primaryWorktreePath = worktrees[0]?.path;
  const commandCwd =
    primaryWorktreePath && existsSync(primaryWorktreePath) ? primaryWorktreePath : repoRoot;
  let removedWorktrees = 0;

  for (let i = 1; i < worktrees.length; i += 1) {
    const entry = worktrees[i];
    if (!entry) {
      continue;
    }
    if (!entry.branch?.startsWith(branchPrefix)) {
      continue;
    }

    await removeLinkedWorktreeForCleanup(entry.path, commandCwd);
    removedWorktrees += 1;
  }

  await execGitOrThrow(
    ["worktree", "prune"],
    commandCwd,
    "GIT_COMMAND_FAILED",
    "Failed to prune worktrees",
  );

  const refPrefixes = [`refs/pato/${runId}`, `refs/heads/pato/${runId}`];
  const refsRes = await execGitOrThrow(
    ["for-each-ref", "--format=%(refname)", ...refPrefixes],
    commandCwd,
    "GIT_COMMAND_FAILED",
    "Failed to list runner refs",
  );

  let deletedRefs = 0;
  for (const rawRef of refsRes.stdout.split(/\r?\n/)) {
    const ref = rawRef.trim();
    if (ref.length === 0) {
      continue;
    }
    // `--no-deref` deletes only the listed ref; a symbolic ref in the run namespace
    // must not cause its (possibly unrelated) target branch to be deleted.
    await execGitOrThrow(
      ["update-ref", "--no-deref", "-d", ref],
      commandCwd,
      "GIT_COMMAND_FAILED",
      `Failed to delete runner ref "${ref}"`,
    );
    deletedRefs += 1;
  }

  return { removedWorktrees, deletedRefs };
}

/**
 * Copies the real index of `worktreePath` to `targetPath`. The copy's mtime is rounded
 * down to the second so git's "racily clean" check still re-hashes files modified
 * around the time the original index was written.
 */
async function copyWorktreeIndex(worktreePath: string, targetPath: string): Promise<void> {
  const res = await execGitOrThrow(
    ["rev-parse", "--git-path", "index"],
    worktreePath,
    "GIT_COMMAND_FAILED",
    `Failed to locate the index of worktree "${worktreePath}"`,
  );
  const indexPath = resolve(worktreePath, res.stdout.trim());
  // A missing index means nothing is tracked; git then starts from an empty one.
  if (!existsSync(indexPath)) {
    return;
  }

  const mtimeSeconds = Math.floor(statSync(indexPath).mtimeMs / 1000);
  copyFileSync(indexPath, targetPath);
  utimesSync(targetPath, mtimeSeconds, mtimeSeconds);
}

/**
 * Clears `assume-unchanged` flags in the index selected by `indexEnv`, so `git add`
 * compares those files with the working tree instead of keeping their old blobs.
 */
async function clearAssumeUnchanged(
  worktreePath: string,
  indexEnv: Record<string, string>,
  context: string,
): Promise<void> {
  const res = await execGitOrThrow(
    // `:/` covers the whole worktree; `-v` lowercases the tag of flagged entries.
    ["ls-files", "-v", "-z", "--", ":/"],
    worktreePath,
    "GIT_COMMAND_FAILED",
    context,
    indexEnv,
  );
  const paths = res.stdout
    .split("\0")
    .filter((entry) => /^[a-z] /.test(entry))
    .map((entry) => entry.slice(2));

  // Batched to stay below the OS argument length limit.
  for (let i = 0; i < paths.length; i += 100) {
    await execGitOrThrow(
      ["update-index", "--no-assume-unchanged", "--", ...paths.slice(i, i + 100)],
      worktreePath,
      "GIT_COMMAND_FAILED",
      context,
      indexEnv,
    );
  }
}

/**
 * Captures the current working-tree state of `worktreePath` (committed, staged,
 * unstaged, deleted, and untracked non-ignored files) as a commit on top of `HEAD`
 * and returns its SHA. A temporary index is used, so the worktree's `HEAD`, real
 * index, and files are left untouched.
 */
export async function createReviewSnapshot(options: CreateReviewSnapshotOptions): Promise<string> {
  const { worktreePath, snapshotRef } = options;

  if (snapshotRef !== undefined && !snapshotRef.startsWith("refs/pato/")) {
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `Refusing to use non-runner-owned snapshotRef "${snapshotRef}": must start with "refs/pato/"`,
    );
  }

  const headSha = await getHeadSha(worktreePath);
  // Not pre-created: git rejects an empty file as an index.
  const tmpIndexPath = join(tmpdir(), `pato-review-index-${randomUUID()}`);
  const indexEnv = { GIT_INDEX_FILE: tmpIndexPath };
  const context = `Failed to snapshot worktree "${worktreePath}"`;

  let treeSha: string;
  try {
    // Seed from the real index, not HEAD, so staged tracking changes (`git rm --cached`,
    // `git add -f` of ignored files) are honored.
    await copyWorktreeIndex(worktreePath, tmpIndexPath);
    await clearAssumeUnchanged(worktreePath, indexEnv, context);
    await execGitOrThrow(
      // `core.ignoreStat` would set `assume-unchanged` again.
      ["-c", "core.ignoreStat=false", "add", "-A"],
      worktreePath,
      "GIT_COMMAND_FAILED",
      context,
      indexEnv,
    );
    const treeRes = await execGitOrThrow(
      ["write-tree"],
      worktreePath,
      "GIT_COMMAND_FAILED",
      context,
      indexEnv,
    );
    treeSha = treeRes.stdout.trim();
  } finally {
    rmSync(tmpIndexPath, { force: true });
    rmSync(`${tmpIndexPath}.lock`, { force: true });
  }

  const commitRes = await execGitOrThrow(
    ["commit-tree", treeSha, "-p", headSha, "-m", "pato review snapshot"],
    worktreePath,
    "GIT_COMMAND_FAILED",
    context,
    {
      GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "pato",
      GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "pato@localhost",
      GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "pato",
      GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "pato@localhost",
    },
  );
  const commitSha = commitRes.stdout.trim();

  if (snapshotRef !== undefined) {
    await execGitOrThrow(
      // `--no-deref`: a symbolic snapshotRef must never advance its target branch.
      ["update-ref", "--no-deref", snapshotRef, commitSha],
      worktreePath,
      "GIT_COMMAND_FAILED",
      `Failed to anchor review snapshot at "${snapshotRef}"`,
    );
  }

  return commitSha;
}

/** Returns `true` when `ref` resolves to a tree that exists in the repository at `cwd`. */
export async function isGitRefAvailable(cwd: string, ref: string): Promise<boolean> {
  const res = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{tree}`], cwd);
  return res.exitCode === 0;
}

/**
 * Returns the diff between a previously reviewed snapshot and the current one.
 * Reports `available: false` (so callers can fall back to the full diff) when the
 * base changed or either ref cannot be resolved.
 */
export async function getDeltaDiff(options: GetDeltaDiffOptions): Promise<DeltaDiffResult> {
  const { worktreePath, previousRef, currentRef, previousBaseRef, currentBaseRef } = options;
  const unavailable = (fallbackReason: string): DeltaDiffResult => ({
    available: false,
    diff: "",
    fallbackReason,
  });

  if (previousBaseRef && currentBaseRef && previousBaseRef !== currentBaseRef) {
    return unavailable(
      `Base changed from ${previousBaseRef} to ${currentBaseRef} (rebase detected)`,
    );
  }

  if (!(await isGitRefAvailable(worktreePath, previousRef))) {
    return unavailable(`Previous review ref "${previousRef}" is not available`);
  }

  if (currentRef !== undefined && !(await isGitRefAvailable(worktreePath, currentRef))) {
    return unavailable(`Current review ref "${currentRef}" is not available`);
  }
  const targetRef = currentRef ?? (await createReviewSnapshot({ worktreePath }));

  const res = await runGit(["diff", "--no-color", previousRef, targetRef], worktreePath);
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    return unavailable(`git diff failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`);
  }

  return { available: true, diff: res.stdout };
}

/** Deletes the refs under `refs/pato/<runId>` named `prefix` plus an attempt number. */
async function deleteAttemptRefs(repoRoot: string, runId: string, prefix: string): Promise<number> {
  const refsRes = await execGitOrThrow(
    ["for-each-ref", "--format=%(refname)", `refs/pato/${runId}`],
    repoRoot,
    "GIT_COMMAND_FAILED",
    "Failed to list review refs",
  );

  let deletedRefs = 0;
  for (const ref of refsRes.stdout.split(/\r?\n/)) {
    // Require a bare attempt number so task "t1" never matches refs of task "t1-2".
    if (!ref.startsWith(prefix) || !/^\d+$/.test(ref.slice(prefix.length))) {
      continue;
    }
    await execGitOrThrow(
      ["update-ref", "--no-deref", "-d", ref],
      repoRoot,
      "GIT_COMMAND_FAILED",
      `Failed to delete review ref "${ref}"`,
    );
    deletedRefs += 1;
  }

  return deletedRefs;
}

/** Deletes the review snapshot refs of one task and returns how many were removed. */
export async function deleteTaskReviewRefs(
  repoRoot: string,
  runId: string,
  taskId: string,
): Promise<number> {
  return deleteAttemptRefs(repoRoot, runId, `refs/pato/${runId}/review-${taskId}-`);
}

/** Deletes the E2E review snapshot refs of one repo and returns how many were removed. */
export async function deleteE2eReviewRefs(
  repoRoot: string,
  runId: string,
  repoKey: string,
): Promise<number> {
  return deleteAttemptRefs(repoRoot, runId, `refs/pato/${runId}/e2e-review-${repoKey}-`);
}
