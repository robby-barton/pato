import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { type CliConfigOverrides, resolveRepoConfig } from "../config.ts";
import { loadContextFiles, truncatePromptContext } from "../prompts.ts";
import type { PatoConfig, RepoTarget, TasksFile } from "../schemas.ts";
import type { AdapterRegistry } from "./adapters/index.ts";
import {
  DEFAULT_MAX_CONFLICT_ATTEMPTS,
  getConflictedFiles,
  isGitOperationInProgress,
  resolveConflictsWithAgent,
  type SyncStrategy,
} from "./conflict-resolver.ts";
import { formatGateFailures, matchGates, runCommands } from "./gates.ts";
import {
  branchExists,
  ensureBranchUpToDateWithRemote,
  getGitCommonDir,
  getHeadSha,
  listGitWorktrees,
  removeWorktree,
  runGit,
  runShellCommand,
} from "./git.ts";

export type RepoSyncStatus = "up_to_date" | "synced" | "resolved" | "conflict" | "failed";

export interface SyncGateCommandSummary {
  command: string;
  exitCode: number;
  passed: boolean;
  durationMs: number;
  timedOut: boolean;
}

export interface SyncGateSummary {
  ran: boolean;
  skipped: boolean;
  passed: boolean;
  commands: SyncGateCommandSummary[];
}

export interface RepoSyncTarget {
  alias: string;
  repo: RepoTarget;
}

export interface RepoSyncResult {
  alias: string;
  path: string;
  baseBranch: string;
  featureBranch: string;
  strategy: SyncStrategy;
  status: RepoSyncStatus;
  dryRun: boolean;
  previousSha: string | null;
  newSha: string | null;
  conflictedFiles: string[];
  resolvedFiles: string[];
  gates: SyncGateSummary;
  logPaths: string[];
  error?: string;
}

export interface SyncRunOptions {
  runId: string;
  runDir: string;
  targets: RepoSyncTarget[];
  strategy?: SyncStrategy;
  resolveConflicts?: boolean;
  runGates?: boolean;
  dryRun?: boolean;
  /**
   * Fast-forward each base branch from its remote before syncing. Defaults to true;
   * ignored in a dry run, which never fetches or moves refs.
   */
  syncRemote?: boolean;
  maxConflictAttempts?: number;
  baseConfig: PatoConfig;
  gatesConfigPath?: string;
  cliOverrides?: CliConfigOverrides;
  adapters: AdapterRegistry;
  specContent?: string | null;
  tasksFile?: (Pick<TasksFile, "tasks"> & Partial<Pick<TasksFile, "repos">>) | null;
  /**
   * Whether the run has several repos, even when `targets` is filtered to one.
   * Multi-repo runs never apply `gatesConfigPath` or inherit the base config's
   * gates. Inferred from `tasksFile` when omitted.
   */
  isMultiRepo?: boolean;
  rollbackAllOnFailure?: boolean;
  warn?: (message: string) => void;
}

export interface SyncRunResult {
  runId: string;
  strategy: SyncStrategy;
  dryRun: boolean;
  ok: boolean;
  repos: RepoSyncResult[];
  syncLogPath: string | null;
}

export type SyncRepoOptions = Omit<SyncRunOptions, "targets" | "rollbackAllOnFailure"> & {
  target: RepoSyncTarget;
};

const MAX_SPEC_SUMMARY_CHARS = 1_500;
const MAX_ERROR_DETAIL_CHARS = 4_000;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function gitDetail(res: { stdout: string; stderr: string }): string {
  const detail = [res.stderr.trim(), res.stdout.trim()]
    .filter((part) => part.length > 0)
    .join("\n");
  return truncatePromptContext(detail, MAX_ERROR_DETAIL_CHARS, { label: "git output" }).text;
}

function shortSha(sha: string | null): string {
  return sha === null ? "-" : sha.slice(0, 7);
}

