import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type GitErrorCode =
  | "GIT_COMMAND_FAILED"
  | "SETUP_COMMAND_FAILED"
  | "REBASE_CONFLICT"
  | "MERGE_FAILED"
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
