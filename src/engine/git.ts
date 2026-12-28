import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type GitErrorCode =
  | "GIT_COMMAND_FAILED"
  | "SETUP_COMMAND_FAILED"
  | "REBASE_CONFLICT"
  | "MERGE_FAILED"
  | "MERGE_CONFLICT"
  | "DIRTY_WORKING_TREE"
  | "BRANCH_NOT_FOUND";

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
  branchDeleted: boolean;
  /**
   * Set when the merge succeeded but the feature branch could not be deleted
   * (for example, because it is checked out in another worktree). Callers
   * should surface this rather than treating the merge itself as failed.
   */
  branchDeleteError?: string;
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
   * Runner-owned task branch (e.g. `loom/<runId>/<taskId>`) to delete when
   * `removeAfterMerge` is true. Omit when merging from a detached HEAD or
   * runner-owned ref (`mergeRef`) so no `refs/heads/*` branch is deleted.
   */
  taskBranch?: string;
  /**
   * Optional runner-owned ref under `refs/loom/` (e.g. `refs/loom/<runId>/<taskId>`)
   * used to anchor and merge the resulting commit without touching user branches.
   */
  mergeRef?: string;
  featureBranch: string;
  mergeLock: MergeLock;
  /** Remove worktree and delete temporary task branch / merge ref after merging (default: true). */
  removeAfterMerge?: boolean;
}

export interface MergeResult {
  commitSha: string;
  rebased: boolean;
}