function skippedGates(): SyncGateSummary {
  return { ran: false, skipped: true, passed: true, commands: [] };
}

function isFailure(result: RepoSyncResult): boolean {
  return result.status === "failed" || result.status === "conflict";
}

/**
 * Returns true when `baseBranch` is already contained in `featureBranch`.
 */
export async function isBranchUpToDate(
  repoRoot: string,
  baseBranch: string,
  featureBranch: string,
): Promise<boolean> {
  const res = await runGit(
    ["merge-base", "--is-ancestor", `refs/heads/${baseBranch}`, `refs/heads/${featureBranch}`],
    repoRoot,
  );
  return res.exitCode === 0;
}

interface BranchUse {
  /** Worktree that currently owns the branch. */
  path: string;
  rebasing: boolean;
}

/** Files in a worktree's git dir naming the refs an in-progress rebase will rewrite. */
const REBASE_REF_FILES = [
  "rebase-merge/head-name",
  "rebase-merge/update-refs",
  "rebase-apply/head-name",
];

function readLinesIfPresent(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf-8").split("\n") : [];
}

/**
 * Returns the worktree that has `branch` checked out, or is rebasing it: a paused
 * rebase detaches HEAD, so `git worktree list` no longer names the branch.
 */
async function findBranchUse(repoRoot: string, branch: string): Promise<BranchUse | null> {
  const ref = `refs/heads/${branch}`;
  const worktrees = await listGitWorktrees(repoRoot);
  const checkout = worktrees.find((entry) => entry.branch === ref);
  if (checkout !== undefined) {
    return { path: checkout.path, rebasing: false };
  }

  const commonDir = await getGitCommonDir(repoRoot);
  if (commonDir === null) {
    throw new Error(`Failed to locate the git directory of ${repoRoot}`);
  }
  const linkedDir = join(commonDir, "worktrees");
  const linkedGitDirs = existsSync(linkedDir)
    ? readdirSync(linkedDir).map((name) => join(linkedDir, name))
    : [];
  for (const gitDir of [commonDir, ...linkedGitDirs]) {
    if (!REBASE_REF_FILES.some((file) => readLinesIfPresent(join(gitDir, file)).includes(ref))) {
      continue;
    }
    if (gitDir === commonDir) {
      return { path: worktrees[0]?.path ?? repoRoot, rebasing: true };
    }
    // A linked worktree's `gitdir` file points at the `.git` file inside it.
    const dotGit = readLinesIfPresent(join(gitDir, "gitdir"))[0];
    return { path: dotGit ? dirname(resolve(gitDir, dotGit)) : gitDir, rebasing: true };
  }
  return null;
}

function branchInUseError(featureBranch: string, use: BranchUse): string {
  if (use.rebasing) {
    return (
      `Feature branch "${featureBranch}" is being rebased at ${use.path}; refusing to update it. ` +
      `Finish ("git rebase --continue") or abort ("git rebase --abort") that rebase and retry.`
    );
  }
  return (
    `Feature branch "${featureBranch}" is checked out at ${use.path}; refusing to update it. ` +
    `Switch that checkout to another branch (or remove the worktree; "git worktree prune" clears stale entries) and retry.`
  );
}

async function addSyncWorktree(
  repoRoot: string,
  worktreePath: string,
  featureBranch: string,
): Promise<void> {
  mkdirSync(dirname(worktreePath), { recursive: true });
  const res = await runGit(
    ["worktree", "add", "--detach", worktreePath, `refs/heads/${featureBranch}`],
    repoRoot,
  );
  if (res.exitCode !== 0) {
    throw new Error(`Failed to create temporary sync worktree: ${gitDetail(res)}`);
  }
}

/**
 * Aborts any unfinished git operation and removes the temporary worktree. Returns
 * an error message when the directory or its registration could not be removed.
 */
async function removeSyncWorktree(
  repoRoot: string,
  worktreePath: string,
  warn: ((message: string) => void) | undefined,
): Promise<string | null> {
  try {
    // Without its `.git` file, git commands here could reach an enclosing checkout.
    if (existsSync(join(worktreePath, ".git"))) {
      for (const operation of ["rebase", "merge"] as const) {
        if (await isGitOperationInProgress(worktreePath, operation)) {
          await runGit([operation, "--abort"], worktreePath);
        }
      }
    }
  } catch (err) {
    warn?.(`Failed to abort git operation in ${worktreePath}: ${errorMessage(err)}`);
  }

  let detail = "";
  try {
    await removeWorktree({ repoRoot, worktreePath });
  } catch (err) {
    detail = errorMessage(err);
  }
  // `removeWorktree` ignores some git failures, so verify the outcome.
  try {
    const registered = (await listGitWorktrees(repoRoot)).some(
      (entry) => basename(entry.path) === basename(worktreePath),
    );
    if (!registered && !existsSync(worktreePath)) {
      return null;
    }
  } catch (err) {
    detail ||= errorMessage(err);
  }

  const message =
    `Failed to remove temporary sync worktree ${worktreePath}${detail ? `: ${detail}` : ""}. ` +
    `Remove it manually, then run "git worktree prune" in ${repoRoot}.`;
  warn?.(message);
  return message;
}

/** Starts the rebase or merge of the base branch into the detached worktree. */
async function startSync(
  worktreePath: string,
  strategy: SyncStrategy,
  baseBranch: string,
  featureBranch: string,
  dryRun: boolean,
) {
  const baseRef = `refs/heads/${baseBranch}`;
  // `rebase.updateRefs` would move branches behind our back (breaking dry-run and
  // rollback), and rerere could stage resolutions that nothing has verified.
  const config = ["-c", "rebase.updateRefs=false", "-c", "rerere.enabled=false"];
  if (strategy === "rebase") {
    return await runGit([...config, "rebase", baseRef], worktreePath);
  }
  const mergeArgs = dryRun
    ? ["merge", "--no-commit", "--no-ff", baseRef]
    : ["merge", "--no-ff", "--no-edit", "-m", `Sync ${featureBranch} with ${baseBranch}`, baseRef];
  return await runGit([...config, ...mergeArgs], worktreePath);
}

/**
 * Runs the deterministic gates matching the synced changes. Returns an error
 * message when setup or any gate fails.
 */
async function verifyGates(
  worktreePath: string,
  repoConfig: PatoConfig,
  result: RepoSyncResult,
): Promise<string | null> {
  const diff = await runGit(
    ["diff", "--name-only", "--no-renames", "-z", `refs/heads/${result.baseBranch}...HEAD`],
    worktreePath,
  );
  if (diff.exitCode !== 0) {
    result.gates = { ran: false, skipped: false, passed: false, commands: [] };
    return `Failed to list changed files for gate verification: ${gitDetail(diff)}`;
  }
  const changedFiles = [
    ...new Set([...diff.stdout.split("\0").filter(Boolean), ...result.resolvedFiles]),
  ];

  const commands = [
    ...new Set([...matchGates(changedFiles, repoConfig.gates).commands, ...repoConfig.e2e_gates]),
  ];
  if (commands.length === 0) {
    return null;
  }

  for (const command of repoConfig.worktree_setup) {
    const setup = await runShellCommand(command, worktreePath);
    if (setup.exitCode !== 0) {
      result.gates = { ran: false, skipped: false, passed: false, commands: [] };
      return `worktree_setup command "${command}" failed (exit ${setup.exitCode}): ${gitDetail(setup)}`;
    }
  }

  const run = await runCommands(commands, { cwd: worktreePath });
  result.gates = {
    ran: true,
    skipped: false,
    passed: run.passed,
    commands: run.results.map(({ command, exitCode, passed, durationMs, timedOut }) => ({
      command,
      exitCode,
      passed,
      durationMs,
      timedOut,
    })),
  };
  return run.passed ? null : `Post-sync gates failed:\n${formatGateFailures(run)}`;
}