export async function runGit(args: string[], cwd: string): Promise<CommandResult> {
  const proc = Bun.spawn(["git", ...args], {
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
): Promise<CommandResult> {
  const res = await runGit(args, cwd);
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
  return `loom/${runId}/${taskId}`;
}

export function getTaskMergeRefName(runId: string, taskId: string): string {
  return `refs/loom/${runId}/${taskId}`;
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
 * Ensures `featureBranch` exists in `repoRoot`, creating it from `baseBranch` if absent.
 */
export async function ensureFeatureBranch(
  repoRoot: string,
  featureBranch: string,
  baseBranch: string,
): Promise<void> {
  if (await branchExists(repoRoot, featureBranch)) {
    return;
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
    ["branch", featureBranch, baseBranch],
    repoRoot,
    "GIT_COMMAND_FAILED",
    `Failed to create feature branch "${featureBranch}" from "${baseBranch}"`,
  );
}

/**
 * Creates a task worktree at `<worktreeRoot>/<runId>-<taskId>` checked out on a dedicated
 * task branch starting from `featureBranch`, then executes any `worktreeSetup` commands.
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
  } = options;

  if (!(await branchExists(repoRoot, featureBranch))) {
    throw new GitError(
      "BRANCH_NOT_FOUND",
      `Feature branch "${featureBranch}" does not exist in ${repoRoot}`,
    );
  }

  const worktreePath = getWorktreePath(resolve(repoRoot, worktreeRoot), runId, taskId);
  const branch = getTaskBranchName(runId, taskId);

  if (force) {
    await removeWorktree({ repoRoot, worktreePath, branch });
  }

  mkdirSync(dirname(worktreePath), { recursive: true });

  await execGitOrThrow(
    ["worktree", "add", "-b", branch, worktreePath, featureBranch],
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

  const removeRes = await runGit(
    ["worktree", "remove", "--force", resolvedWorktreePath],
    repoRoot,
  );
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
export async function getChangedFiles(
  worktreePath: string,
  baseRef = "HEAD",
): Promise<string[]> {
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

  const statRes = await runGit(
    ["show", "--stat", "--format=", "--no-color", commitSha],
    repoRoot,
  );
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
      patchRaw.length > 0 && remaining > 0
        ? patchRaw.slice(0, remaining).trimEnd()
        : "";

    const content = patchPart.length > 0
      ? `${statPart}${sep}${patchPart}`
      : statPart;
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
export async function commitWorktreeChanges(
  options: CommitWorktreeOptions,
): Promise<CommitResult> {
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
 * detached-HEAD / runner-owned ref merges (`mergeRef` under `refs/loom/`), never
 * rebasing or deleting a non-runner-owned branch. On rebase conflict, aborts the
 * rebase, leaves the worktree intact, releases the lock, and throws
 * `GitError("REBASE_CONFLICT")`.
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
  } = options;

  if (mergeRef !== undefined && !mergeRef.startsWith("refs/loom/")) {
    throw new GitError(
      "MERGE_FAILED",
      `Refusing to use non-runner-owned mergeRef "${mergeRef}": must start with "refs/loom/"`,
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
        const branchToDelete =
          taskBranch && currentBranch === taskBranch ? taskBranch : undefined;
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
export async function checkMergePreflight(
  options: MergePreflightOptions,
): Promise<void> {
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
      issues.push(
        `HEAD is ${headAfter ?? "<unreadable>"} instead of pre-merge ${baseHeadBefore}`,
      );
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
    throw new GitError(
      code,
      `${summary}${detail ? `: ${detail}` : ""}${rollbackNote}`,
      res,
    );
  };

  const isConflictFailure = async (res: CommandResult): Promise<boolean> => {
    if (looksLikeConflict(res)) {
      return true;
    }
    const unmergedRes = await runGit(["ls-files", "-u"], repoRoot).catch(() => null);
    return Boolean(unmergedRes && unmergedRes.stdout.trim().length > 0);
  };

  if (!squash) {
    const mergeRes = await runGit(
      [
        "merge",
        "--no-ff",
        "--commit",
        "--no-overwrite-ignore",
        featureRef,
        "-m",
        message,
      ],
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

  return branchDeleteError
    ? { mergeCommit, branchDeleted, branchDeleteError }
    : { mergeCommit, branchDeleted };
}

interface WorktreeListEntry {
  path: string;
  branch: string | null;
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
      current = { path: token.slice("worktree ".length), branch: null };
      continue;
    }
    if (current === null) {
      continue;
    }
    if (token.startsWith("branch ")) {
      current.branch = token.slice("branch ".length);
    }
  }
  flush();

  return entries;
}

async function removeLinkedWorktreeForCleanup(
  worktreePath: string,
  commandCwd: string,
): Promise<void> {
  let res = await runGit(
    ["worktree", "remove", "--force", "--", worktreePath],
    commandCwd,
  );
  if (res.exitCode === 0) {
    return;
  }

  // A single `--force` cannot remove a locked worktree. Unlock it and retry so
  // Git removes the registration instead of leaving it behind after a prune.
  const unlockRes = await runGit(
    ["worktree", "unlock", "--", worktreePath],
    commandCwd,
  );
  if (unlockRes.exitCode === 0) {
    res = await runGit(
      ["worktree", "remove", "--force", "--", worktreePath],
      commandCwd,
    );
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

  const detail = (doubleForceRes.stderr || doubleForceRes.stdout || res.stderr || res.stdout).trim();
  throw new GitError(
    "GIT_COMMAND_FAILED",
    `Failed to remove worktree "${worktreePath}"${detail ? `: ${detail}` : ""}`,
    doubleForceRes,
  );
}

/**
 * Removes linked worktrees checked out on `loom/<runId>/*` branches (never the
 * primary checkout), prunes worktree metadata, and deletes all runner-owned refs
 * under `refs/loom/<runId>` and `refs/heads/loom/<runId>`.
 *
 * All mutating commands run from the primary worktree so `repoRoot` can itself be
 * a linked task worktree that gets removed during cleanup.
 */
export async function cleanupRunRefs(
  repoRoot: string,
  runId: string,
): Promise<CleanupRunRefsResult> {
  const worktreeListRes = await execGitOrThrow(
    ["worktree", "list", "--porcelain", "-z"],
    repoRoot,
    "GIT_COMMAND_FAILED",
    "Failed to list worktrees",
  );

  const worktrees = parseWorktreeListPorcelainZ(worktreeListRes.stdout);
  const branchPrefix = `refs/heads/loom/${runId}/`;
  // `git worktree list` reports the primary worktree first; never remove it.
  const primaryWorktreePath = worktrees[0]?.path;
  const commandCwd =
    primaryWorktreePath && existsSync(primaryWorktreePath)
      ? primaryWorktreePath
      : repoRoot;
  let removedWorktrees = 0;

  for (let i = 1; i < worktrees.length; i += 1) {
    const entry = worktrees[i];
    if (!entry) {
      continue;
    }
    if (!entry.branch || !entry.branch.startsWith(branchPrefix)) {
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

  const refPrefixes = [`refs/loom/${runId}`, `refs/heads/loom/${runId}`];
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