function isMultiRepoRun(options: SyncRepoOptions): boolean {
  if (options.isMultiRepo !== undefined) {
    return options.isMultiRepo;
  }
  const repoCount = Object.keys(options.tasksFile?.repos ?? {}).length;
  if (repoCount > 0) {
    return repoCount > 1;
  }
  // Without repo metadata, only tasks naming other repos reveal a multi-repo run.
  const aliases = new Set([options.target.alias]);
  for (const task of options.tasksFile?.tasks ?? []) {
    aliases.add(task.repo ?? "default");
  }
  return aliases.size > 1;
}

/** A verified commit that is ready to become the feature branch head. */
interface SyncCandidate {
  sha: string;
  status: "synced" | "resolved";
}

/**
 * Rebases or merges inside the temporary worktree, resolves conflicts, and runs
 * the gates. Returns the commit to publish, or null after recording on `result`
 * why there is none. Never updates the feature branch.
 */
async function buildCandidate(
  options: SyncRepoOptions,
  result: RepoSyncResult,
  repoConfig: PatoConfig,
  worktreePath: string,
): Promise<SyncCandidate | null> {
  const { runId, runDir, target, adapters } = options;
  const { alias, repo } = target;
  const { strategy, dryRun } = result;
  const { base_branch: baseBranch, feature_branch: featureBranch } = repo;

  await addSyncWorktree(repo.path, worktreePath, featureBranch);

  const sync = await startSync(worktreePath, strategy, baseBranch, featureBranch, dryRun);
  let resolved = false;

  if (sync.exitCode !== 0) {
    const conflictedFiles = await getConflictedFiles(worktreePath);
    if (conflictedFiles.length === 0) {
      result.error = `git ${strategy} of "${baseBranch}" failed (exit ${sync.exitCode}): ${gitDetail(sync)}`;
      return null;
    }
    result.conflictedFiles = conflictedFiles;

    if (dryRun) {
      result.status = "conflict";
      return null;
    }
    if (options.resolveConflicts === false) {
      result.status = "conflict";
      result.error =
        `${strategy === "rebase" ? "Rebasing" : "Merging"} "${featureBranch}" with "${baseBranch}" conflicts in: ${conflictedFiles.join(", ")}. ` +
        `The branch was left unchanged; resolve manually or re-run with conflict resolution enabled.`;
      return null;
    }

    const spec = options.specContent?.trim();
    const taskSummaries = (options.tasksFile?.tasks ?? [])
      .filter((task) => (task.repo ?? "default") === alias)
      .map((task) => ({ id: task.id, title: task.title }));

    const resolution = await resolveConflictsWithAgent({
      worktreePath,
      strategy,
      context: {
        runId,
        repoAlias: alias,
        baseBranch,
        featureBranch,
        ...(spec
          ? {
              specSummary: truncatePromptContext(spec, MAX_SPEC_SUMMARY_CHARS, {
                label: "specification",
              }).text,
            }
          : {}),
        taskSummaries,
      },
      roleConfig: repoConfig.roles.builder,
      adapters,
      logsDir: join(runDir, "logs"),
      maxAttempts: options.maxConflictAttempts ?? DEFAULT_MAX_CONFLICT_ATTEMPTS,
      contextFiles: loadContextFiles(worktreePath, repoConfig.defaults.context_files),
    });
    result.resolvedFiles = resolution.resolvedFiles;
    result.logPaths = resolution.logPaths;
    if (!resolution.resolved) {
      result.error = resolution.error ?? "Conflict resolution failed.";
      return null;
    }
    resolved = true;

    // Gates must verify exactly what will be published, not the agent's leftovers.
    for (const args of [
      ["reset", "--hard", "--quiet"],
      ["clean", "-fd", "--quiet"],
    ]) {
      const cleanup = await runGit(args, worktreePath);
      if (cleanup.exitCode !== 0) {
        result.error = `Failed to clean the sync worktree: ${gitDetail(cleanup)}`;
        return null;
      }
    }
  } else if (dryRun) {
    result.status = "synced";
    return null;
  }

  if (options.runGates !== false) {
    const gateError = await verifyGates(worktreePath, repoConfig, result);
    if (gateError !== null) {
      result.error = gateError;
      return null;
    }
  }

  return { sha: await getHeadSha(worktreePath), status: resolved ? "resolved" : "synced" };
}

/** Atomically moves the feature branch to the verified commit, if it is safe to. */
async function publishCandidate(
  repoRoot: string,
  candidate: SyncCandidate,
  previousSha: string,
  result: RepoSyncResult,
): Promise<void> {
  const { featureBranch, strategy } = result;
  const featureRef = `refs/heads/${featureBranch}`;
  // Re-check: resolution and gates can take long enough for the user to start using it.
  const use = await findBranchUse(repoRoot, featureBranch);
  if (use !== null) {
    result.error = branchInUseError(featureBranch, use);
    return;
  }
  const update = await runGit(
    ["update-ref", "-m", `pato sync: ${strategy}`, featureRef, candidate.sha, previousSha],
    repoRoot,
  );
  if (update.exitCode !== 0) {
    result.error = `Failed to update "${featureRef}" (it may have moved during the sync): ${gitDetail(update)}`;
    return;
  }
  result.newSha = candidate.sha;
  result.status = candidate.status;
}

/** Performs the sync, recording the outcome on `result`. */
async function performSync(options: SyncRepoOptions, result: RepoSyncResult): Promise<void> {
  const { runId, target, warn } = options;
  const { alias, repo } = target;
  const { dryRun } = result;
  const { base_branch: baseBranch, feature_branch: featureBranch } = repo;
  const featureRef = `refs/heads/${featureBranch}`;

  for (const [label, branch] of [
    ["Base", baseBranch],
    ["Feature", featureBranch],
  ] as const) {
    if (!(await branchExists(repo.path, branch))) {
      result.error = `${label} branch "${branch}" does not exist in ${repo.path}`;
      return;
    }
  }

  const head = await runGit(["rev-parse", featureRef], repo.path);
  if (head.exitCode !== 0) {
    result.error = `Failed to resolve "${featureRef}" in ${repo.path}: ${gitDetail(head)}`;
    return;
  }
  const previousSha = head.stdout.trim();
  result.previousSha = previousSha;

  if (!dryRun && options.syncRemote !== false) {
    await ensureBranchUpToDateWithRemote(repo.path, baseBranch);
  }

  if (await isBranchUpToDate(repo.path, baseBranch, featureBranch)) {
    result.status = "up_to_date";
    result.newSha = previousSha;
    return;
  }

  if (!dryRun) {
    const use = await findBranchUse(repo.path, featureBranch);
    if (use !== null) {
      result.error = branchInUseError(featureBranch, use);
      return;
    }
  }

  const isSingleRepo = !isMultiRepoRun(options);
  const repoConfig = resolveRepoConfig(options.baseConfig, repo.path, {
    gatesConfigPath: isSingleRepo ? options.gatesConfigPath : undefined,
    cliOverrides: options.cliOverrides,
    inheritBaseGatesIfMissing: isSingleRepo,
    warn,
  });

  const sanitizedAlias = alias.replace(/[^A-Za-z0-9_-]+/g, "-") || "repo";
  const worktreePath = resolve(
    repo.path,
    repoConfig.engine.worktree_root,
    `sync-${runId}-${sanitizedAlias}-${randomUUID().slice(0, 8)}`,
  );

  let candidate: SyncCandidate | null = null;
  try {
    candidate = await buildCandidate(options, result, repoConfig, worktreePath);
  } catch (err) {
    result.status = "failed";
    result.error = errorMessage(err);
  }

  // Clean up before publishing so a branch never advances while leftovers remain.
  const cleanupError = await removeSyncWorktree(repo.path, worktreePath, warn);
  if (cleanupError !== null) {
    result.status = "failed";
    result.error = result.error ? `${result.error}\n${cleanupError}` : cleanupError;
    return;
  }
  if (candidate !== null) {
    await publishCandidate(repo.path, candidate, previousSha, result);
  }
}

/**
 * Syncs one repository's feature branch with its base branch inside an isolated
 * temporary worktree. Never throws: failures are reported on the result.
 */
export async function syncRepo(options: SyncRepoOptions): Promise<RepoSyncResult> {
  const { alias, repo } = options.target;
  const result: RepoSyncResult = {
    alias,
    path: repo.path,
    baseBranch: repo.base_branch,
    featureBranch: repo.feature_branch,
    strategy: options.strategy ?? "rebase",
    status: "failed",
    dryRun: options.dryRun ?? false,
    previousSha: null,
    newSha: null,
    conflictedFiles: [],
    resolvedFiles: [],
    gates: skippedGates(),
    logPaths: [],
  };
  try {
    await performSync(options, result);
  } catch (err) {
    result.status = "failed";
    result.error = errorMessage(err);
  }
  return result;
}

/** Restores the pre-sync ref of an already updated repository. */
async function rollbackRepo(
  result: RepoSyncResult,
  failedAlias: string,
  warn: ((message: string) => void) | undefined,
): Promise<void> {
  const { previousSha, newSha, featureBranch, path } = result;
  if (
    (result.status !== "synced" && result.status !== "resolved") ||
    previousSha === null ||
    newSha === null
  ) {
    return;
  }

  result.status = "failed";
  const reason = `repo "${failedAlias}" failed to sync`;
  try {
    // Moving a branch that is in use would leave its index and working tree behind.
    const use = await findBranchUse(path, featureBranch);
    if (use !== null) {
      throw new Error(
        `it is now ${use.rebasing ? "being rebased" : "checked out"} at ${use.path}, so it was left at ${newSha}. ` +
          `${use.rebasing ? "Finish or abort that rebase, then" : "To restore it,"} run "git reset --keep ${previousSha}" ` +
          `on "${featureBranch}" (this also drops any commits made since the sync).`,
      );
    }
    const restore = await runGit(
      [
        "update-ref",
        "-m",
        "pato sync: rollback",
        `refs/heads/${featureBranch}`,
        previousSha,
        newSha,
      ],
      path,
    );
    if (restore.exitCode !== 0) {
      throw new Error(gitDetail(restore));
    }
    result.newSha = null;
    result.error = `Rolled back "${featureBranch}" to ${previousSha} because ${reason}.`;
  } catch (err) {
    result.error = `Rollback incomplete: could not restore "${featureBranch}" to ${previousSha} after ${reason}: ${errorMessage(err)}`;
    warn?.(`${result.alias}: ${result.error}`);
  }
}

function formatGateLine(gates: SyncGateSummary): string {
  if (!gates.ran) {
    return gates.passed ? "skipped" : "failed (not run)";
  }
  const passed = gates.commands.filter((command) => command.passed).length;
  return `${gates.passed ? "passed" : "failed"} (${passed}/${gates.commands.length} commands)`;
}

function formatLogRecord(result: SyncRunResult): string {
  const lines = [
    `[${new Date().toISOString()}] sync run=${result.runId} strategy=${result.strategy} ok=${result.ok}`,
  ];
  for (const repo of result.repos) {
    lines.push(
      `  repo=${repo.alias} status=${repo.status} base=${repo.baseBranch} feature=${repo.featureBranch} previous=${repo.previousSha ?? "-"} new=${repo.newSha ?? "-"}`,
    );
    if (repo.conflictedFiles.length > 0) {
      lines.push(`    conflicted: ${repo.conflictedFiles.join(", ")}`);
    }
    if (repo.resolvedFiles.length > 0) {
      lines.push(`    resolved: ${repo.resolvedFiles.join(", ")}`);
    }
    lines.push(`    gates: ${formatGateLine(repo.gates)}`);
    for (const gate of repo.gates.commands) {
      lines.push(
        `      ${gate.passed ? "pass" : "fail"} exit=${gate.exitCode}${gate.timedOut ? " timed-out" : ""} ${gate.durationMs}ms: ${gate.command}`,
      );
    }
    if (repo.error) {
      lines.push(`    error: ${repo.error.replace(/\n/g, "\n      ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Syncs every target repository of a run, optionally rolling back all updated
 * branches when one of them fails, and records the outcome in `logs/sync.log`.
 */
export async function syncRun(options: SyncRunOptions): Promise<SyncRunResult> {
  const { targets, rollbackAllOnFailure, ...repoOptions } = options;
  const strategy = options.strategy ?? "rebase";
  const dryRun = options.dryRun ?? false;
  const repos: RepoSyncResult[] = [];

  for (const target of targets) {
    const result = await syncRepo({
      ...repoOptions,
      target,
      isMultiRepo: targets.length > 1 ? true : options.isMultiRepo,
    });
    repos.push(result);

    if (rollbackAllOnFailure && isFailure(result)) {
      for (const previous of repos.slice(0, -1).reverse()) {
        await rollbackRepo(previous, result.alias, options.warn);
      }
      break;
    }
  }

  const runResult: SyncRunResult = {
    runId: options.runId,
    strategy,
    dryRun,
    ok: !repos.some(isFailure),
    repos,
    syncLogPath: null,
  };

  if (!dryRun) {
    const logPath = join(options.runDir, "logs", "sync.log");
    try {
      mkdirSync(dirname(logPath), { recursive: true });
      appendFileSync(logPath, formatLogRecord(runResult), "utf-8");
      runResult.syncLogPath = logPath;
    } catch (err) {
      // Logging must never hide the outcome of branches that were already updated.
      options.warn?.(`Failed to write sync log ${logPath}: ${errorMessage(err)}`);
    }
  }

  return runResult;
}

function describeRepoStatus(repo: RepoSyncResult): string {
  const branches = `"${repo.featureBranch}" with "${repo.baseBranch}"`;
  const shas = `(${shortSha(repo.previousSha)} -> ${shortSha(repo.newSha)})`;
  switch (repo.status) {
    case "up_to_date":
      return `up to date: ${branches}`;
    case "synced":
      return repo.dryRun ? `would sync cleanly: ${branches}` : `synced: ${branches} ${shas}`;
    case "resolved":
      return `resolved conflicts and synced: ${branches} ${shas}`;
    case "conflict":
      return `${repo.dryRun ? "would conflict" : "conflict"}: ${branches}`;
    case "failed":
      return `failed: ${branches}`;
  }
}

/** Renders a human-readable summary of a sync run. */
export function formatSyncSummary(result: SyncRunResult): string {
  const lines = [
    `Sync ${result.dryRun ? "dry run " : ""}for run ${result.runId} (${result.strategy}):`,
  ];
  for (const repo of result.repos) {
    lines.push(`  ${repo.alias}: ${describeRepoStatus(repo)}`);
    if (repo.conflictedFiles.length > 0) {
      lines.push(`    conflicted files: ${repo.conflictedFiles.join(", ")}`);
    }
    if (repo.resolvedFiles.length > 0) {
      lines.push(`    resolved files: ${repo.resolvedFiles.join(", ")}`);
    }
    if (repo.gates.ran || !repo.gates.passed) {
      lines.push(`    gates: ${formatGateLine(repo.gates)}`);
    }
    if (repo.error) {
      lines.push(`    error: ${repo.error.replace(/\n/g, "\n      ")}`);
    }
  }
  if (result.syncLogPath !== null) {
    lines.push(`Log: ${result.syncLogPath}`);
  }
  return lines.join("\n");
}
