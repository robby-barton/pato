#!/usr/bin/env bun
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
  formatCommandHelp,
  formatTopLevelHelp,
  formatUnknownHelpCommandError,
  getCommandHelp,
} from "./cli/help.ts";
import { handleUpgradeCommand, type UpgradeDependencies } from "./commands/upgrade.ts";
import {
  type CliConfigOverrides,
  expandTilde,
  loadConfig,
  resolveAutoApprove,
  resolveRunsDir,
  resolveStateDir,
  resolveWorkspace,
} from "./config.ts";
import {
  type AdapterRegistry,
  createDefaultAdapterRegistry,
  parseOrRepairStructuredOutput,
} from "./engine/adapters/index.ts";
import type { SyncStrategy } from "./engine/conflict-resolver.ts";
import { getDownstreamTaskIds, prepareDag, renderPlanMarkdown, validateDag } from "./engine/dag.ts";
import {
  branchExists,
  checkMergePreflight,
  cleanupRunRefs,
  ensureFeatureBranch,
  GitError,
  getCurrentBranch,
  getGitCommonDir,
  getRepoRoot,
  getTaskBranchName,
  isWorkingTreeClean,
  mergeFeatureBranch,
  removeWorktree,
  runGit,
} from "./engine/git.ts";
import {
  discoverRunLogs,
  type FilterableLogRole,
  filterRunLogs,
  formatLogHeader,
  formatLogListTable,
  formatLogPaths,
  parseLogRole,
} from "./engine/logs-discovery.ts";
import { followRunLogs } from "./engine/logs-follow.ts";
import {
  extractActualModel,
  renderLogContent,
  shouldUseColor,
  styleLogHeader,
} from "./engine/logs-format.ts";
import { createInitialPlanningState, getPlanLogPath, runPlanner } from "./engine/planner.ts";
import {
  type CheckRunPrsResult,
  checkRunPrCapabilities,
  checkRunPrs,
  type ExecutePrMergeResult,
  type ExecutePrResult,
  executePr,
  executePrMerge,
  type PrCapabilities,
  type PrCommandRunner,
  type PrMergeMethod,
  type PrTarget,
  type RepoPrOutcome,
} from "./engine/pr.ts";
import {
  executePrunePlan,
  formatPruneJson,
  formatPruneSummary,
  isPrunePlanEmpty,
} from "./engine/prune-exec.ts";
import { appendOrphansToPlan } from "./engine/prune-orphans.ts";
import { buildPrunePlan, parseDurationMs, parseKeepCount } from "./engine/prune-plan.ts";
import {
  computeRunHash,
  formatShortIds,
  type RunIdCandidateInfo,
  resolveRunId,
} from "./engine/run-id.ts";
import {
  createInitialState,
  createInitialTaskState,
  readStateFile,
  runOrchestrator,
  writeStateAtomic,
} from "./engine/runner.ts";
import {
  formatSyncSummary,
  type RepoSyncTarget,
  type SyncRunOptions,
  type SyncRunResult,
  syncRun,
} from "./engine/sync.ts";
import { formatLocalTimestamp } from "./engine/time.ts";
import { buildReplanPrompt, getSystemPrompt, loadContextFiles } from "./prompts.ts";
import {
  PlannerOutputSchema,
  type RepoE2eGatesState,
  type ReposMap,
  type RepoTarget,
  type RunStatus,
  type StateFile,
  type TaskStatus,
  type TasksFile,
  TasksFileBaseSchema,
  TasksFileSchema,
  ThinkingLevelSchema,
} from "./schemas.ts";
import {
  getUiLogPath,
  inspectUiState,
  readLogTail,
  removeUiStateIfOwned,
  startUiDetached,
  stopUiServer,
} from "./ui/lifecycle.ts";
import { getMissingUiBundleWarning, startUiServer } from "./ui/server.ts";
import { getSelfSpawnCommand } from "./utils/self-spawn.ts";
import { formatVersionString, getBuildInfo } from "./version.ts";

export const STALE_ACTIVE_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "running",
  "verifying",
  "investigating",
  "reviewing",
]);

export interface SpawnDaemonOptions {
  repoRoot: string;
  runDir: string;
  runId: string;
  runsDir?: string;
  cliOverrides: CliConfigOverrides;
  globalConfigPath?: string;
  gatesConfigPath?: string;
  /** The daemon re-runs only the final E2E gates. */
  retryE2e?: boolean;
  /** Skips the reviewer for E2E fixes made by this daemon. */
  skipReview?: boolean;
}

export interface SpawnPlannerOptions {
  repoRoot: string;
  runDir: string;
  runId: string;
  runsDir?: string;
  cliOverrides: CliConfigOverrides;
  globalConfigPath?: string;
  gatesConfigPath?: string;
}

export interface CliDependencies {
  cwd?: string;
  globalConfigPath?: string;
  gatesConfigPath?: string;
  runsDir?: string;
  /** Where `pato ui` keeps its metadata and log (defaults to `PATO_STATE_DIR` or the XDG path). */
  stateDir?: string;
  adapters?: AdapterRegistry;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  spawnDaemon?: (opts: SpawnDaemonOptions) => number;
  spawnPlanner?: (opts: SpawnPlannerOptions) => number;
  /** Overrides the git/gh command runner used by `pato pr` (tests inject a fake gh). */
  prCommandRunner?: PrCommandRunner;
  /** Whether stdout is a TTY (defaults to `process.stdout.isTTY`). Controls ANSI color for `pato logs`. */
  isTTY?: boolean;
  /** Environment used for `NO_COLOR` detection (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Aborts `pato logs --follow` and `pato ui --foreground`. When omitted, SIGINT/SIGTERM stop them instead. */
  signal?: AbortSignal;
  /** Poll interval for `pato logs --follow` (tests lower it to keep runs fast). */
  followPollIntervalMs?: number;
  /** Whether stdin is a TTY (defaults to `process.stdin.isTTY`). Gates `pato prune` confirmation. */
  stdinIsTTY?: boolean;
  /** Asks a yes/no question for `pato prune`. When supplied, it is used even without a TTY. */
  confirm?: (prompt: string) => Promise<boolean>;
  /** Clock used by `pato prune --older-than`. */
  now?: () => Date;
  /** Replaces the directory `pato ui` serves the web UI from, for tests. */
  uiStaticDir?: string;
  /** Replaces what `pato upgrade` reads from the running process, for tests. */
  upgradeDeps?: Partial<UpgradeDependencies>;
}

export interface ParsedGlobalArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
  multiFlags: Map<string, string[]>;
  cliOverrides: CliConfigOverrides;
}

const VALUE_FLAGS = new Set([
  "--spec",
  "--base",
  "--max-agents",
  "--max-gates",
  "--thinking",
  "--message",
  "--workspace",
  "--title",
  "--remote",
  "--role",
  "-r",
  "--task",
  "-t",
  "--tail",
  "-n",
  "--older-than",
  "--keep",
  "--strategy",
  "--port",
  "--host",
]);

export const REPEATABLE_VALUE_FLAGS = new Set(["--repo"]);

const BOOLEAN_FLAGS = new Set([
  "--foreground",
  "--auto-approve",
  "--no-auto-approve",
  "--auto-pr",
  "--no-auto-pr",
  "--e2e-auto-heal",
  "--no-e2e-auto-heal",
  "--retry-e2e",
  "--skip-review",
  "--here",
  "--all",
  "--json",
  "--squash",
  "--merge",
  "--rebase",
  "--delete-branch",
  "--no-delete-branch",
  "--keep-branch",
  "--admin",
  "--draft",
  "--dry-run",
  "--help",
  "-h",
  "--daemon",
  "--list",
  "-l",
  "--path",
  "--verbose",
  "-v",
  "--version",
  "--raw",
  "--follow",
  "-f",
  "--failed",
  "--orphans",
  "--keep-branches",
  "--force",
  "--no-resolve",
  "--no-gates",
  "--resolve",
  "--stable",
  "--unstable",
  "--check",
]);

function isRecognizedOptionToken(token: string): boolean {
  if (BOOLEAN_FLAGS.has(token) || VALUE_FLAGS.has(token) || REPEATABLE_VALUE_FLAGS.has(token)) {
    return true;
  }
  const eqIndex = token.indexOf("=");
  if (eqIndex > 0) {
    const key = token.slice(0, eqIndex);
    return VALUE_FLAGS.has(key) || BOOLEAN_FLAGS.has(key) || REPEATABLE_VALUE_FLAGS.has(key);
  }
  return false;
}

export function parseCliArgs(argv: string[]): ParsedGlobalArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();
  const multiFlags = new Map<string, string[]>();

  const appendMultiFlag = (key: string, value: string) => {
    const existing = multiFlags.get(key);
    if (existing) {
      existing.push(value);
    } else {
      multiFlags.set(key, [value]);
    }
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    // `-n` is `--dry-run` for `prune` and `sync`, but takes a value (`--tail`) everywhere else.
    if (token === "-n" && (positionals[0] === "prune" || positionals[0] === "sync")) {
      flags.set(token, true);
      continue;
    }

    // `--version` takes a release tag for `upgrade`, but prints the pato version everywhere else.
    if (positionals[0] === "upgrade" && (token === "--version" || token.startsWith("--version="))) {
      const inline = token !== "--version";
      const value = inline ? token.slice("--version=".length) : argv[++i];
      if (!value || (!inline && (value === "--" || isRecognizedOptionToken(value)))) {
        throw new Error("Missing value for flag --version");
      }
      flags.set("--version", value);
      continue;
    }

    if (BOOLEAN_FLAGS.has(token)) {
      flags.set(token, true);
      continue;
    }

    if (REPEATABLE_VALUE_FLAGS.has(token)) {
      const next = argv[i + 1];
      if (
        next === undefined ||
        next === "--" ||
        next.trim().length === 0 ||
        isRecognizedOptionToken(next)
      ) {
        throw new Error(`Missing value for flag ${token}`);
      }
      appendMultiFlag(token, next);
      i++;
      continue;
    }

    if (VALUE_FLAGS.has(token)) {
      const next = argv[i + 1];
      // A recognized option following a value flag means the value was omitted.
      // Callers can still pass literal option-like values via `--flag=value`.
      if (
        next === undefined ||
        next === "--" ||
        isRecognizedOptionToken(next) ||
        (token === "--workspace" && next.trim().length === 0)
      ) {
        throw new Error(`Missing value for flag ${token}`);
      }
      flags.set(token, next);
      i++;
      continue;
    }

    // Support --flag=value syntax for value flags
    const eqIndex = token.indexOf("=");
    if (eqIndex > 0) {
      const key = token.slice(0, eqIndex);
      const val = token.slice(eqIndex + 1);
      if (REPEATABLE_VALUE_FLAGS.has(key)) {
        if (val.trim().length === 0) {
          throw new Error(`Missing value for flag ${key}`);
        }
        appendMultiFlag(key, val);
        continue;
      }
      if (VALUE_FLAGS.has(key)) {
        if (key === "--workspace" && val.trim().length === 0) {
          throw new Error(`Missing value for flag ${key}`);
        }
        flags.set(key, val);
        continue;
      }
    }

    if (token.startsWith("-")) {
      throw new Error(`Unknown flag: ${token}`);
    }

    positionals.push(token);
  }

  const cliOverrides: CliConfigOverrides = {};
  const maxAgentsRaw = flags.get("--max-agents");
  if (typeof maxAgentsRaw === "string") {
    const parsed = Number.parseInt(maxAgentsRaw, 10);
    if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== maxAgentsRaw.trim()) {
      throw new Error(`--max-agents must be a positive integer, got "${maxAgentsRaw}"`);
    }
    cliOverrides.maxAgents = parsed;
  }

  const maxGatesRaw = flags.get("--max-gates");
  if (typeof maxGatesRaw === "string") {
    const parsed = Number.parseInt(maxGatesRaw, 10);
    if (!Number.isInteger(parsed) || parsed <= 0 || String(parsed) !== maxGatesRaw.trim()) {
      throw new Error(`--max-gates must be a positive integer, got "${maxGatesRaw}"`);
    }
    cliOverrides.maxGates = parsed;
  }

  const thinkingRaw = flags.get("--thinking");
  if (typeof thinkingRaw === "string") {
    const parsed = ThinkingLevelSchema.safeParse(thinkingRaw);
    if (!parsed.success) {
      throw new Error(
        `--thinking must be one of ${ThinkingLevelSchema.options.join(", ")}, got "${thinkingRaw}"`,
      );
    }
    cliOverrides.thinking = parsed.data;
  }

  if (flags.has("--auto-approve") && flags.has("--no-auto-approve")) {
    throw new Error("--auto-approve and --no-auto-approve are mutually exclusive");
  }
  if (flags.has("--auto-approve")) {
    cliOverrides.autoApprove = true;
  } else if (flags.has("--no-auto-approve")) {
    cliOverrides.autoApprove = false;
  }

  if (flags.has("--auto-pr") && flags.has("--no-auto-pr")) {
    throw new Error("--auto-pr and --no-auto-pr are mutually exclusive");
  }
  if (flags.has("--auto-pr")) {
    cliOverrides.autoPr = true;
  } else if (flags.has("--no-auto-pr")) {
    cliOverrides.autoPr = false;
  }

  if (flags.has("--e2e-auto-heal") && flags.has("--no-e2e-auto-heal")) {
    throw new Error("--e2e-auto-heal and --no-e2e-auto-heal are mutually exclusive");
  }
  if (flags.has("--e2e-auto-heal")) {
    cliOverrides.e2eAutoHeal = true;
  } else if (flags.has("--no-e2e-auto-heal")) {
    cliOverrides.e2eAutoHeal = false;
  }

  return { positionals, flags, multiFlags, cliOverrides };
}

export interface ParsedRepoFlag {
  alias: string;
  path: string;
}

export function parseRepoFlag(raw: string, cwd: string): ParsedRepoFlag {
  const eqIndex = raw.indexOf("=");
  if (eqIndex < 0) {
    throw new Error(`Invalid --repo value "${raw}": expected <alias>=<path>`);
  }
  const alias = raw.slice(0, eqIndex);
  const rawPath = raw.slice(eqIndex + 1);
  if (alias.trim().length === 0) {
    throw new Error(`Invalid --repo value "${raw}": alias must not be empty`);
  }
  if (/\s/.test(alias)) {
    throw new Error(`Invalid --repo value "${raw}": alias "${alias}" must not contain whitespace`);
  }
  if (rawPath.trim().length === 0) {
    throw new Error(`Invalid --repo value "${raw}": path must not be empty`);
  }
  const expanded = expandTilde(rawPath.trim());
  return {
    alias,
    path: resolve(cwd, expanded),
  };
}

export interface ResolvePlanRepoPathsOptions {
  workspaceName?: string;
  repoFlags: string[];
  cwd: string;
  globalConfigPath?: string;
}

export async function resolvePlanRepoPaths(
  options: ResolvePlanRepoPathsOptions,
): Promise<Record<string, string>> {
  const repos: Record<string, string> = {};

  if (options.workspaceName !== undefined) {
    if (options.workspaceName.trim().length === 0) {
      throw new Error("--workspace must be a non-empty workspace name");
    }
    const workspaceRepos = resolveWorkspace(options.workspaceName, {
      globalConfigPath: options.globalConfigPath,
    });
    for (const [alias, repoPath] of Object.entries(workspaceRepos)) {
      repos[alias] = repoPath;
    }
  }

  for (const rawFlag of options.repoFlags) {
    const { alias, path } = parseRepoFlag(rawFlag, options.cwd);
    repos[alias] = path;
  }

  if (options.workspaceName === undefined && options.repoFlags.length === 0) {
    const repoRoot = await getRepoRoot(options.cwd);
    if (repoRoot === null) {
      throw new Error(`Cannot run \`pato plan\`: ${options.cwd} is not inside a git repository`);
    }
    return { default: repoRoot };
  }

  if (Object.keys(repos).length === 0) {
    throw new Error(
      options.workspaceName !== undefined
        ? `Workspace "${options.workspaceName}" does not define any repositories and no --repo flags were provided`
        : "No repositories resolved for pato plan",
    );
  }

  return repos;
}

export function slugify(input: string, maxLength = 36): string {
  const firstLine =
    input
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, "").trim())
      .find((line) => line.length > 0) ?? "";

  const slug = firstLine
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLength)
    .replace(/-+$/g, "");

  return slug.length > 0 ? slug : "run";
}

export function generateRunId(input: string, now = new Date()): string {
  const iso = now.toISOString(); // YYYY-MM-DDTHH:MM:SS.sssZ
  const datePart = iso.slice(0, 10).replace(/-/g, "");
  const timePart = iso.slice(11, 19).replace(/:/g, "");
  return `${datePart}-${timePart}-${slugify(input)}`;
}

export function getRunsRoot(options: { globalConfigPath?: string; runsDir?: string } = {}): string {
  return (
    options.runsDir ??
    resolveRunsDir({
      globalConfigPath: options.globalConfigPath ?? process.env.PATO_GLOBAL_CONFIG,
    })
  );
}

export function getRunDir(runsRoot: string, runId: string): string {
  return join(runsRoot, runId);
}

/**
 * Atomically reserves a new run directory under `runsRoot`.
 *
 * Run IDs are only unique to the second and prompt slug, so concurrent plans of the
 * same prompt (even in different repositories) can collide in the shared runs directory.
 * `mkdirSync` without `recursive` is atomic: the winner keeps the base ID and losers
 * retry with a numeric suffix instead of overwriting an existing run.
 */
export function reserveRunDir(
  runsRoot: string,
  baseRunId: string,
): { runId: string; runDir: string } {
  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  for (let suffix = 1; suffix <= 10_000; suffix++) {
    const runId = suffix === 1 ? baseRunId : `${baseRunId}-${suffix}`;
    const runDir = getRunDir(runsRoot, runId);
    try {
      mkdirSync(runDir, { mode: 0o700 });
      return { runId, runDir };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Unable to reserve a unique run directory in ${runsRoot} for "${baseRunId}"`);
}

interface StoredRun {
  dirName: string;
  state: StateFile;
}

/**
 * `Dirent.isDirectory()` is false for symbolic links, but a run directory may be symlinked into
 * the runs root (for example after moving it to another volume). Such links are followed so the
 * run is listed, short-ID'd, and resolvable like any other run. Regular files, dangling links, and
 * links to non-directories are not runs and are ignored.
 */
function isSymlinkedDirectory(
  runsRoot: string,
  entry: { name: string; isFile(): boolean },
): boolean {
  if (entry.isFile()) {
    return false;
  }
  try {
    return statSync(join(runsRoot, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

function* readStoredRuns(runsRoot: string): Generator<StoredRun> {
  if (!existsSync(runsRoot)) {
    return;
  }

  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() && !isSymlinkedDirectory(runsRoot, entry)) {
      continue;
    }
    const statePath = join(runsRoot, entry.name, "state.json");
    if (!existsSync(statePath)) {
      continue;
    }
    try {
      yield { dirName: entry.name, state: readStateFile(statePath) };
    } catch {
      // Skip corrupt or malformed state.json files.
    }
  }
}

/**
 * Computes the displayed Git-style short ID for every run stored under `runsRoot`, keyed by
 * canonical `run_id`. IDs start at 7 hex characters and extend automatically when two runs
 * collide at that length.
 */
export function computeShortIdsForRunsDir(runsRoot: string): Map<string, string> {
  const runIds = [...readStoredRuns(runsRoot)].map(({ state }) => state.run_id);
  return formatShortIds(runIds);
}

/**
 * Computes the collision-aware short ID for a single run in `runsRoot`. The run itself is
 * always included in the collision check, so the returned ID resolves back to `runId`.
 *
 * `runId` is the stored canonical `run_id`; `dirName` is the run directory name (defaults to
 * `runId`). When the runs root cannot be listed (for example EACCES on a traverse-only root),
 * short-ID lookup is unavailable, so a hash prefix would not resolve. In that case `dirName` is
 * returned instead: exact directory lookup resolves it even when the root cannot be listed, and
 * it stays correct when a renamed or restored run's directory differs from its stored `run_id`.
 */
export function computeShortIdForRun(
  runsRoot: string,
  runId: string,
  dirName: string = runId,
): string {
  let runIds: string[];
  try {
    runIds = [...readStoredRuns(runsRoot)].map(({ state }) => state.run_id);
  } catch {
    return dirName;
  }
  if (!runIds.includes(runId)) {
    runIds.push(runId);
  }
  const shortIds = formatShortIds(runIds);
  return shortIds.get(runId) ?? computeRunHash(runId).slice(0, 7);
}

type RunStart = Pick<StateFile, "started_at" | "run_id">;

function compareRunStarts(a: RunStart, b: RunStart): number {
  const aTime = Date.parse(a.started_at);
  const bTime = Date.parse(b.started_at);
  const aValid = Number.isFinite(aTime);
  const bValid = Number.isFinite(bTime);
  if (aValid !== bValid) {
    return aValid ? -1 : 1;
  }
  // Preserve deterministic ordering for legacy timestamps that cannot be parsed.
  const byStarted = aValid ? bTime - aTime : b.started_at.localeCompare(a.started_at);
  return byStarted || b.run_id.localeCompare(a.run_id);
}

export function findMostRecentRunId(runsRoot: string): string | null {
  let latest: StoredRun | undefined;
  for (const run of readStoredRuns(runsRoot)) {
    if (latest === undefined || compareRunStarts(run.state, latest.state) < 0) {
      latest = run;
    }
  }
  return latest?.dirName ?? null;
}

/**
 * The run `pato logs` targets when no `<run-id>` is given: the newest run whose status is active
 * (`planning`, `awaiting_approval`, `running`, `partial_failure`), or the newest run overall when
 * none is active. Returns the run directory name, or `null` when there are no runs.
 */
export function findDefaultLogsRunId(runsRoot: string): string | null {
  const runs = [...readStoredRuns(runsRoot)].sort((a, b) => compareRunStarts(a.state, b.state));
  const active = runs.find((run) => isActiveRunStatus(run.state.status));
  return (active ?? runs[0])?.dirName ?? null;
}

export interface RunSummary {
  run_id: string;
  short_id?: string;
  repo: string;
  status: RunStatus;
  started_at: string;
  merged_at?: string | null;
  repo_root?: string;
  repos?: ReposMap;
}

/**
 * Human-readable status for display only. A completed run whose merge has been
 * recorded is shown as "merged"; the persisted/raw status is never changed.
 */
export type DisplayRunStatus = RunStatus | "merged";

export function formatRunStatus(state: {
  status: RunStatus;
  merged_at?: string | null;
}): DisplayRunStatus {
  if (state.status === "completed" && state.merged_at !== null && state.merged_at !== undefined) {
    return "merged";
  }
  return state.status;
}

/**
 * Resolves a user-supplied `<run-id>` (a full run ID or a Git-style short hash prefix of at
 * least 4 hex characters) to the canonical run ID, which is also the run directory name.
 *
 * An existing exact directory name is returned directly without scanning every run. The empty
 * string never takes that fast path, so it cannot match a stray `state.json` directly inside
 * `runsRoot`; it falls through to `resolveRunId` and fails with `NOT_FOUND`.
 *
 * @throws {RunIdError} when the input matches no run (`NOT_FOUND`), is a hex prefix shorter
 *   than 4 characters (`PREFIX_TOO_SHORT`), or matches several runs (`AMBIGUOUS`).
 */
export function resolveRunIdInDir(runsRoot: string, input: string): string {
  if (
    input.length > 0 &&
    !input.includes("/") &&
    !input.includes("\\") &&
    input !== "." &&
    input !== ".." &&
    existsSync(join(runsRoot, input, "state.json"))
  ) {
    return input;
  }

  const dirNameByRunId = new Map<string, string>();
  const candidates = new Map<string, RunIdCandidateInfo>();
  for (const { dirName, state } of readStoredRuns(runsRoot)) {
    dirNameByRunId.set(state.run_id, dirName);
    candidates.set(state.run_id, {
      run_id: state.run_id,
      status: formatRunStatus(state),
      started_at: state.started_at,
    });
  }

  const runId = resolveRunId(input, [...dirNameByRunId.keys()], { candidates });
  return dirNameByRunId.get(runId) ?? runId;
}

/** Resolves symlinks when possible so repo comparisons are reliable. */
export function canonicalizePath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export const ACTIVE_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "planning",
  "awaiting_approval",
  "running",
  "partial_failure",
]);

/** True for run statuses that still need attention or are in progress. */
export function isActiveRunStatus(status: RunStatus): boolean {
  return ACTIVE_RUN_STATUSES.has(status);
}

const TasksRepoMetadataSchema = TasksFileBaseSchema.pick({ repo_root: true, repos: true });

interface RunRepoMetadata {
  repoRoot?: string;
  repos?: ReposMap;
}

/**
 * True when the run's recorded repo root, or any repo target path, resolves to
 * `canonicalRepoRoot`. `canonicalRepoRoot` must already be canonicalized.
 */
function runMatchesRepoRoot(metadata: RunRepoMetadata, canonicalRepoRoot: string): boolean {
  const candidatePaths: string[] = [];
  if (metadata.repoRoot !== undefined) {
    candidatePaths.push(metadata.repoRoot);
  }
  if (metadata.repos !== undefined) {
    for (const target of Object.values(metadata.repos)) {
      candidatePaths.push(target.path);
    }
  }
  return candidatePaths.some((p) => canonicalizePath(p) === canonicalRepoRoot);
}

/**
 * Human-readable repo label for a run: the repo aliases when the run spans several repos (or
 * a single non-default alias), otherwise the basename of the primary repo path, or `-`.
 */
function formatRunRepoLabel(metadata: RunRepoMetadata): string {
  const { repoRoot, repos } = metadata;
  const repoAliases = repos ? Object.keys(repos) : [];
  const useAliasList =
    repos !== undefined &&
    (repoAliases.length > 1 || (repoAliases.length === 1 && repoAliases[0] !== "default"));
  const fallbackRepoPath = repoRoot ?? repos?.default?.path;
  return useAliasList ? repoAliases.join(",") : fallbackRepoPath ? basename(fallbackRepoPath) : "-";
}

function readRunRepoMetadata(
  runDir: string,
  state: Pick<StateFile, "repo_root" | "repos">,
): RunRepoMetadata {
  let repoRoot = state.repo_root;
  let repos = state.repos;
  if (repoRoot === undefined || repos === undefined) {
    const tasksPath = join(runDir, "tasks.json");
    if (existsSync(tasksPath)) {
      try {
        const metadata = TasksRepoMetadataSchema.safeParse(
          JSON.parse(readFileSync(tasksPath, "utf-8")),
        );
        if (metadata.success) {
          repoRoot ??= metadata.data.repo_root;
          repos ??= metadata.data.repos;
        }
      } catch {
        // Ignore unreadable or malformed tasks.json and treat metadata as unavailable.
      }
    }
  }
  return {
    ...(repoRoot !== undefined ? { repoRoot } : {}),
    ...(repos !== undefined ? { repos } : {}),
  };
}

export function listRuns(runsRoot: string, options: { repoRoot?: string } = {}): RunSummary[] {
  const filterRepoRoot = options.repoRoot ? canonicalizePath(options.repoRoot) : undefined;
  // Short IDs are computed across every stored run (before any repo filtering) so an ID
  // shown for a filtered view such as `--here` is still unambiguous across all runs.
  const allStored = [...readStoredRuns(runsRoot)];
  const shortIds = formatShortIds(allStored.map(({ state }) => state.run_id));
  const runs: RunSummary[] = [];
  for (const { dirName, state } of allStored) {
    const metadata = readRunRepoMetadata(join(runsRoot, dirName), state);
    const { repoRoot, repos } = metadata;
    if (filterRepoRoot !== undefined && !runMatchesRepoRoot(metadata, filterRepoRoot)) {
      continue;
    }

    const summary: RunSummary = {
      run_id: state.run_id,
      repo: formatRunRepoLabel(metadata),
      status: state.status,
      started_at: state.started_at,
    };
    const shortId = shortIds.get(state.run_id);
    if (shortId !== undefined) {
      summary.short_id = shortId;
    }
    if (state.merged_at !== null) {
      summary.merged_at = state.merged_at;
    }
    if (repoRoot !== undefined) {
      summary.repo_root = repoRoot;
    }
    if (repos !== undefined) {
      summary.repos = repos;
    }
    runs.push(summary);
  }

  return runs.sort(compareRunStarts);
}

export interface FormatRunsTableOptions {
  /** Short IDs keyed by canonical run ID; takes precedence over `RunSummary.short_id`. */
  shortIds?: ReadonlyMap<string, string>;
  /** IANA time zone used to render STARTED. Default: system local zone. */
  timeZone?: string;
}

export function formatRunsTable(runs: RunSummary[], options?: FormatRunsTableOptions): string {
  if (runs.length === 0) {
    return "No pato runs found.\n";
  }

  const computedShortIds = formatShortIds(runs.map((r) => r.run_id));
  const headers = {
    short_id: "ID",
    run_id: "RUN ID",
    repo: "REPO",
    status: "STATUS",
    started_at: "STARTED",
  };

  const rows = runs.map((run) => ({
    short_id:
      options?.shortIds?.get(run.run_id) ??
      run.short_id ??
      computedShortIds.get(run.run_id) ??
      computeRunHash(run.run_id).slice(0, 7),
    run_id: run.run_id,
    repo: run.repo,
    status: formatRunStatus(run),
    started_at: formatLocalTimestamp(run.started_at, options?.timeZone),
  }));

  type Column = keyof typeof headers;
  const columns: Column[] = ["short_id", "run_id", "repo", "status", "started_at"];
  const widths = new Map<Column, number>();
  for (const column of columns) {
    widths.set(column, Math.max(headers[column].length, ...rows.map((row) => row[column].length)));
  }

  const formatRow = (row: Record<Column, string>) =>
    columns
      .map((column) => row[column].padEnd(widths.get(column) ?? 0))
      .join("  ")
      .trimEnd();

  const lines: string[] = [];
  lines.push(formatRow(headers));
  lines.push(
    formatRow(
      Object.fromEntries(
        columns.map((column) => [column, "-".repeat(widths.get(column) ?? 0)]),
      ) as Record<Column, string>,
    ),
  );
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Progress label for a run: `planning` while planning, `<merged>/<total> merged` once tasks
 * exist, and the display status otherwise.
 */
export function formatRunProgress(
  state: Pick<StateFile, "status" | "merged_at" | "tasks">,
): string {
  if (state.status === "planning") {
    return "planning";
  }
  const tasks = Object.values(state.tasks);
  if (tasks.length > 0) {
    const merged = tasks.filter((task) => task.status === "merged").length;
    return `${merged}/${tasks.length} merged`;
  }
  return formatRunStatus(state);
}

/**
 * First meaningful line of a run's `spec.md` for compact display: markdown heading markers are
 * stripped, whitespace is collapsed, and the result is truncated to at most `maxLength`
 * characters (ending in `...`). Returns `-` when the spec is missing, empty, or unreadable.
 */
export function readRunGoal(runDir: string, maxLength = 50): string {
  const specPath = join(runDir, "spec.md");
  if (!existsSync(specPath)) {
    return "-";
  }
  let content: string;
  try {
    content = readFileSync(specPath, "utf-8");
  } catch {
    return "-";
  }
  for (const rawLine of content.split("\n")) {
    const line = rawLine
      .trim()
      .replace(/^#+\s*/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (line.length === 0) {
      continue;
    }
    if (line.length <= maxLength) {
      return line;
    }
    if (maxLength <= 3) {
      return "...".slice(0, Math.max(0, maxLength));
    }
    return `${line.slice(0, maxLength - 3).trimEnd()}...`;
  }
  return "-";
}

export interface ActiveRunDashboardEntry {
  run_id: string;
  short_id?: string;
  status: RunStatus;
  merged_at?: string | null;
  progress: string;
  started_at: string;
  repo: string;
  goal: string;
}

export interface FormatActiveRunsDashboardOptions {
  /** Short IDs keyed by canonical run ID; takes precedence over `entry.short_id`. */
  shortIds?: ReadonlyMap<string, string>;
  /** IANA time zone used to render STARTED. Default: system local zone. */
  timeZone?: string;
}

/**
 * Compact multi-run dashboard for active runs: an aligned table followed by a hint for drilling
 * into a single run.
 */
export function formatActiveRunsDashboard(
  entries: ActiveRunDashboardEntry[],
  options?: FormatActiveRunsDashboardOptions,
): string {
  const computedShortIds = formatShortIds(entries.map((entry) => entry.run_id));
  const headers = {
    short_id: "ID",
    status: "STATUS",
    progress: "PROGRESS",
    started_at: "STARTED",
    repo: "REPO",
    goal: "GOAL",
  };

  const rows = entries.map((entry) => ({
    short_id:
      options?.shortIds?.get(entry.run_id) ??
      entry.short_id ??
      computedShortIds.get(entry.run_id) ??
      computeRunHash(entry.run_id).slice(0, 7),
    status: formatRunStatus(entry),
    progress: entry.progress,
    started_at: formatLocalTimestamp(entry.started_at, options?.timeZone),
    repo: entry.repo,
    goal: entry.goal,
  }));

  type Column = keyof typeof headers;
  const columns: Column[] = ["short_id", "status", "progress", "started_at", "repo", "goal"];
  const widths = new Map<Column, number>();
  for (const column of columns) {
    widths.set(column, Math.max(headers[column].length, ...rows.map((row) => row[column].length)));
  }

  const formatRow = (row: Record<Column, string>) =>
    columns
      .map((column) => row[column].padEnd(widths.get(column) ?? 0))
      .join("  ")
      .trimEnd();

  const lines: string[] = [];
  lines.push(formatRow(headers));
  lines.push(
    formatRow(
      Object.fromEntries(
        columns.map((column) => [column, "-".repeat(widths.get(column) ?? 0)]),
      ) as Record<Column, string>,
    ),
  );
  for (const row of rows) {
    lines.push(formatRow(row));
  }
  return `${lines.join("\n")}\n\nRun "pato status <id>" for details.\n`;
}

export function isPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/** Indented summaries for the repos that recorded E2E healing metadata or a log. */
function formatE2eSummaryLines(e2e: StateFile["e2e_gates"]): string[] {
  const entries: Array<[string | null, RepoE2eGatesState]> = e2e.repos
    ? Object.entries(e2e.repos)
    : [[null, e2e]];
  return entries
    .filter(([, repo]) => repo.healing !== undefined || repo.last_log !== undefined)
    .map(([alias, { status, healing, last_log }]) => {
      const parts = [
        status,
        ...(healing ? [`healing ${healing.phase}`, `attempts ${healing.attempts}`] : []),
        ...(last_log ? [`last_log ${last_log}`] : []),
      ];
      return `  ${alias === null ? "" : `${alias}: `}${parts.join(", ")}`;
    });
}

export function formatStatusTable(
  state: StateFile,
  pidAlive: boolean,
  tasksFile?: TasksFile,
  options?: { shortId?: string; timeZone?: string },
): string {
  const timeZone = options?.timeZone;
  const shortId = options?.shortId ?? computeRunHash(state.run_id).slice(0, 7);
  const titleById = new Map<string, string>();
  const repoAliasById = new Map<string, string>();
  if (tasksFile) {
    for (const task of tasksFile.tasks) {
      titleById.set(task.id, task.title);
      repoAliasById.set(task.id, task.repo ?? "default");
    }
  }

  const daemonLabel =
    state.pid === null
      ? "none"
      : pidAlive
        ? `alive (pid ${state.pid})`
        : `exited (stale pid ${state.pid})`;

  const repos = state.repos ?? tasksFile?.repos;
  const repoEntries = repos ? Object.entries(repos) : [];
  const isMultiRepo = repoEntries.length > 1;
  const repoRoot = state.repo_root ?? tasksFile?.repo_root ?? repoEntries[0]?.[1].path;
  const mergeCommitEntries = state.merge_commits ? Object.entries(state.merge_commits) : [];
  const isMerged =
    state.merged_at !== null || state.merge_commit !== null || mergeCommitEntries.length > 0;
  let mergeCommitSummary: string | undefined;
  if (mergeCommitEntries.length > 1) {
    mergeCommitSummary = mergeCommitEntries
      .map(([alias, sha]) => `${alias} ${sha.slice(0, 7)}`)
      .join(", ");
  } else if (mergeCommitEntries.length === 1) {
    const [alias, sha] = mergeCommitEntries[0]!;
    mergeCommitSummary = alias === "default" ? sha.slice(0, 7) : `${alias} ${sha.slice(0, 7)}`;
  } else if (state.merge_commit !== null) {
    mergeCommitSummary = state.merge_commit.slice(0, 7);
  }
  const mergedLine = isMerged
    ? `Merged:    ${state.merged_at ? formatLocalTimestamp(state.merged_at, timeZone) : "unknown"}${mergeCommitSummary !== undefined ? ` (${mergeCommitSummary})` : ""}`
    : state.status === "completed"
      ? "Merged:    no"
      : null;
  const repoHeaderLines = isMultiRepo
    ? [
        "Repos:",
        ...repoEntries.map(
          ([alias, repo]) =>
            `  ${alias}: ${repo.path} (${repo.base_branch} -> ${repo.feature_branch})`,
        ),
      ]
    : repoRoot !== undefined
      ? [`Repo:      ${repoRoot}`]
      : [];
  const prUrlEntries = state.pr_urls ? Object.entries(state.pr_urls) : [];
  let prLines: string[] = [];
  if (prUrlEntries.length > 1) {
    prLines = ["PRs:", ...prUrlEntries.map(([alias, url]) => `  ${alias}: ${url}`)];
  } else if (prUrlEntries.length === 1) {
    const [alias, url] = prUrlEntries[0]!;
    const aliasPrefix = alias === "default" ? "" : `${alias}: `;
    prLines = [`PR:        ${aliasPrefix}${url}`];
  } else if (typeof state.pr_url === "string" && state.pr_url.length > 0) {
    prLines = [`PR:        ${state.pr_url}`];
  }
  const prCreatedLines =
    prLines.length > 0 && typeof state.pr_created_at === "string" && state.pr_created_at.length > 0
      ? [`PR Created: ${formatLocalTimestamp(state.pr_created_at, timeZone)}`]
      : [];
  const planLog =
    typeof state.plan_log === "string" && state.plan_log.length > 0 ? state.plan_log : null;
  const planLogHeader =
    planLog !== null
      ? `Plan Log:  ${planLog}`
      : state.status === "planning_failed"
        ? "Plan Log:  (not recorded)"
        : null;
  const lines: string[] = [
    `Run:       ${state.run_id} (${shortId})`,
    ...repoHeaderLines,
    `Status:    ${formatRunStatus(state)}`,
    ...(mergedLine !== null ? [mergedLine] : []),
    ...prLines,
    ...prCreatedLines,
    `Stage:     ${state.stage}`,
    `E2E Gates: ${state.e2e_gates.status}`,
    ...formatE2eSummaryLines(state.e2e_gates),
    `Daemon:    ${daemonLabel}`,
    ...(planLogHeader !== null ? [planLogHeader] : []),
    `Started:   ${formatLocalTimestamp(state.started_at, timeZone)}`,
    `Updated:   ${formatLocalTimestamp(state.updated_at, timeZone)}`,
    "",
  ];

  const entries = Object.entries(state.tasks);
  if (state.status === "planning") {
    lines.push("Planning is in progress.");
    lines.push(
      state.pid === null
        ? "Planner:   none"
        : pidAlive
          ? `Planner:   alive (pid ${state.pid})`
          : `Planner:   exited (stale pid ${state.pid})`,
    );
    if (state.pid !== null && !pidAlive) {
      lines.push(
        "Warning: the planner process exited unexpectedly; planning may have been interrupted.",
      );
    }
  } else if (state.status === "planning_failed") {
    lines.push("Planning failed.");
    lines.push(
      `Planning Error: ${state.planning_error ?? state.error ?? "Unknown planning error"}`,
    );
  } else if (entries.length === 0) {
    lines.push("(no tasks)");
  } else {
    const rows = entries.map(([id, taskState]) => ({
      id,
      repo: tasksFile ? (repoAliasById.get(id) ?? "-") : "-",
      status: taskState.status,
      attempts: String(taskState.attempts),
      commit: taskState.commit_sha ? taskState.commit_sha.slice(0, 7) : "-",
      info: taskState.last_error
        ? taskState.last_error.replace(/\s+/g, " ").slice(0, 80)
        : (titleById.get(id) ?? ""),
    }));

    const headers = {
      id: "TASK",
      repo: "REPO",
      status: "STATUS",
      attempts: "ATTEMPTS",
      commit: "COMMIT",
      info: "TITLE / ERROR",
    };

    const wId = Math.max(headers.id.length, ...rows.map((r) => r.id.length));
    const wRepo = Math.max(headers.repo.length, ...rows.map((r) => r.repo.length));
    const wStatus = Math.max(headers.status.length, ...rows.map((r) => r.status.length));
    const wAttempts = Math.max(headers.attempts.length, ...rows.map((r) => r.attempts.length));
    const wCommit = Math.max(headers.commit.length, ...rows.map((r) => r.commit.length));

    const formatRow = (r: typeof headers) =>
      (isMultiRepo
        ? `${r.id.padEnd(wId)}  ${r.repo.padEnd(wRepo)}  ${r.status.padEnd(wStatus)}  ${r.attempts.padEnd(wAttempts)}  ${r.commit.padEnd(wCommit)}  ${r.info}`
        : `${r.id.padEnd(wId)}  ${r.status.padEnd(wStatus)}  ${r.attempts.padEnd(wAttempts)}  ${r.commit.padEnd(wCommit)}  ${r.info}`
      ).trimEnd();

    lines.push(formatRow(headers));
    lines.push(
      formatRow({
        id: "-".repeat(wId),
        repo: "-".repeat(wRepo),
        status: "-".repeat(wStatus),
        attempts: "-".repeat(wAttempts),
        commit: "-".repeat(wCommit),
        info: "-".repeat(13),
      }),
    );

    for (const row of rows) {
      lines.push(formatRow(row));
    }
  }

  const taskErrors = entries
    .filter(([, taskState]) => taskState.last_error !== null && taskState.last_error.length > 0)
    .map(([id, taskState]) => ({ id, error: taskState.last_error! }));

  if (state.error || taskErrors.length > 0) {
    lines.push("");
    lines.push("Errors:");
    const errorBlocks: string[] = [];
    if (state.error) {
      errorBlocks.push(`[run]\n${state.error}`);
    }
    for (const { id, error } of taskErrors) {
      errorBlocks.push(`[${id}]\n${error}`);
    }
    lines.push(errorBlocks.join("\n\n"));
  }

  if (state.status === "awaiting_approval") {
    lines.push("");
    lines.push("Next steps:");
    lines.push(`  pato show ${shortId}      View the generated plan`);
    lines.push(`  pato approve ${shortId}   Approve the plan and start execution`);
  }

  return `${lines.join("\n")}\n`;
}

export function buildDefaultMergeMessage(
  runId: string,
  featureBranch: string,
  specContent: string | null,
  tasksFile: TasksFile,
): string {
  const goalFromSpec =
    specContent === null
      ? ""
      : (specContent
          .split(/\r?\n/)
          .map((line) =>
            line
              .trim()
              .replace(/^#+\s*/, "")
              .trim(),
          )
          .find((line) => line.length > 0) ?? "");

  let goal = goalFromSpec;
  if (goal.length === 0 && tasksFile.tasks.length === 1) {
    const title = tasksFile.tasks[0]!.title.split(/\r?\n/)[0]!.trim();
    if (title.length > 0) {
      goal = title;
    }
  }
  if (goal.length === 0) {
    goal = runId;
  }

  return `Merge ${featureBranch}: ${goal}`;
}

export function getUsageText(): string {
  return formatTopLevelHelp();
}

function defaultSpawnDaemon(opts: SpawnDaemonOptions): number {
  const logsDir = join(opts.runDir, "logs");
  mkdirSync(logsDir, { recursive: true });
  const daemonLogPath = join(logsDir, "daemon.log");

  const daemonArgs: string[] = ["_daemon", opts.runId];
  if (opts.cliOverrides.maxAgents !== undefined) {
    daemonArgs.push("--max-agents", String(opts.cliOverrides.maxAgents));
  }
  if (opts.cliOverrides.maxGates !== undefined) {
    daemonArgs.push("--max-gates", String(opts.cliOverrides.maxGates));
  }
  if (opts.cliOverrides.thinking !== undefined) {
    daemonArgs.push("--thinking", opts.cliOverrides.thinking);
  }
  if (opts.cliOverrides.e2eAutoHeal !== undefined) {
    daemonArgs.push(opts.cliOverrides.e2eAutoHeal ? "--e2e-auto-heal" : "--no-e2e-auto-heal");
  }
  if (opts.cliOverrides.autoPr !== undefined) {
    daemonArgs.push(opts.cliOverrides.autoPr ? "--auto-pr" : "--no-auto-pr");
  }
  if (opts.retryE2e) {
    daemonArgs.push("--retry-e2e");
  }
  if (opts.skipReview) {
    daemonArgs.push("--skip-review");
  }
  const [cmd, ...cmdArgs] = getSelfSpawnCommand(daemonArgs, {
    entryScriptPath: fileURLToPath(import.meta.url),
  });

  const logFd = openSync(daemonLogPath, "a");
  try {
    // The daemon changes cwd to repoRoot, so every path passed through the environment
    // must already be resolved against the invoking process's cwd.
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    if (opts.runsDir) {
      childEnv.PATO_RUNS_DIR = resolve(opts.runsDir);
    }
    if (opts.globalConfigPath) {
      childEnv.PATO_GLOBAL_CONFIG = resolve(opts.globalConfigPath);
    }
    if (opts.gatesConfigPath) {
      childEnv.PATO_GATES_CONFIG = resolve(opts.gatesConfigPath);
    } else {
      // Multi-repo runs must let each repo load its own `.pato/gates.yaml`; do not
      // leak a parent-provided single-repo gates override into the daemon.
      delete childEnv.PATO_GATES_CONFIG;
    }
    const child = spawn(cmd!, cmdArgs, {
      cwd: opts.repoRoot,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: childEnv,
    });
    child.unref();

    if (child.pid === undefined) {
      throw new Error("Failed to spawn detached daemon process (no PID returned)");
    }
    return child.pid;
  } finally {
    closeSync(logFd);
  }
}

function defaultSpawnPlanner(opts: SpawnPlannerOptions): number {
  const logsDir = join(opts.runDir, "logs");
  mkdirSync(logsDir, { recursive: true });
  const planLogPath = join(logsDir, "plan.log");

  const plannerArgs: string[] = ["_plan", opts.runId];
  if (opts.cliOverrides.autoApprove !== undefined) {
    plannerArgs.push(opts.cliOverrides.autoApprove ? "--auto-approve" : "--no-auto-approve");
  }
  if (opts.cliOverrides.maxAgents !== undefined) {
    plannerArgs.push("--max-agents", String(opts.cliOverrides.maxAgents));
  }
  if (opts.cliOverrides.maxGates !== undefined) {
    plannerArgs.push("--max-gates", String(opts.cliOverrides.maxGates));
  }
  if (opts.cliOverrides.thinking !== undefined) {
    plannerArgs.push("--thinking", opts.cliOverrides.thinking);
  }
  if (opts.cliOverrides.e2eAutoHeal !== undefined) {
    plannerArgs.push(opts.cliOverrides.e2eAutoHeal ? "--e2e-auto-heal" : "--no-e2e-auto-heal");
  }
  if (opts.cliOverrides.autoPr !== undefined) {
    plannerArgs.push(opts.cliOverrides.autoPr ? "--auto-pr" : "--no-auto-pr");
  }
  const [cmd, ...cmdArgs] = getSelfSpawnCommand(plannerArgs, {
    entryScriptPath: fileURLToPath(import.meta.url),
  });

  const logFd = openSync(planLogPath, "a");
  try {
    // The worker changes cwd to repoRoot, so every path passed through the
    // environment must already be resolved against the invoking process's cwd.
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    if (opts.runsDir) {
      childEnv.PATO_RUNS_DIR = resolve(opts.runsDir);
    }
    if (opts.globalConfigPath) {
      childEnv.PATO_GLOBAL_CONFIG = resolve(opts.globalConfigPath);
    }
    if (opts.gatesConfigPath) {
      childEnv.PATO_GATES_CONFIG = resolve(opts.gatesConfigPath);
    } else {
      delete childEnv.PATO_GATES_CONFIG;
    }
    const child = spawn(cmd!, cmdArgs, {
      cwd: opts.repoRoot,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: childEnv,
    });
    child.unref();

    if (child.pid === undefined) {
      throw new Error("Failed to spawn detached planner process (no PID returned)");
    }
    return child.pid;
  } finally {
    closeSync(logFd);
  }
}

/** Absolute paths of the files that make up a run directory. */
export interface RunPaths {
  runDir: string;
  tasksPath: string;
  planPath: string;
  specPath: string;
  statePath: string;
}

/** A `<run-id>` input resolved to its canonical run ID and verified to exist on disk. */
export type ResolvedRun = {
  runsRoot: string;
  runId: string;
  paths: RunPaths;
};

/** A resolved run whose `state.json` has been read. */
export type LoadedRun = ResolvedRun & { state: StateFile };

export interface LoadRunOptions {
  globalConfigPath?: string;
  runsDir?: string;
  /** Resolve an omitted run ID to the most recently started run instead of failing. */
  fallbackToLatest?: boolean;
}

function ensureRunExists(runsRoot: string, runId: string): RunPaths {
  const runDir = getRunDir(runsRoot, runId);
  const statePath = join(runDir, "state.json");
  if (!existsSync(runDir) || !existsSync(statePath)) {
    throw new Error(`Run "${runId}" not found at ${runDir}`);
  }
  return {
    runDir,
    tasksPath: join(runDir, "tasks.json"),
    planPath: join(runDir, "plan.md"),
    specPath: join(runDir, "spec.md"),
    statePath,
  };
}

/**
 * The single entry point every `<run-id>`-accepting subcommand uses to turn raw user input into an
 * existing run. The input may be a full run ID or a Git-style short hash prefix; it is resolved
 * through `resolveRunIdInDir` (backed by `resolveRunId`) and the run's files are verified with
 * `ensureRunExists`, which is called only here.
 *
 * When `rawRunId` is `undefined` and `fallbackToLatest` is set, the most recently started run is
 * used instead.
 *
 * @throws {RunIdError} when the input matches no run, is too short, or is ambiguous.
 * @throws {Error} when no run exists to fall back to or the run directory is incomplete.
 */
export function resolveRunByInput(
  rawRunId: string | undefined,
  options: LoadRunOptions = {},
): ResolvedRun {
  const runsRoot = getRunsRoot({
    globalConfigPath: options.globalConfigPath,
    runsDir: options.runsDir,
  });
  let runId: string;
  if (rawRunId === undefined && options.fallbackToLatest) {
    const latest = findMostRecentRunId(runsRoot);
    if (!latest) {
      throw new Error(`No pato runs found in ${runsRoot}`);
    }
    runId = latest;
  } else {
    runId = resolveRunIdInDir(runsRoot, rawRunId ?? "");
  }
  return { runsRoot, runId, paths: ensureRunExists(runsRoot, runId) };
}

/**
 * Resolves `rawRunId` with {@link resolveRunByInput} and reads the run's `state.json`.
 */
export function loadRunByInput(
  rawRunId: string | undefined,
  options: LoadRunOptions = {},
): LoadedRun {
  const resolved = resolveRunByInput(rawRunId, options);
  return { ...resolved, state: readStateFile(resolved.paths.statePath) };
}

/**
 * Resolves the target repository root for a run from recorded metadata, falling back to
 * detecting the git repo containing `fallbackCwd` only for legacy runs lacking `repo_root`.
 */
async function resolveRunRepoRoot(
  runId: string,
  recorded: string | undefined,
  fallbackCwd: string,
): Promise<string> {
  if (recorded !== undefined) {
    return recorded;
  }

  const detected = await getRepoRoot(fallbackCwd);
  if (detected === null) {
    throw new Error(
      `Run "${runId}" does not record repo_root and ${fallbackCwd} is not inside a git repository; cannot determine the target repo`,
    );
  }
  return detected;
}

export interface ResolvedRunRepos {
  repos: ReposMap;
  isMultiRepo: boolean;
  primaryRepoRoot: string;
}

/**
 * Resolves every repo targeted by a run. Prefers recorded `repos` metadata
 * (`tasks.json` then `state.json`) and falls back to the legacy single-repo
 * `repo_root` resolution for older runs.
 */
export async function resolveRunRepos(
  runId: string,
  state: Pick<StateFile, "repo_root" | "repos">,
  tasksFile: Pick<TasksFile, "repo_root" | "repos" | "base_branch" | "feature_branch">,
  fallbackCwd: string,
): Promise<ResolvedRunRepos> {
  const recordedRepos = tasksFile.repos ?? state.repos;
  if (recordedRepos !== undefined && Object.keys(recordedRepos).length > 0) {
    const entries = Object.entries(recordedRepos);
    const primary = recordedRepos.default ?? entries[0]![1];
    return {
      repos: recordedRepos,
      isMultiRepo: entries.length > 1,
      primaryRepoRoot: primary.path,
    };
  }

  const repoRoot = await resolveRunRepoRoot(
    runId,
    state.repo_root ?? tasksFile.repo_root,
    fallbackCwd,
  );
  return {
    repos: {
      default: {
        path: repoRoot,
        base_branch: tasksFile.base_branch,
        feature_branch: tasksFile.feature_branch,
      },
    },
    isMultiRepo: false,
    primaryRepoRoot: repoRoot,
  };
}

/**
 * Returns the repos touched by a run's tasks (or every repo when no tasks exist).
 * Untouched repos are left alone unless they explicitly have a feature branch.
 */
function getTouchedRepoEntries(
  tasksFile: Pick<TasksFile, "tasks">,
  repos: ReposMap,
): Array<[string, RepoTarget]> {
  const entries = Object.entries(repos);
  if (tasksFile.tasks.length === 0) {
    return entries;
  }
  const touchedAliases = new Set(tasksFile.tasks.map((task) => task.repo ?? "default"));
  const touched = entries.filter(([alias]) => touchedAliases.has(alias));
  return touched.length > 0 ? touched : entries;
}

async function ensureRunFeatureBranches(
  tasksFile: Pick<TasksFile, "tasks">,
  repos: ReposMap,
  log?: (message: string) => void,
): Promise<void> {
  for (const [, repo] of getTouchedRepoEntries(tasksFile, repos)) {
    await ensureFeatureBranch(repo.path, repo.feature_branch, repo.base_branch, { log });
  }
}

/** De-duplicates warnings, keeping them for the caller while forwarding each one once. */
function collectWarnings(forward?: (message: string) => void) {
  const warnings = new Set<string>();
  const warn = (message: string) => {
    if (!warnings.has(message)) {
      warnings.add(message);
      forward?.(message);
    }
  };
  return { warnings, warn };
}

/**
 * Resolves a config path (CLI override or env var) against the invoking cwd once so the
 * foreground commands, detached daemon spawn, and runs-dir lookup all read the same files.
 */
export function resolveConfigPath(configPath: string | undefined, cwd: string): string | undefined {
  if (configPath === undefined) {
    return undefined;
  }
  const trimmed = configPath.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const expanded = expandTilde(trimmed);
  if (isAbsolute(expanded)) {
    return expanded;
  }
  const relativeToCwd = resolve(cwd, expanded);
  if (existsSync(relativeToCwd)) {
    return relativeToCwd;
  }
  return resolve(expanded);
}

/**
 * Loads the base configuration used to start or resume execution of a run.
 *
 * Single-repo runs preserve their existing behavior (repo-local `.pato/gates.yaml`
 * plus an optional explicit gates config override). Multi-repo runs must start from
 * global + built-in defaults only: the orchestrator resolves each repository's own
 * `.pato/gates.yaml` on top of this base, and loading the primary repo's gates file
 * here would leak its engine/default/role settings into every other repository.
 */
function loadRunConfig(options: {
  repoRoot: string;
  runDir: string;
  isMultiRepo: boolean;
  globalConfigPath?: string;
  gatesConfigPath?: string;
  cliOverrides: CliConfigOverrides;
  warn: (message: string) => void;
}): ReturnType<typeof loadConfig> {
  if (!options.isMultiRepo) {
    return loadConfig({
      repoRoot: options.repoRoot,
      globalConfigPath: options.globalConfigPath,
      gatesConfigPath: options.gatesConfigPath,
      cliOverrides: options.cliOverrides,
      warn: options.warn,
    });
  }
  // Point loadConfig at a path inside the run directory that cannot be a repo-local
  // gates file so only global + built-in defaults are loaded. The missing-file warning
  // is expected here and intentionally suppressed; each repo's gates are resolved by
  // the orchestrator.
  return loadConfig({
    repoRoot: options.repoRoot,
    globalConfigPath: options.globalConfigPath,
    gatesConfigPath: join(options.runDir, ".pato-global-only-gates.yaml"),
    cliOverrides: options.cliOverrides,
    warn: () => {},
  });
}

function syncStateTasksWithTasksFile(state: StateFile, tasksFile: TasksFile): StateFile {
  const nextTasks: StateFile["tasks"] = {};
  for (const task of tasksFile.tasks) {
    nextTasks[task.id] = state.tasks[task.id] ?? createInitialTaskState(task.repo ?? "default");
  }
  return {
    ...state,
    tasks: nextTasks,
  };
}

async function handlePlan(
  args: string[],
  flags: Map<string, string | boolean>,
  multiFlags: Map<string, string[]>,
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr" | "spawnPlanner">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const promptArg = args.join(" ").trim();
  const specFileFlag = flags.get("--spec");
  let specFileContent = "";

  if (typeof specFileFlag === "string") {
    const resolvedSpecPath = resolve(deps.cwd, specFileFlag);
    if (!existsSync(resolvedSpecPath)) {
      throw new Error(`Spec file not found: ${resolvedSpecPath}`);
    }
    specFileContent = readFileSync(resolvedSpecPath, "utf-8").trim();
  }

  const specParts = [promptArg, specFileContent].filter((part) => part.length > 0);
  if (specParts.length === 0) {
    throw new Error('Usage: pato plan "<prompt>" [--spec <file>] [--base <branch>]');
  }
  const spec = specParts.join("\n\n");

  const workspaceFlag = flags.get("--workspace");
  if (typeof workspaceFlag === "string" && workspaceFlag.trim().length === 0) {
    throw new Error("--workspace must be a non-empty workspace name");
  }
  const resolvedRepoPaths = await resolvePlanRepoPaths({
    workspaceName: typeof workspaceFlag === "string" ? workspaceFlag : undefined,
    repoFlags: multiFlags.get("--repo") ?? [],
    cwd: deps.cwd,
    globalConfigPath: deps.globalConfigPath,
  });

  const baseFlag = flags.get("--base");
  const requestedBaseBranch =
    typeof baseFlag === "string" && baseFlag.trim().length > 0 ? baseFlag.trim() : undefined;

  // Validate every target repository before reserving a run directory so a bad path
  // never leaves behind an empty run.
  const validatedRepos: Array<{ alias: string; gitRoot: string; baseBranch: string }> = [];
  for (const [alias, repoPath] of Object.entries(resolvedRepoPaths)) {
    if (!existsSync(repoPath)) {
      throw new Error(`Repository "${alias}" path does not exist: ${repoPath}`);
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(repoPath).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw new Error(`Repository "${alias}" path is not a directory: ${repoPath}`);
    }
    let gitRoot: string | null;
    try {
      gitRoot = await getRepoRoot(repoPath);
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Repository "${alias}" at ${repoPath} could not be opened as a git repository: ${detail}`,
      );
    }
    if (gitRoot === null) {
      throw new Error(`Repository "${alias}" at ${repoPath} is not inside a git repository`);
    }
    let baseBranch: string;
    try {
      baseBranch = requestedBaseBranch ?? (await getCurrentBranch(gitRoot)) ?? "main";
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Repository "${alias}" at ${repoPath} could not resolve its base branch: ${detail}`,
      );
    }
    if (!(await branchExists(gitRoot, baseBranch))) {
      throw new Error(
        `Base branch "${baseBranch}" does not exist in repository "${alias}" at ${gitRoot}`,
      );
    }
    validatedRepos.push({ alias, gitRoot, baseBranch });
  }
  if (validatedRepos.length === 0) {
    throw new Error("No repositories resolved for pato plan");
  }

  const baseRunId = generateRunId(promptArg || specFileContent);
  const runsRoot = resolve(
    getRunsRoot({
      globalConfigPath: deps.globalConfigPath,
      runsDir: deps.runsDir,
    }),
  );
  const { runId, runDir } = reserveRunDir(runsRoot, baseRunId);
  const featureBranch = `feat/${runId}`;
  const logsDir = join(runDir, "logs");
  const statePath = join(runDir, "state.json");

  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(runDir, "spec.md"), `${spec}\n`, "utf-8");

  const repos: ReposMap = {};
  for (const { alias, gitRoot, baseBranch } of validatedRepos) {
    repos[alias] = {
      path: gitRoot,
      base_branch: baseBranch,
      feature_branch: featureBranch,
    };
  }
  const primaryRepo = repos.default ?? Object.values(repos)[0]!;
  const isSingleRepo = Object.keys(repos).length === 1;
  const planLogPath = getPlanLogPath(runDir);
  const foreground = flags.get("--foreground") === true;

  const initialState = createInitialPlanningState({
    runId,
    repos,
    isSingleRepo,
    repoRoot: primaryRepo.path,
    planLogPath,
    pid: foreground ? process.pid : null,
    autoPr: cliOverrides.autoPr,
  });
  writeStateAtomic(statePath, initialState);

  const autoApproveOptions = {
    repoRoot: primaryRepo.path,
    isMultiRepo: !isSingleRepo,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: deps.gatesConfigPath,
    cliOverrides,
  };

  if (foreground) {
    const shutdown = installShutdownSignalHandlers();
    try {
      await runPlanner({
        runDir,
        runId,
        spec,
        repos,
        isSingleRepo,
        globalConfigPath: deps.globalConfigPath,
        gatesConfigPath: deps.gatesConfigPath,
        cliOverrides,
        adapters: deps.adapters,
        pid: process.pid,
        planLogPath,
        warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
        signal: shutdown.controller.signal,
      });

      const planMd = readFileSync(join(runDir, "plan.md"), "utf-8");
      deps.stdout(planMd);
      const shortId = computeShortIdForRun(runsRoot, runId);
      deps.stdout(`\nRun ID: ${shortId} (${runId})\n`);
      if (
        shutdown.receivedSignal() === undefined &&
        readStateFile(statePath).status === "awaiting_approval" &&
        resolveAutoApprove(autoApproveOptions)
      ) {
        deps.stdout("Status: auto-approved; executing in the foreground\n");
        // Execution gets the default signal behavior, as with `pato approve --foreground`.
        shutdown.dispose();
        const result = await executeApproveRun({
          ...deps,
          runId,
          runsDir: runsRoot,
          cliOverrides,
          log: deps.stdout,
          warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
        });
        deps.stdout(`Run "${result.runId}" finished with status: ${result.status}\n`);
        return 0;
      }
      deps.stdout(`Status: awaiting_approval (run \`pato approve ${shortId}\` to start)\n`);
      return 0;
    } catch (err) {
      // runPlanner has already persisted the failure state and awaited adapter
      // cleanup by the time it throws. Preserve the shell-style exit status for
      // an interrupted foreground plan while keeping exit 1 for real failures.
      const receivedSignal = shutdown.receivedSignal();
      if (receivedSignal !== undefined) {
        return exitCodeForShutdownSignal(receivedSignal);
      }
      throw err;
    } finally {
      shutdown.dispose();
    }
  }

  // Prevent the detached worker from writing state before this process records
  // its PID. The worker waits for this marker to disappear before starting.
  const pidHandoffMarkerPath = join(runDir, PLAN_PID_HANDOFF_MARKER);
  writeFileSync(pidHandoffMarkerPath, `${process.pid}\n`, "utf-8");
  let pid: number;
  try {
    try {
      pid = deps.spawnPlanner({
        repoRoot: primaryRepo.path,
        runDir,
        runId,
        runsDir: runsRoot,
        cliOverrides,
        globalConfigPath: deps.globalConfigPath,
        gatesConfigPath: deps.gatesConfigPath,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      try {
        const current = readStateFile(statePath);
        writeStateAtomic(statePath, {
          ...current,
          status: "planning_failed",
          stage: "done",
          planning_error: message,
          plan_log: planLogPath,
          pid: null,
        });
      } catch {
        // Best-effort state transition; preserve the original spawn error.
      }
      throw err;
    }

    const current = readStateFile(statePath);
    if (current.status === "planning" && current.pid === null) {
      writeStateAtomic(statePath, { ...current, pid });
    }
  } finally {
    try {
      rmSync(pidHandoffMarkerPath, { force: true });
    } catch {
      // Best-effort handoff cleanup; the worker also clears the marker once
      // this process is no longer alive.
    }
  }

  const shortId = computeShortIdForRun(runsRoot, runId);
  deps.stdout(`Run ID: ${shortId} (${runId})\n`);
  deps.stdout(`Status: planning (pid ${pid})\n`);
  deps.stdout(`Logs:   ${planLogPath}\n`);
  deps.stdout(
    `Check progress with \`pato list\` or \`pato status ${shortId}\`, then view the plan with \`pato show ${shortId}\`.\n`,
  );
  let autoApprove = false;
  try {
    autoApprove = resolveAutoApprove(autoApproveOptions);
  } catch {
    // Malformed config fails inside the worker, which records the planning error.
  }
  if (autoApprove) {
    deps.stdout("Auto-approve is enabled: execution will start automatically after planning.\n");
  }
  return 0;
}

async function handleReplan(
  args: string[],
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const rawRunId = args[0];
  const feedback = args.slice(1).join(" ").trim();
  if (!rawRunId || !feedback) {
    throw new Error('Usage: pato replan <run-id> "<feedback>"');
  }

  const { runId, paths, state } = loadRunByInput(rawRunId, deps);
  if (state.status !== "awaiting_approval") {
    throw new Error(
      `Cannot replan run "${runId}": status is "${state.status}" (must be "awaiting_approval")`,
    );
  }

  const existingTasks = TasksFileSchema.parse(JSON.parse(readFileSync(paths.tasksPath, "utf-8")));
  const recordedRepoRoot =
    state.repo_root ??
    existingTasks.repo_root ??
    existingTasks.repos?.default?.path ??
    (existingTasks.repos !== undefined ? Object.values(existingTasks.repos)[0]?.path : undefined);
  const repoRoot = await resolveRunRepoRoot(runId, recordedRepoRoot, deps.cwd);
  const spec = existsSync(paths.specPath) ? readFileSync(paths.specPath, "utf-8") : "";

  const config = loadConfig({
    repoRoot,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: deps.gatesConfigPath,
    cliOverrides,
    warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
  });

  const plannerAdapter = deps.adapters.get(config.roles.planner.harness);
  const contextFiles = loadContextFiles(repoRoot, config.defaults.context_files);
  const replanPrompt = buildReplanPrompt({
    spec,
    existingTasks,
    feedback,
    contextFiles,
  });

  const logsDir = join(paths.runDir, "logs");
  mkdirSync(logsDir, { recursive: true });

  const plannerResult = await plannerAdapter.run({
    cwd: repoRoot,
    model: config.roles.planner.model,
    tools: config.roles.planner.tools,
    mcpTools: config.roles.planner.mcp_tools,
    systemPrompt: getSystemPrompt("planner"),
    prompt: replanPrompt,
    maxTurns: config.roles.planner.max_turns,
    idleTimeoutSec: config.roles.planner.idle_timeout_sec,
    thinking: config.roles.planner.thinking,
    logPath: join(logsDir, "planner.jsonl"),
  });

  if (plannerResult.timedOut) {
    throw new Error(`Planner timed out after ${config.roles.planner.idle_timeout_sec}s`);
  }
  if (plannerResult.exitCode !== 0) {
    throw new Error(
      `Planner failed with exit code ${plannerResult.exitCode}: ${plannerResult.rawOutput.trim()}`,
    );
  }

  const rawTasksFile = PlannerOutputSchema.parse(
    await parseOrRepairStructuredOutput(plannerResult.rawOutput, PlannerOutputSchema, {
      adapter: plannerAdapter,
      cwd: repoRoot,
      model: config.roles.planner.model,
      idleTimeoutSec: config.roles.planner.idle_timeout_sec,
      thinking: config.roles.planner.thinking,
      systemPrompt: getSystemPrompt("planner"),
      repairLogPath: join(logsDir, "planner-repair.jsonl"),
    }),
  );
  const prepared = prepareDag(rawTasksFile.tasks);
  const isMultiRepoRun =
    existingTasks.repos !== undefined && Object.keys(existingTasks.repos).length > 1;
  const updatedTasksFile: TasksFile = TasksFileSchema.parse({
    run_id: existingTasks.run_id,
    base_branch: existingTasks.base_branch,
    feature_branch: existingTasks.feature_branch,
    ...(isMultiRepoRun ? {} : { repo_root: repoRoot }),
    ...(existingTasks.repos !== undefined ? { repos: existingTasks.repos } : {}),
    tasks: prepared.tasks,
  });

  const planMd = renderPlanMarkdown(updatedTasksFile, prepared);
  writeFileSync(paths.tasksPath, `${JSON.stringify(updatedTasksFile, null, 2)}\n`, "utf-8");
  writeFileSync(paths.planPath, planMd, "utf-8");

  const updatedState: StateFile = {
    ...createInitialState(updatedTasksFile, "awaiting_approval", null),
    ...(state.auto_pr !== undefined ? { auto_pr: state.auto_pr } : {}),
  };
  writeStateAtomic(paths.statePath, updatedState);

  deps.stdout(planMd);
  deps.stdout(`\nUpdated Run ID: ${runId}\n`);
  return 0;
}

/** Inputs shared by the programmatic run actions behind the CLI and `pato ui`. */
export interface RunActionOptions {
  /** Full run ID or short hash prefix. */
  runId: string;
  cwd: string;
  globalConfigPath?: string;
  runsDir?: string;
  log?: (text: string) => void;
  warn?: (message: string) => void;
}

export interface EngineRunActionOptions extends RunActionOptions {
  adapters: AdapterRegistry;
  gatesConfigPath?: string;
  cliOverrides?: CliConfigOverrides;
}

/** Validates an approvable run, normalizes its task files, and ensures its feature branches. */
async function prepareApproval(options: RunActionOptions) {
  const loaded = loadRunByInput(options.runId, options);
  const { runsRoot, runId, paths } = loaded;
  let state = loaded.state;

  if (state.status === "running" && isPidAlive(state.pid)) {
    throw new Error(`Run "${runId}" is already running (pid ${state.pid})`);
  }
  if (state.status !== "awaiting_approval") {
    const shortId = computeShortIdForRun(runsRoot, state.run_id, runId);
    throw new Error(
      `Cannot approve run "${runId}": status is "${state.status}" (expected "awaiting_approval"; use \`pato resume ${shortId}\` to continue an interrupted run)`,
    );
  }

  // Re-validate tasks.json from disk in case the user edited it manually
  const diskTasksFile = TasksFileSchema.parse(JSON.parse(readFileSync(paths.tasksPath, "utf-8")));
  const { repos, isMultiRepo, primaryRepoRoot } = await resolveRunRepos(
    runId,
    state,
    diskTasksFile,
    options.cwd,
  );
  const prepared = prepareDag(diskTasksFile.tasks);
  const { repo_root: _diskRepoRoot, ...tasksWithoutRepoRoot } = diskTasksFile;
  const validatedTasksFile: TasksFile = {
    ...tasksWithoutRepoRoot,
    ...(isMultiRepo ? {} : { repo_root: primaryRepoRoot }),
    tasks: prepared.tasks,
  };

  // Persist normalized tasks.json and updated plan.md if overlaps were auto-serialized
  writeFileSync(paths.tasksPath, `${JSON.stringify(validatedTasksFile, null, 2)}\n`, "utf-8");
  writeFileSync(paths.planPath, renderPlanMarkdown(validatedTasksFile, prepared), "utf-8");

  state = syncStateTasksWithTasksFile(state, validatedTasksFile);
  if (isMultiRepo) {
    delete state.repo_root;
  } else {
    state.repo_root = primaryRepoRoot;
  }

  // Ensure feature branch exists from base_branch in every touched repo
  await ensureRunFeatureBranches(validatedTasksFile, repos, (msg) => options.log?.(`${msg}\n`));

  return {
    runsRoot,
    runId,
    paths,
    state,
    isMultiRepo,
    primaryRepoRoot,
    repoRootPatch: isMultiRepo ? {} : { repo_root: primaryRepoRoot },
  };
}

/** Approves a run and executes it in this process (`pato approve --foreground`). */
export async function executeApproveRun(
  options: EngineRunActionOptions,
): Promise<{ runId: string; status: RunStatus }> {
  const { runId, paths, state, isMultiRepo, primaryRepoRoot, repoRootPatch } =
    await prepareApproval(options);
  writeStateAtomic(paths.statePath, {
    ...state,
    ...repoRootPatch,
    status: "running",
    stage: "executing",
    error: null,
    pid: process.pid,
  });

  const cliOverrides = options.cliOverrides ?? {};
  const config = loadRunConfig({
    repoRoot: primaryRepoRoot,
    runDir: paths.runDir,
    isMultiRepo,
    globalConfigPath: options.globalConfigPath,
    gatesConfigPath: options.gatesConfigPath,
    cliOverrides,
    warn: (msg) => options.warn?.(msg),
  });

  const result = await runOrchestrator({
    repoRoot: primaryRepoRoot,
    runDir: paths.runDir,
    config,
    adapters: options.adapters,
    pid: process.pid,
    log: (msg) => options.log?.(`[${new Date().toISOString()}] ${msg}\n`),
    globalConfigPath: options.globalConfigPath,
    gatesConfigPath: isMultiRepo ? undefined : options.gatesConfigPath,
    cliOverrides,
  });
  return { runId, status: result.state.status };
}

/** Approves a run and hands execution to a detached `_daemon`. */
async function startApprovedRunDaemon(
  options: RunActionOptions & {
    gatesConfigPath?: string;
    cliOverrides: CliConfigOverrides;
    spawnDaemon: (opts: SpawnDaemonOptions) => number;
  },
): Promise<{ runId: string; pid: number; daemonLogPath: string }> {
  const { runsRoot, runId, paths, state, isMultiRepo, primaryRepoRoot, repoRootPatch } =
    await prepareApproval(options);
  const pid = options.spawnDaemon({
    repoRoot: primaryRepoRoot,
    runDir: paths.runDir,
    runId,
    runsDir: runsRoot,
    cliOverrides: options.cliOverrides,
    globalConfigPath: options.globalConfigPath,
    gatesConfigPath: isMultiRepo ? undefined : options.gatesConfigPath,
  });

  writeStateAtomic(paths.statePath, {
    ...state,
    ...repoRootPatch,
    status: "running",
    stage: "executing",
    error: null,
    pid,
  });

  return { runId, pid, daemonLogPath: join(paths.runDir, "logs", "daemon.log") };
}

async function handleApprove(
  args: string[],
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr" | "spawnDaemon">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const rawRunId = args[0];
  if (!rawRunId) {
    throw new Error("Usage: pato approve <run-id> [--foreground]");
  }

  const options = { ...deps, runId: rawRunId, log: deps.stdout };
  if (flags.get("--foreground") === true) {
    const result = await executeApproveRun({
      ...options,
      cliOverrides,
      warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
    });
    deps.stdout(`Run "${result.runId}" finished with status: ${result.status}\n`);
    return 0;
  }

  const { runId, pid, daemonLogPath } = await startApprovedRunDaemon({
    ...options,
    cliOverrides,
  });
  deps.stdout(`Approved run "${runId}". Daemon started (pid ${pid}).\nLogs: ${daemonLogPath}\n`);
  return 0;
}

async function handleList(
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "cwd" | "stdout">> &
    Pick<CliDependencies, "globalConfigPath" | "runsDir">,
): Promise<number> {
  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });

  if (flags.get("--here") === true) {
    const currentRepoRoot = await getRepoRoot(deps.cwd);
    if (currentRepoRoot === null) {
      throw new Error("Cannot use --here: current directory is not inside a git repository");
    }
    const runs = listRuns(runsRoot, { repoRoot: currentRepoRoot });
    if (flags.get("--json") === true) {
      deps.stdout(`${JSON.stringify(runs, null, 2)}\n`);
      return 0;
    }
    deps.stdout(formatRunsTable(runs));
    return 0;
  }

  const runs = listRuns(runsRoot);
  if (flags.get("--json") === true) {
    deps.stdout(`${JSON.stringify(runs, null, 2)}\n`);
    return 0;
  }
  deps.stdout(formatRunsTable(runs));
  return 0;
}

/**
 * Renders one run's detailed status: the `formatStatusTable` view, or the single-run JSON payload
 * (`{ ...state, repo_root?, repos?, pid_alive, short_id }`) when `json` is set. Shared by the
 * explicit `pato status <run-id>` path and the bare `pato status` single-run views so both print
 * identical output. `dirName` is the run directory name under `runsRoot`.
 */
function renderSingleRunStatus(
  runsRoot: string,
  dirName: string,
  state: StateFile,
  json: boolean,
): string {
  const pidAlive = isPidAlive(state.pid);
  const shortId = computeShortIdForRun(runsRoot, state.run_id, dirName);
  const tasksPath = join(getRunDir(runsRoot, dirName), "tasks.json");

  let tasksFile: TasksFile | undefined;
  if (existsSync(tasksPath)) {
    try {
      tasksFile = TasksFileSchema.parse(JSON.parse(readFileSync(tasksPath, "utf-8")));
    } catch {
      // Ignore malformed tasks.json during status display
    }
  }

  if (json) {
    const repoRoot = state.repo_root ?? tasksFile?.repo_root;
    const repos = state.repos ?? tasksFile?.repos;
    const payload = {
      ...state,
      ...(repoRoot !== undefined ? { repo_root: repoRoot } : {}),
      ...(repos !== undefined ? { repos } : {}),
      pid_alive: pidAlive,
      short_id: shortId,
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  return formatStatusTable(state, pidAlive, tasksFile, { shortId });
}

/**
 * `pato status [<run-id>] [--all] [--json]`.
 *
 * With `<run-id>`, shows that run (resolved across all stored runs). Without it, runs are scoped to
 * the current git repo (all repos with `--all` or outside a repo) and shows:
 * - one active run: its detailed view (same as `pato status <run-id>`);
 * - several active runs: a compact dashboard (or a JSON array with `--json`);
 * - no active runs: the most recent run in scope, with a note in human mode;
 * - no runs in scope: `No runs found.` (or `[]` with `--json`).
 */
async function handleStatus(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "cwd" | "stdout">> &
    Pick<CliDependencies, "globalConfigPath" | "runsDir">,
): Promise<number> {
  const rawRunId = args[0];
  const json = flags.get("--json") === true;
  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });

  if (rawRunId !== undefined) {
    const { runId, state } = loadRunByInput(rawRunId, {
      globalConfigPath: deps.globalConfigPath,
      runsDir: deps.runsDir,
    });
    deps.stdout(renderSingleRunStatus(runsRoot, runId, state, json));
    return 0;
  }

  const currentRepoRoot = flags.get("--all") === true ? null : await getRepoRoot(deps.cwd);
  const canonicalRepoRoot =
    currentRepoRoot === null ? undefined : canonicalizePath(currentRepoRoot);

  // Short IDs span every stored run (before repo scoping) so displayed IDs stay unambiguous.
  const allStored = [...readStoredRuns(runsRoot)];
  const shortIds = formatShortIds(allStored.map(({ state }) => state.run_id));

  const scopedRuns = allStored
    .map((stored) => ({
      ...stored,
      metadata: readRunRepoMetadata(getRunDir(runsRoot, stored.dirName), stored.state),
    }))
    .filter(
      (run) =>
        canonicalRepoRoot === undefined || runMatchesRepoRoot(run.metadata, canonicalRepoRoot),
    )
    .sort((a, b) => compareRunStarts(a.state, b.state));

  if (scopedRuns.length === 0) {
    deps.stdout(json ? "[]\n" : "No runs found.\n");
    return 0;
  }

  const activeRuns = scopedRuns.filter((run) => isActiveRunStatus(run.state.status));

  if (activeRuns.length === 1) {
    const [active] = activeRuns;
    deps.stdout(renderSingleRunStatus(runsRoot, active!.dirName, active!.state, json));
    return 0;
  }

  if (activeRuns.length > 1) {
    if (json) {
      const payload = activeRuns.map(({ dirName, state, metadata }) => ({
        run_id: state.run_id,
        short_id: shortIds.get(state.run_id) ?? computeRunHash(state.run_id).slice(0, 7),
        repo: formatRunRepoLabel(metadata),
        status: state.status,
        display_status: formatRunStatus(state),
        stage: state.stage,
        progress: formatRunProgress(state),
        started_at: state.started_at,
        updated_at: state.updated_at,
        goal: readRunGoal(getRunDir(runsRoot, dirName)),
        pid: state.pid,
        pid_alive: isPidAlive(state.pid),
        ...(metadata.repoRoot !== undefined ? { repo_root: metadata.repoRoot } : {}),
        ...(metadata.repos !== undefined ? { repos: metadata.repos } : {}),
        tasks: state.tasks,
      }));
      deps.stdout(`${JSON.stringify(payload, null, 2)}\n`);
      return 0;
    }

    const entries: ActiveRunDashboardEntry[] = activeRuns.map(({ dirName, state, metadata }) => ({
      run_id: state.run_id,
      status: state.status,
      merged_at: state.merged_at,
      progress: formatRunProgress(state),
      started_at: state.started_at,
      repo: formatRunRepoLabel(metadata),
      goal: readRunGoal(getRunDir(runsRoot, dirName)),
    }));
    deps.stdout(formatActiveRunsDashboard(entries, { shortIds }));
    return 0;
  }

  // No active runs in scope: fall back to the most recent run in scope.
  const latest = scopedRuns[0]!;
  const view = renderSingleRunStatus(runsRoot, latest.dirName, latest.state, json);
  deps.stdout(json ? view : `No active runs — showing most recent\n\n${view}`);
  return 0;
}

export function handleShow(
  args: string[],
  deps: Required<Pick<CliDependencies, "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "runsDir">,
): number {
  const rawRunId = args[0];
  if (!rawRunId) {
    throw new Error("Usage: pato show <run-id>");
  }

  const { runsRoot, runId, paths, state } = loadRunByInput(rawRunId, deps);
  const shortId = computeShortIdForRun(runsRoot, state.run_id, runId);

  if (state.status === "planning") {
    const lines = [
      `Planning is still in progress for run "${runId}" (${shortId}) (status: planning).`,
      `Started:   ${formatLocalTimestamp(state.started_at)}`,
    ];
    if (state.pid !== null) {
      const liveness = isPidAlive(state.pid)
        ? `alive (pid ${state.pid})`
        : `exited (stale pid ${state.pid})`;
      lines.push(`Planner:   ${liveness}`);
    }
    if (typeof state.plan_log === "string" && state.plan_log.length > 0) {
      lines.push(`Plan Log:  ${state.plan_log}`);
    }
    lines.push(`Check progress with: pato status ${shortId}`);
    deps.stdout(`${lines.join("\n")}\n`);
    return 0;
  }

  if (state.status === "planning_failed") {
    const planningError = state.planning_error ?? state.error ?? "Unknown planning error";
    const lines = [
      `Planning failed for run "${runId}" (${shortId}) (status: planning_failed).`,
      `Started:   ${formatLocalTimestamp(state.started_at)}`,
      `Planning Error: ${planningError}`,
    ];
    if (typeof state.plan_log === "string" && state.plan_log.length > 0) {
      lines.push(`Plan Log:  ${state.plan_log}`);
    }
    deps.stderr(`${lines.join("\n")}\n`);
    return 1;
  }

  if (!existsSync(paths.planPath)) {
    throw new Error(
      `Plan file not found for run "${runId}" (status "${state.status}"): ${paths.planPath}`,
    );
  }

  const headerLines = [
    `Run:       ${state.run_id} (${shortId})`,
    `Status:    ${formatRunStatus(state)}`,
    `Started:   ${formatLocalTimestamp(state.started_at)}`,
    `Updated:   ${formatLocalTimestamp(state.updated_at)}`,
  ];
  if (state.merged_at) {
    headerLines.push(`Merged:    ${formatLocalTimestamp(state.merged_at)}`);
  }
  if (typeof state.pr_created_at === "string" && state.pr_created_at.length > 0) {
    headerLines.push(`PR Created: ${formatLocalTimestamp(state.pr_created_at)}`);
  }

  const planText = readFileSync(paths.planPath, "utf-8");
  deps.stdout(`${headerLines.join("\n")}\n\n${planText}`);
  return 0;
}

/** Task IDs from `tasks.json`, in plan order. Missing or malformed files yield `undefined`. */
function readLogTaskOrder(runDir: string): string[] | undefined {
  const tasksPath = join(runDir, "tasks.json");
  if (!existsSync(tasksPath)) {
    return undefined;
  }
  try {
    const parsed = TasksFileBaseSchema.safeParse(JSON.parse(readFileSync(tasksPath, "utf-8")));
    return parsed.success ? parsed.data.tasks.map((task) => task.id) : undefined;
  } catch {
    return undefined;
  }
}

/** Reads a value flag given as `--long`/`--long=value` or `-s`/`-s=value`; both forms must agree. */
function readLogValueFlag(
  flags: Map<string, string | boolean>,
  longName: string,
  shortName: string,
): string | undefined {
  const longValue = flags.get(longName);
  const shortValue = flags.get(shortName);
  if (typeof longValue === "boolean" || typeof shortValue === "boolean") {
    throw new Error(
      `Missing value for flag ${typeof longValue === "boolean" ? longName : shortName}`,
    );
  }
  if (longValue !== undefined && shortValue !== undefined && longValue !== shortValue) {
    throw new Error(
      `Conflicting values for ${longName} and ${shortName}: "${longValue}" and "${shortValue}"`,
    );
  }
  return longValue ?? shortValue;
}

/** Reads a boolean flag given in long and/or short form. */
function readLogBooleanFlag(
  flags: Map<string, string | boolean>,
  longName: string,
  shortName?: string,
): boolean {
  return flags.get(longName) === true || (shortName !== undefined && flags.get(shortName) === true);
}

/** Strict non-negative integer parser for `--tail` (rejects `-1`, `1.5`, `abc`, ``). */
function parseLogTail(raw: string): number {
  const trimmed = raw.trim();
  const value = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`--tail must be a non-negative integer, got "${raw}"`);
  }
  return value;
}

/**
 * `pato logs [<run-id>] [options]`: lists, prints, or follows the agent (JSONL) and daemon (text)
 * logs of one run. See `pato help logs` for the flags.
 */
async function handleLogs(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "stdout" | "stderr">> &
    Pick<
      CliDependencies,
      "globalConfigPath" | "runsDir" | "isTTY" | "env" | "signal" | "followPollIntervalMs"
    >,
): Promise<number> {
  if (args.length > 1) {
    throw new Error(`Unexpected argument "${args[1]}". Usage: pato logs [<run-id>] [options]`);
  }

  // ---- Target run ----------------------------------------------------------
  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const rawRunId = args[0];
  let targetRunId: string | undefined = rawRunId;
  if (rawRunId === undefined) {
    targetRunId = findDefaultLogsRunId(runsRoot) ?? undefined;
    if (targetRunId === undefined) {
      throw new Error(`No pato runs found in ${runsRoot}`);
    }
  }
  const { runId, paths } = loadRunByInput(targetRunId, deps);

  // ---- Flags ---------------------------------------------------------------
  const roleFlag = readLogValueFlag(flags, "--role", "-r");
  const daemonFlag = readLogBooleanFlag(flags, "--daemon");
  let role: FilterableLogRole | undefined =
    roleFlag === undefined ? undefined : parseLogRole(roleFlag);
  if (daemonFlag) {
    if (role !== undefined && role !== "daemon") {
      throw new Error(`--daemon conflicts with --role ${role}. Use one or the other.`);
    }
    role = "daemon";
  }

  const taskFlag = readLogValueFlag(flags, "--task", "-t");
  let taskId: string | undefined;
  if (taskFlag !== undefined) {
    taskId = taskFlag.trim();
    if (taskId.length === 0) {
      throw new Error("--task must be a non-empty task ID");
    }
  }

  const tailFlag = readLogValueFlag(flags, "--tail", "-n");
  const tail = tailFlag === undefined ? undefined : parseLogTail(tailFlag);

  const list = readLogBooleanFlag(flags, "--list", "-l");
  const pathOnly = readLogBooleanFlag(flags, "--path");
  const verbose = readLogBooleanFlag(flags, "--verbose", "-v");
  const raw = readLogBooleanFlag(flags, "--raw");
  const follow = readLogBooleanFlag(flags, "--follow", "-f");

  if (list && pathOnly) {
    throw new Error("--list and --path cannot be used together");
  }
  const discoveryFlag = list ? "--list" : pathOnly ? "--path" : undefined;
  if (discoveryFlag !== undefined && follow) {
    throw new Error(`${discoveryFlag} cannot be combined with --follow`);
  }
  if (discoveryFlag !== undefined) {
    const contentFlags = [
      raw ? "--raw" : undefined,
      verbose ? "--verbose" : undefined,
      tail !== undefined ? "--tail" : undefined,
    ].filter((name): name is string => name !== undefined);
    if (contentFlags.length > 0) {
      throw new Error(
        `${discoveryFlag} cannot be combined with ${contentFlags.join(", ")} (it does not print log contents)`,
      );
    }
  }

  const filterParts: string[] = [];
  if (role !== undefined) {
    filterParts.push(daemonFlag ? "--daemon" : `--role ${role}`);
  }
  if (taskId !== undefined) {
    filterParts.push(`--task ${taskId}`);
  }
  const hasExplicitFilter = filterParts.length > 0;

  const taskOrder = readLogTaskOrder(paths.runDir);
  const color = shouldUseColor({
    isTTY: deps.isTTY ?? Boolean(process.stdout.isTTY),
    env: deps.env ?? process.env,
    raw,
  });

  // ---- --follow ------------------------------------------------------------
  if (follow) {
    // Without an injected signal, Ctrl-C (SIGINT) / SIGTERM end the follow cleanly with exit 0.
    const ownController = deps.signal === undefined ? new AbortController() : undefined;
    const onShutdownSignal = (): void => ownController?.abort();
    if (ownController !== undefined) {
      process.once("SIGINT", onShutdownSignal);
      process.once("SIGTERM", onShutdownSignal);
    }
    try {
      await followRunLogs({
        runDir: paths.runDir,
        statePath: paths.statePath,
        role,
        taskId,
        raw,
        verbose,
        color,
        tail,
        taskOrder,
        stdout: deps.stdout,
        signal: deps.signal ?? ownController?.signal,
        pollIntervalMs: deps.followPollIntervalMs,
      });
    } finally {
      if (ownController !== undefined) {
        process.removeListener("SIGINT", onShutdownSignal);
        process.removeListener("SIGTERM", onShutdownSignal);
      }
    }
    return 0;
  }

  // ---- Discovery & filtering -----------------------------------------------
  const entries = discoverRunLogs(paths.runDir, { taskOrder });
  const matched = filterRunLogs(entries, { role, taskId });

  if (matched.length === 0) {
    if (hasExplicitFilter || pathOnly) {
      const message = hasExplicitFilter
        ? `No log files match ${filterParts.join(" ")} for run "${runId}".`
        : `No log files found for run "${runId}".`;
      throw new Error(message);
    }
    deps.stdout(`No log files found for run "${runId}".\n`);
    return 0;
  }

  if (list) {
    deps.stdout(formatLogListTable(matched));
    return 0;
  }
  if (pathOnly) {
    deps.stdout(formatLogPaths(matched));
    return 0;
  }

  // ---- Static output -------------------------------------------------------
  let exitCode = 0;
  let wroteAnything = false;
  for (const entry of matched) {
    let content: string;
    try {
      content = readFileSync(entry.path, "utf-8");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.stderr(`Warning: could not read ${entry.path}: ${message}\n`);
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        exitCode = 1;
      }
      continue;
    }

    const body = renderLogContent(content, {
      format: entry.format,
      raw,
      verbose,
      color,
      tail,
    });

    if (raw) {
      // Emit each body exactly as rendered: no separators, so unterminated (partially written)
      // final lines are not altered.
      if (body.length > 0) {
        deps.stdout(body);
      }
      continue;
    }

    if (wroteAnything) {
      deps.stdout("\n");
    }
    const modelResult = extractActualModel(content, entry.format);
    const header = formatLogHeader(entry, matched, { modelResult });
    deps.stdout(`${styleLogHeader(header, color)}\n`);
    if (body.length > 0) {
      deps.stdout(body.endsWith("\n") ? body : `${body}\n`);
    }
    wroteAnything = true;
  }
  return exitCode;
}

/** `pato ui [status|stop|logs]`: starts or manages the web UI and API server. */
async function handleUi(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "cwd" | "stdout" | "stderr">> &
    Pick<
      CliDependencies,
      "globalConfigPath" | "runsDir" | "stateDir" | "env" | "signal" | "uiStaticDir"
    >,
): Promise<number> {
  const usage = "Usage: pato ui [status|stop|logs] [options]";
  const [action, extraArg] = args;
  const isSubAction = action === "status" || action === "stop" || action === "logs";
  const unexpected = action !== undefined && !isSubAction ? action : extraArg;
  if (unexpected !== undefined) {
    throw new Error(`Unexpected argument "${unexpected}". ${usage}`);
  }
  const stateDir = resolveStateDir({ stateDir: deps.stateDir, env: deps.env });

  if (isSubAction) {
    const startFlag = ["--port", "--host", "--foreground", "-f"].find((name) => flags.has(name));
    if (startFlag !== undefined) {
      throw new Error(`${startFlag} does not apply to "pato ui ${action}". ${usage}`);
    }
  }

  if (action === "status") {
    const inspection = inspectUiState(stateDir, { isPidAlive });
    if (inspection.running) {
      const { pid, url, logPath } = inspection.state;
      deps.stdout(`Pato UI is running.\nPID: ${pid}\nURL: ${url}\nLog: ${logPath}\n`);
    } else {
      const stale = inspection.staleRemoved ? " (removed stale metadata)" : "";
      deps.stdout(`Pato UI is stopped${stale}.\nLog: ${inspection.logPath}\n`);
    }
    return 0;
  }

  if (action === "stop") {
    const result = await stopUiServer({ stateDir, isPidAlive });
    if (result.status === "not_running") {
      const stale = result.staleRemoved ? " (removed stale metadata)" : "";
      deps.stdout(`Pato UI is not running${stale}.\n`);
      return 0;
    }
    if (result.status === "timeout") {
      deps.stderr(`Error: Pato UI (pid ${result.state.pid}) did not exit after SIGTERM.\n`);
      return 1;
    }
    deps.stdout(`Stopped Pato UI (pid ${result.state.pid}).\n`);
    return 0;
  }

  if (action === "logs") {
    const lines = parseLogTail(readLogValueFlag(flags, "--tail", "-n") ?? "50");
    const logPath = getUiLogPath(stateDir);
    // `readLogTail` would return the whole file for 0 lines.
    if (lines === 0) return 0;
    const tail = readLogTail(logPath, lines);
    if (!tail) {
      deps.stdout(`No UI log output yet. Log: ${logPath}\n`);
    } else {
      deps.stdout(tail.endsWith("\n") ? tail : `${tail}\n`);
    }
    return 0;
  }

  const portFlag = String(flags.get("--port") ?? "4242");
  const port = Number(portFlag);
  if (!/^[0-9]+$/.test(portFlag) || port < 1 || port > 65535) {
    throw new Error(`--port must be an integer between 1 and 65535, got "${portFlag}"`);
  }
  const host = String(flags.get("--host") ?? "127.0.0.1");
  if (host.trim().length === 0) {
    throw new Error("--host must be a non-empty address");
  }

  const warnIfBundleMissing = (): void => {
    const warning = getMissingUiBundleWarning(deps.uiStaticDir);
    if (warning !== null) deps.stderr(warning);
  };

  if (flags.get("--foreground") !== true && flags.get("-f") !== true) {
    const result = await startUiDetached({
      host,
      port,
      stateDir,
      cliEntryPath: fileURLToPath(import.meta.url),
      cwd: deps.cwd,
      runsDir: deps.runsDir,
      globalConfigPath: deps.globalConfigPath,
      staticDir: deps.uiStaticDir,
      env: deps.env,
      isPidAlive,
    });
    if (result.status === "failed") {
      const cause =
        result.reason === "exited"
          ? `exited with code ${result.exitCode}`
          : "did not become healthy in time";
      deps.stderr(
        `Error: Pato UI server ${cause}. Log: ${result.logPath}\n${result.logTail ?? ""}`,
      );
      return 1;
    }
    const { url, pid, logPath } = result.state;
    if (result.status === "already_running") {
      deps.stdout(`Pato UI is already running at ${url} (pid ${pid}).\n`);
      return 0;
    }
    // The server's own warning only reaches its log file.
    warnIfBundleMissing();
    deps.stdout(
      `Pato UI server listening at ${url}\nPID: ${pid}\nLog: ${logPath}\nStop it with: pato ui stop\n`,
    );
    return 0;
  }

  const ownController = deps.signal === undefined ? new AbortController() : undefined;
  const onShutdownSignal = (): void => ownController?.abort();
  if (ownController !== undefined) {
    process.once("SIGINT", onShutdownSignal);
    process.once("SIGTERM", onShutdownSignal);
  }
  try {
    const handle = startUiServer({
      port,
      host,
      staticDir: deps.uiStaticDir,
      runsDir: deps.runsDir,
      globalConfigPath: deps.globalConfigPath,
      signal: deps.signal ?? ownController?.signal,
    });
    warnIfBundleMissing();
    deps.stdout(`Pato UI server listening at ${handle.url}\n`);
    await handle.closed;
  } finally {
    removeUiStateIfOwned(stateDir, process.pid);
    if (ownController !== undefined) {
      process.removeListener("SIGINT", onShutdownSignal);
      process.removeListener("SIGTERM", onShutdownSignal);
    }
  }
  return 0;
}

async function handleResume(
  args: string[],
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr" | "spawnDaemon">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const rawRunId = args[0];
  if (!rawRunId) {
    throw new Error("Usage: pato resume <run-id> [--foreground]");
  }

  const loaded = loadRunByInput(rawRunId, deps);
  const { runsRoot, runId, paths } = loaded;
  let state = loaded.state;

  if (state.status === "running" && isPidAlive(state.pid)) {
    throw new Error(`Run "${runId}" is already running (pid ${state.pid})`);
  }
  if (state.status === "planning" || state.status === "planning_failed") {
    throw new Error(
      `Cannot resume run "${runId}": status is "${state.status}" (planning must complete before resuming)`,
    );
  }

  const rawTasksJson = JSON.parse(readFileSync(paths.tasksPath, "utf-8")) as Record<
    string,
    unknown
  >;
  const parsedTasksFile = TasksFileSchema.parse(rawTasksJson);
  // Validate and resolve the repository before touching tasks.json so a rejected
  // resume leaves the user-edited file (including extra annotations) untouched.
  validateDag(parsedTasksFile.tasks);
  const { repos, isMultiRepo, primaryRepoRoot } = await resolveRunRepos(
    runId,
    state,
    parsedTasksFile,
    deps.cwd,
  );
  const { repo_root: _parsedRepoRoot, ...parsedWithoutRepoRoot } = parsedTasksFile;
  const tasksFile: TasksFile = {
    ...parsedWithoutRepoRoot,
    ...(isMultiRepo ? {} : { repo_root: primaryRepoRoot }),
  };
  if (isMultiRepo && rawTasksJson.repo_root !== undefined) {
    // Multi-repo runs record repo_root only under repos, never at the top level.
    const { repo_root: _droppedRepoRoot, ...rest } = rawTasksJson;
    writeFileSync(paths.tasksPath, `${JSON.stringify(rest, null, 2)}\n`, "utf-8");
  } else if (!isMultiRepo && rawTasksJson.repo_root !== primaryRepoRoot) {
    // Preserve extra user annotations that the schema does not surface.
    writeFileSync(
      paths.tasksPath,
      `${JSON.stringify({ ...rawTasksJson, repo_root: primaryRepoRoot }, null, 2)}\n`,
      "utf-8",
    );
  }
  state = syncStateTasksWithTasksFile(state, tasksFile);
  if (isMultiRepo) {
    delete state.repo_root;
  } else {
    state.repo_root = primaryRepoRoot;
  }

  let resetCount = 0;
  for (const [taskId, taskState] of Object.entries(state.tasks)) {
    if (STALE_ACTIVE_TASK_STATUSES.has(taskState.status)) {
      state.tasks[taskId] = {
        ...taskState,
        status: "pending",
        worktree: null,
      };
      resetCount++;
    }
  }

  await ensureRunFeatureBranches(tasksFile, repos, (msg) => deps.stdout(`${msg}\n`));

  const repoRootPatch = isMultiRepo ? {} : { repo_root: primaryRepoRoot };
  const foreground = flags.get("--foreground") === true;
  if (foreground) {
    writeStateAtomic(paths.statePath, {
      ...state,
      ...repoRootPatch,
      status: "running",
      stage: "executing",
      error: null,
      e2e_gates: { status: "pending", results: [] },
      pid: process.pid,
    });

    const config = loadRunConfig({
      repoRoot: primaryRepoRoot,
      runDir: paths.runDir,
      isMultiRepo,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
      cliOverrides,
      warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
    });

    const result = await runOrchestrator({
      repoRoot: primaryRepoRoot,
      runDir: paths.runDir,
      config,
      adapters: deps.adapters,
      pid: process.pid,
      log: (msg) => deps.stdout(`[${new Date().toISOString()}] ${msg}\n`),
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: isMultiRepo ? undefined : deps.gatesConfigPath,
      cliOverrides,
    });

    deps.stdout(`Resumed run "${runId}" finished with status: ${result.state.status}\n`);
    return 0;
  }

  const pid = deps.spawnDaemon({
    repoRoot: primaryRepoRoot,
    runDir: paths.runDir,
    runId,
    runsDir: runsRoot,
    cliOverrides,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: isMultiRepo ? undefined : deps.gatesConfigPath,
  });

  writeStateAtomic(paths.statePath, {
    ...state,
    ...repoRootPatch,
    status: "running",
    stage: "executing",
    error: null,
    e2e_gates: { status: "pending", results: [] },
    pid,
  });

  deps.stdout(
    `Resumed run "${runId}" (reset ${resetCount} stale task(s)). Daemon started (pid ${pid}).\n`,
  );
  return 0;
}

type RetryDependencies = Required<
  Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr" | "spawnDaemon">
> &
  Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">;

/**
 * The foreground/detached tail of both `pato retry` forms: persists `claimedState` and
 * executes the run. `previousState` is restored if the daemon cannot be spawned.
 */
async function launchRetry(options: {
  run: ResolvedRun;
  previousState: StateFile;
  claimedState: StateFile;
  primaryRepoRoot: string;
  isMultiRepo: boolean;
  foreground: boolean;
  /** Set when only the final E2E gates are re-run. */
  e2eRetry?: { skipReview: boolean };
  /** What was retried, for the messages printed to the user. */
  subject: string;
  cliOverrides: CliConfigOverrides;
  deps: RetryDependencies;
}): Promise<number> {
  const { previousState, claimedState, primaryRepoRoot, isMultiRepo, e2eRetry } = options;
  const { subject, cliOverrides, deps } = options;
  const { runsRoot, runId, paths } = options.run;

  if (options.foreground) {
    // Load config before claiming the run so an invalid config leaves it untouched and the
    // same retry can be repeated after the config is fixed.
    const config = loadRunConfig({
      repoRoot: primaryRepoRoot,
      runDir: paths.runDir,
      isMultiRepo,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
      cliOverrides,
      warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
    });

    writeStateAtomic(paths.statePath, {
      ...claimedState,
      pid: process.pid,
    });

    const result = await runOrchestrator({
      repoRoot: primaryRepoRoot,
      runDir: paths.runDir,
      config,
      adapters: deps.adapters,
      pid: process.pid,
      log: (msg) => deps.stdout(`[${new Date().toISOString()}] ${msg}\n`),
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: isMultiRepo ? undefined : deps.gatesConfigPath,
      cliOverrides,
      e2eRetry,
    });

    deps.stdout(`Retried ${subject} finished with status: ${result.state.status}\n`);
    return 0;
  }

  // Persist the claimed state before spawning so the daemon never reads the stale state.
  writeStateAtomic(paths.statePath, {
    ...claimedState,
    pid: null,
  });

  let pid: number;
  try {
    pid = deps.spawnDaemon({
      repoRoot: primaryRepoRoot,
      runDir: paths.runDir,
      runId,
      runsDir: runsRoot,
      cliOverrides,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: isMultiRepo ? undefined : deps.gatesConfigPath,
      ...(e2eRetry ? { retryE2e: true, skipReview: e2eRetry.skipReview } : {}),
    });
  } catch (err) {
    writeStateAtomic(paths.statePath, previousState);
    throw err;
  }

  const current = readStateFile(paths.statePath);
  if (current.status === "running" && current.pid === null) {
    writeStateAtomic(paths.statePath, { ...current, pid });
  }

  deps.stdout(
    `Retried ${subject}. Daemon started (pid ${pid}).\n` +
      `Logs: ${join(paths.runDir, "logs", "daemon.log")}\n`,
  );
  return 0;
}

/** `pato retry <run-id>`: re-runs only the final E2E gates of a run whose tasks all merged. */
async function retryE2eGates(
  run: LoadedRun,
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: RetryDependencies,
): Promise<number> {
  const { runId, paths, state } = run;
  const refuse = (reason: string) =>
    new Error(`Cannot retry E2E gates in run "${runId}": ${reason}`);

  if (state.status !== "partial_failure") {
    throw refuse(`status is "${state.status}" (must be "partial_failure")`);
  }
  const tasksFile = TasksFileSchema.parse(JSON.parse(readFileSync(paths.tasksPath, "utf-8")));
  validateDag(tasksFile.tasks);
  // Checked before the E2E status: a run with blocked tasks never ran its E2E gates.
  const blocked = tasksFile.tasks.filter((task) => state.tasks[task.id]?.status === "blocked");
  if (blocked.length > 0) {
    throw refuse(
      `blocked task(s): ${blocked.map((task) => task.id).join(", ")}. Use \`pato retry ${runId} <task-id>\` to retry a blocked task first`,
    );
  }
  const unmerged = tasksFile.tasks.find((task) => state.tasks[task.id]?.status !== "merged");
  if (unmerged) {
    const status = state.tasks[unmerged.id]?.status ?? "missing";
    throw refuse(`task "${unmerged.id}" is not merged (status is "${status}")`);
  }
  if (state.e2e_gates.status !== "failed") {
    throw refuse(`E2E gates status is "${state.e2e_gates.status}" (must be "failed")`);
  }

  const { isMultiRepo, primaryRepoRoot } = await resolveRunRepos(runId, state, tasksFile, deps.cwd);
  return launchRetry({
    run,
    previousState: state,
    // `e2e_gates` is kept as evidence until the orchestrator re-evaluates each repo.
    claimedState: {
      ...state,
      ...(isMultiRepo ? {} : { repo_root: primaryRepoRoot }),
      status: "running",
      stage: "e2e_gates",
      error: null,
    },
    primaryRepoRoot,
    isMultiRepo,
    foreground: flags.get("--foreground") === true,
    e2eRetry: { skipReview: flags.get("--skip-review") === true },
    subject: `E2E gates in run "${runId}"`,
    cliOverrides,
    deps,
  });
}

async function handleRetry(
  args: string[],
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: RetryDependencies,
): Promise<number> {
  const rawRunId = args[0];
  const taskId = args[1];
  if (!rawRunId || args.length > 2) {
    throw new Error("Usage: pato retry <run-id> [<task-id>] [--skip-review] [--foreground]");
  }

  const loaded = loadRunByInput(rawRunId, deps);
  const { runId, paths } = loaded;
  const previousState = loaded.state;
  let state = previousState;

  if (state.status === "running" && isPidAlive(state.pid)) {
    throw new Error(`Run "${runId}" is already running (pid ${state.pid})`);
  }
  if (state.status === "planning" || state.status === "planning_failed") {
    throw new Error(
      `Cannot retry run "${runId}": status is "${state.status}" (planning must complete before retrying)`,
    );
  }
  if (taskId === undefined) {
    return retryE2eGates(loaded, flags, cliOverrides, deps);
  }

  const rawTasksJson = JSON.parse(readFileSync(paths.tasksPath, "utf-8")) as Record<
    string,
    unknown
  >;
  const parsedTasksFile = TasksFileSchema.parse(rawTasksJson);
  validateDag(parsedTasksFile.tasks);

  const targetTask = parsedTasksFile.tasks.find((task) => task.id === taskId);
  const existingTaskState = state.tasks[taskId];
  if (!targetTask || !existingTaskState) {
    throw new Error(`Task "${taskId}" not found in run "${runId}"`);
  }
  if (existingTaskState.status !== "blocked") {
    throw new Error(
      `Cannot retry task "${taskId}" in run "${runId}": status is "${existingTaskState.status}" (must be "blocked")`,
    );
  }

  const { repos, isMultiRepo, primaryRepoRoot } = await resolveRunRepos(
    runId,
    state,
    parsedTasksFile,
    deps.cwd,
  );
  const targetRepoAlias = targetTask.repo ?? "default";
  const targetRepo = repos[targetRepoAlias] ?? repos.default ?? Object.values(repos)[0]!;
  const targetRepoRoot = targetRepo.path;

  const { repo_root: _parsedRepoRoot, ...parsedWithoutRepoRoot } = parsedTasksFile;
  const tasksFile: TasksFile = {
    ...parsedWithoutRepoRoot,
    ...(isMultiRepo ? {} : { repo_root: primaryRepoRoot }),
  };
  if (isMultiRepo && rawTasksJson.repo_root !== undefined) {
    // Multi-repo runs record repo_root only under repos, never at the top level.
    const { repo_root: _droppedRepoRoot, ...rest } = rawTasksJson;
    writeFileSync(paths.tasksPath, `${JSON.stringify(rest, null, 2)}\n`, "utf-8");
  } else if (!isMultiRepo && rawTasksJson.repo_root !== primaryRepoRoot) {
    // Preserve extra user annotations that the schema does not surface.
    writeFileSync(
      paths.tasksPath,
      `${JSON.stringify({ ...rawTasksJson, repo_root: primaryRepoRoot }, null, 2)}\n`,
      "utf-8",
    );
  }

  state = syncStateTasksWithTasksFile(state, tasksFile);
  if (isMultiRepo) {
    delete state.repo_root;
  } else {
    state.repo_root = primaryRepoRoot;
  }

  await ensureRunFeatureBranches(tasksFile, repos, (msg) => deps.stdout(`${msg}\n`));

  const preservedWorktree =
    existingTaskState.worktree !== null &&
    existsSync(resolve(targetRepoRoot, existingTaskState.worktree))
      ? existingTaskState.worktree
      : null;

  const nextTasks: StateFile["tasks"] = { ...state.tasks };
  for (const [id, taskState] of Object.entries(nextTasks)) {
    if (id === taskId) {
      nextTasks[id] = {
        ...taskState,
        status: "pending",
        attempts: 0,
        investigated: false,
        commit_sha: null,
        last_error: null,
        review_history: undefined,
        skip_review: flags.get("--skip-review") === true,
        worktree: preservedWorktree,
      };
    }
  }

  const downstreamIds = new Set(getDownstreamTaskIds(tasksFile.tasks, taskId));
  const blockedByOtherTask = new Set<string>();
  for (const task of tasksFile.tasks) {
    if (task.id === taskId || downstreamIds.has(task.id)) {
      continue;
    }
    if (nextTasks[task.id]?.status === "blocked") {
      // Any task that still depends on another blocked task must remain blocked,
      // even if it is also downstream of the retried task.
      for (const dependentId of getDownstreamTaskIds(tasksFile.tasks, task.id)) {
        blockedByOtherTask.add(dependentId);
      }
    }
  }
  for (const depId of downstreamIds) {
    const depState = nextTasks[depId];
    if (depState !== undefined && depState.status === "blocked" && !blockedByOtherTask.has(depId)) {
      nextTasks[depId] = {
        ...depState,
        status: "pending",
        last_error: null,
      };
    }
  }

  const repoRootPatch = isMultiRepo ? {} : { repo_root: primaryRepoRoot };
  const resetState: StateFile = {
    ...state,
    ...repoRootPatch,
    status: "running",
    stage: "executing",
    error: null,
    e2e_gates: { status: "pending", results: [] },
    tasks: nextTasks,
  };

  return launchRetry({
    run: loaded,
    previousState,
    claimedState: resetState,
    primaryRepoRoot,
    isMultiRepo,
    foreground: flags.get("--foreground") === true,
    subject: `task "${taskId}" in run "${runId}"`,
    cliOverrides,
    deps,
  });
}

interface PendingMergeMetadata {
  run_id?: string;
  merged_at: string;
  merge_commit: string;
  merge_commits?: Record<string, string>;
  merge_base?: string;
  merge_bases?: Record<string, string>;
}

function getPendingMergePath(runDir: string): string {
  return join(runDir, "merge-pending.json");
}

function readPendingMerge(runDir: string, runId: string): PendingMergeMetadata | null {
  const pendingPath = getPendingMergePath(runDir);
  if (!existsSync(pendingPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(pendingPath, "utf-8")) as {
      run_id?: unknown;
      merged_at?: unknown;
      merge_commit?: unknown;
      merge_commits?: unknown;
      merge_base?: unknown;
      merge_bases?: unknown;
    };
    if (typeof parsed.run_id === "string" && parsed.run_id.length > 0 && parsed.run_id !== runId) {
      // Recovery metadata must belong to this run.
      return null;
    }
    if (
      typeof parsed.merged_at === "string" &&
      parsed.merged_at.length > 0 &&
      typeof parsed.merge_commit === "string" &&
      parsed.merge_commit.length > 0
    ) {
      const mergeCommits = parseMergeCommitsMetadata(parsed.merge_commits);
      const mergeBases = parseMergeCommitsMetadata(parsed.merge_bases);
      return {
        ...(typeof parsed.run_id === "string" ? { run_id: parsed.run_id } : {}),
        merged_at: parsed.merged_at,
        merge_commit: parsed.merge_commit,
        ...(mergeCommits !== undefined ? { merge_commits: mergeCommits } : {}),
        ...(typeof parsed.merge_base === "string" && parsed.merge_base.length > 0
          ? { merge_base: parsed.merge_base }
          : {}),
        ...(mergeBases !== undefined ? { merge_bases: mergeBases } : {}),
      };
    }
  } catch {
    // Ignore malformed recovery metadata.
  }
  return null;
}

function parseMergeCommitsMetadata(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [alias, sha] of entries) {
    if (alias.length === 0 || typeof sha !== "string" || sha.length === 0) {
      return undefined;
    }
    result[alias] = sha;
  }
  return result;
}

function clearPendingMerge(runDir: string): void {
  try {
    rmSync(getPendingMergePath(runDir), { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

/**
 * Writes merged_at/merge_commit to state.json, leaving a recovery marker behind if
 * the atomic write fails so a later merge invocation can record the metadata without
 * repeating the git merge.
 */
export function persistMergeMetadata(
  runId: string,
  paths: { runDir: string; statePath: string },
  state: StateFile,
  metadata: PendingMergeMetadata,
  context: string,
  shortId: string = computeRunHash(runId).slice(0, 7),
): void {
  const pendingPath = getPendingMergePath(paths.runDir);
  let recoveryMarkerSaved = false;
  try {
    writeFileSync(
      pendingPath,
      `${JSON.stringify({ run_id: runId, ...metadata }, null, 2)}\n`,
      "utf-8",
    );
    recoveryMarkerSaved = true;
  } catch {
    // The state update may still succeed even when the recovery marker cannot be written.
  }

  try {
    writeStateAtomic(paths.statePath, {
      ...state,
      merged_at: metadata.merged_at,
      merge_commit: metadata.merge_commit,
      ...(metadata.merge_commits !== undefined ? { merge_commits: metadata.merge_commits } : {}),
      ...(metadata.merge_base !== undefined ? { merge_base: metadata.merge_base } : {}),
      ...(metadata.merge_bases !== undefined ? { merge_bases: metadata.merge_bases } : {}),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const landed =
      `${context} landed at commit ${metadata.merge_commit} (merged at ${metadata.merged_at}), ` +
      `but the run state could not be updated: ${detail}. The merge was not rolled back.`;
    if (recoveryMarkerSaved) {
      throw new Error(
        `${landed} Re-run "pato merge ${shortId}" to record the merge metadata without merging again, ` +
          `or set merged_at and merge_commit in ${paths.statePath}.`,
      );
    }
    throw new Error(
      `${landed} No recovery marker could be saved, so do not re-run "pato merge" automatically. ` +
        `Manually set merged_at to "${metadata.merged_at}" and merge_commit to "${metadata.merge_commit}" ` +
        `in ${paths.statePath}.`,
    );
  }

  clearPendingMerge(paths.runDir);
}

/**
 * Describes one repo's PR outcome for the `pato pr` summary, e.g. `created, cross-linked`.
 * Cross-link status is reported whenever the engine attempted it, even if this invocation
 * targeted only one repo (a retry can cross-link against PRs recorded by an earlier run).
 */
function describePrOutcome(outcome: RepoPrOutcome): string {
  const parts = [outcome.status === "created" ? "created" : "reused existing PR"];
  if (outcome.crossLinked) {
    parts.push("cross-linked");
  } else if (outcome.crossLinkError !== null) {
    parts.push(`cross-link failed: ${outcome.crossLinkError}`);
  }
  return parts.join(", ");
}

/** Quotes a value for display in a copy-pasteable shell command. */
function shellQuoteArg(value: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Rebuilds the original `pato pr` invocation (same run and options, minus `--dry-run`) so
 * a failure summary can tell the user exactly what to rerun.
 */
function buildPrRerunCommand(
  runId: string,
  options: { draft: boolean; titleOverride: string | undefined; remote: string },
): string {
  const parts = ["pato", "pr", runId];
  if (options.draft) {
    parts.push("--draft");
  }
  if (options.titleOverride !== undefined) {
    parts.push("--title", shellQuoteArg(options.titleOverride));
  }
  if (options.remote !== "origin") {
    parts.push("--remote", shellQuoteArg(options.remote));
  }
  return parts.join(" ");
}

function formatPrDryRun(runId: string, result: ExecutePrResult, draft: boolean): string {
  const lines: string[] = [
    `Dry run for run "${runId}": no branches were pushed and gh was not called.`,
  ];
  for (const plan of result.plans) {
    lines.push("", `Repository "${plan.alias}" (${plan.path}):`);
    lines.push(`  Push:   git push -u ${plan.remote} ${plan.featureBranch}`);
    lines.push(`  Base:   ${plan.baseBranch}`);
    lines.push(`  Head:   ${plan.featureBranch}`);
    if (draft) {
      lines.push("  Draft:  yes (pull request will be opened as a draft)");
    }
    if (plan.existingUrl !== null) {
      lines.push(`  Existing PR: ${plan.existingUrl} (would be reused)`);
    }
    lines.push(`  Title:  ${plan.title}`);
    lines.push("  Body:");
    for (const bodyLine of plan.body.split("\n")) {
      lines.push(bodyLine.length > 0 ? `    ${bodyLine}` : "");
    }
  }
  if (result.plans.length > 1) {
    lines.push(
      "",
      `Note: ${result.plans.length} repositories are targeted. After every PR is created, each PR body is updated with a "## Related Pull Requests" section linking the others (not shown above).`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Builds the `pato pr` summary. Returns the text and whether any repo failed, so the caller
 * can choose the exit code.
 */
function formatPrResult(
  runId: string,
  result: ExecutePrResult,
  draft: boolean,
  rerunCommand: string,
): { text: string; hadFailures: boolean } {
  // Multi-repo is judged by every PR the run now knows about, not just this invocation's
  // targets: a single-repo retry can still cross-link against PRs recorded earlier.
  const isMultiRepo = result.plans.length > 1 || Object.keys(result.prUrls).length > 1;
  const labelFor = (alias: string) => (isMultiRepo || alias !== "default" ? `${alias}: ` : "");
  const succeeded = result.outcomes.filter((outcome) => outcome.url !== null);
  const failed = result.outcomes.filter((outcome) => outcome.status === "failed");
  const draftNote = draft ? " (draft)" : "";

  if (!result.hadFailures) {
    const lines = [`Pull requests for run "${runId}"${draftNote}:`];
    for (const outcome of succeeded) {
      lines.push(`  ${labelFor(outcome.alias)}${outcome.url} (${describePrOutcome(outcome)})`);
    }
    return { text: `${lines.join("\n")}\n`, hadFailures: false };
  }

  const lines = [`Pull requests for run "${runId}"${draftNote} partially failed.`];
  if (succeeded.length > 0) {
    lines.push("Succeeded:");
    for (const outcome of succeeded) {
      lines.push(`  ${labelFor(outcome.alias)}${outcome.url} (${describePrOutcome(outcome)})`);
    }
  }
  if (failed.length > 0) {
    lines.push("Failed:");
    for (const outcome of failed) {
      lines.push(`  ${outcome.alias}: ${outcome.error ?? "unknown error"}`);
    }
  }
  if (succeeded.length > 0) {
    lines.push(
      `Saved ${succeeded.length} succeeded PR URL(s) to state.json. To finish, fix the failed repositories and rerun the original command with the same options: ${rerunCommand}`,
    );
    lines.push("Recorded PRs are reused, not duplicated.");
  } else {
    lines.push("No pull requests were opened, so state.json was not changed.");
    lines.push(
      `To retry, fix the failed repositories and rerun the original command with the same options: ${rerunCommand}`,
    );
  }
  return { text: `${lines.join("\n")}\n`, hadFailures: true };
}

/** Asks on the terminal; EOF and Ctrl-C count as "no". */
async function confirmOnTerminal(prompt: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolveAnswer) => {
      rl.once("close", () => resolveAnswer(""));
      rl.once("SIGINT", () => resolveAnswer(""));
      rl.question(prompt).then(resolveAnswer, () => resolveAnswer(""));
    });
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/**
 * `pato prune [options]`: removes finished runs and their git leftovers. Prompts for
 * confirmation only on a terminal (or when `confirm` is injected), so it never waits on a
 * stdin that nobody is typing into.
 */
async function handlePrune(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "cwd" | "stdout" | "stderr">> &
    Pick<
      CliDependencies,
      "globalConfigPath" | "runsDir" | "isTTY" | "stdinIsTTY" | "confirm" | "now"
    >,
): Promise<number> {
  if (args.length > 0) {
    throw new Error(`Unexpected argument "${args[0]}". Usage: pato prune [options]`);
  }
  // `merge` spells it `--keep-branch`; ignoring that here would delete the branches.
  if (flags.has("--keep-branch")) {
    throw new Error("--keep-branch is not supported by prune; use --keep-branches");
  }
  // `-n` only carries a value when written as `-n=<v>` or before `prune`; ignoring it
  // would turn an intended dry run into a real one.
  if (typeof flags.get("-n") === "string") {
    throw new Error("-n does not take a value for prune. Usage: pato prune [options]");
  }

  const olderThan = flags.get("--older-than");
  const keep = flags.get("--keep");
  const dryRun = flags.get("--dry-run") === true || flags.get("-n") === true;
  const force = flags.get("--force") === true || flags.get("-f") === true;
  const json = flags.get("--json") === true;

  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  let plan = await buildPrunePlan({
    runsRoot,
    cwd: deps.cwd,
    includeFailed: flags.get("--failed") === true,
    includeAll: flags.get("--all") === true,
    olderThanMs: typeof olderThan === "string" ? parseDurationMs(olderThan) : undefined,
    keep: typeof keep === "string" ? parseKeepCount(keep) : undefined,
    dryRun,
    keepBranches: flags.get("--keep-branches") === true,
    force,
    now: deps.now?.(),
    isPidAlive,
  });
  if (flags.get("--orphans") === true) {
    plan = await appendOrphansToPlan(plan, { cwd: deps.cwd, isPidAlive });
  }

  if (isPrunePlanEmpty(plan)) {
    if (json) {
      deps.stdout(formatPruneJson(await executePrunePlan(plan)));
    } else {
      for (const warning of plan.warnings) {
        deps.stderr(`[warn] ${warning}\n`);
      }
      deps.stdout("Nothing to prune.\n");
    }
    return 0;
  }

  const interactive =
    deps.confirm !== undefined || (deps.isTTY === true && deps.stdinIsTTY === true);
  if (!dryRun && !force && !json && interactive) {
    deps.stdout(formatPruneSummary(await executePrunePlan({ ...plan, dryRun: true })));
    const confirm = deps.confirm ?? confirmOnTerminal;
    if (!(await confirm("Proceed with pruning? [y/N] "))) {
      deps.stdout("Prune cancelled.\n");
      return 0;
    }
  }

  const result = await executePrunePlan(plan, { isPidAlive });
  if (json) {
    deps.stdout(formatPruneJson(result));
  } else {
    for (const warning of result.warnings) {
      deps.stderr(`[warn] ${warning}\n`);
    }
    deps.stdout(formatPruneSummary(result));
  }
  return 0;
}

/** Loads a run and selects the repositories its pull requests target. */
async function loadPrRun(options: RunActionOptions) {
  const { runId, paths, state } = loadRunByInput(options.runId, options);
  const tasksFile = TasksFileSchema.parse(JSON.parse(readFileSync(paths.tasksPath, "utf-8")));
  const { repos } = await resolveRunRepos(runId, state, tasksFile, options.cwd);

  // Same target selection as `pato merge`: repos touched by the run's tasks, plus any
  // untouched repo that still has a feature branch.
  const touchedAliases = new Set(tasksFile.tasks.map((task) => task.repo ?? "default"));
  const targets: PrTarget[] = [];
  for (const [alias, repo] of Object.entries(repos)) {
    const isTouched = tasksFile.tasks.length === 0 || touchedAliases.has(alias);
    if (isTouched || (await branchExists(repo.path, repo.feature_branch))) {
      targets.push({ alias, repo });
    }
  }
  return { runId, paths, state, tasksFile, targets };
}

/** Pushes a completed run's feature branches and opens (or reuses) their pull requests. */
export async function executePrRun(
  options: EngineRunActionOptions & {
    draft?: boolean;
    title?: string;
    remote?: string;
    dryRun?: boolean;
    runner?: PrCommandRunner;
  },
): Promise<ExecutePrResult> {
  const { runId, paths, state, tasksFile, targets } = await loadPrRun(options);
  return executePr({
    runId,
    state,
    statePath: paths.statePath,
    targets,
    specContent: existsSync(paths.specPath) ? readFileSync(paths.specPath, "utf-8") : null,
    tasksFile,
    remote: options.remote,
    draft: options.draft,
    dryRun: options.dryRun,
    titleOverride: options.title,
    runner: options.runner,
  });
}

/** Reports whether a run's pull requests can be merged, without merging or writing state. */
export async function executePrChecksRun(
  options: EngineRunActionOptions & { remote?: string; runner?: PrCommandRunner },
): Promise<CheckRunPrsResult> {
  const { runId, state, targets } = await loadPrRun(options);
  return checkRunPrs({ runId, state, targets, remote: options.remote, runner: options.runner });
}

/**
 * Reports whether the GitHub user is an admin of the run's target repositories.
 * Never throws: an unresolvable run or repository means `canAdmin: false`.
 */
export async function executePrCapabilitiesRun(
  options: EngineRunActionOptions & { runner?: PrCommandRunner },
): Promise<PrCapabilities> {
  try {
    const { paths, state } = loadRunByInput(options.runId, options);
    let targets: PrTarget[];
    if (existsSync(paths.tasksPath)) {
      ({ targets } = await loadPrRun(options));
    } else {
      // Only the repo paths matter here; `repo_root` alone records no branches.
      const root = state.repo_root;
      const fallback: ReposMap =
        root === undefined ? {} : { default: { path: root, base_branch: "", feature_branch: "" } };
      targets = Object.entries(state.repos ?? fallback).map(([alias, repo]) => ({ alias, repo }));
    }
    return await checkRunPrCapabilities({ targets, runner: options.runner });
  } catch {
    return { canAdmin: false };
  }
}

/** Merges a completed run's pull requests, cleans up its worktrees, and records the merge. */
export async function executePrMergeRun(
  options: EngineRunActionOptions & {
    method?: PrMergeMethod;
    deleteBranch?: boolean;
    admin?: boolean;
    remote?: string;
    runner?: PrCommandRunner;
  },
): Promise<ExecutePrMergeResult & { cleanedWorktrees: number }> {
  const { runId, paths, state, targets } = await loadPrRun(options);
  let cleanedWorktrees = 0;
  const result = await executePrMerge({
    runId,
    state,
    statePath: paths.statePath,
    targets,
    method: options.method,
    deleteBranch: options.deleteBranch,
    admin: options.admin,
    remote: options.remote,
    runner: options.runner,
    cleanupWorktrees: async (repoRoot, id, tasks) => {
      for (const { taskId, worktreePath } of tasks) {
        await removeWorktree({ repoRoot, worktreePath, branch: getTaskBranchName(id, taskId) });
      }
      const { removedWorktrees } = await cleanupRunRefs(repoRoot, id);
      cleanedWorktrees += tasks.length + removedWorktrees;
    },
  });
  for (const warning of result.warnings) {
    options.warn?.(warning);
  }
  return { ...result, cleanedWorktrees };
}

function parsePrRemote(flags: Map<string, string | boolean>): string {
  const remoteFlag = flags.get("--remote");
  if (remoteFlag === undefined) {
    return "origin";
  }
  const remote = typeof remoteFlag === "string" ? remoteFlag.trim() : "";
  if (remote.length === 0) {
    throw new Error("--remote must be a non-empty string");
  }
  return remote;
}

const PR_MERGE_METHODS: readonly PrMergeMethod[] = ["squash", "merge", "rebase"];
const PR_MERGE_ONLY_FLAGS = [
  ...PR_MERGE_METHODS.map((method) => `--${method}`),
  "--delete-branch",
  "--no-delete-branch",
  "--admin",
];
const PR_CREATE_ONLY_FLAGS = ["--draft", "--title", "--dry-run"];

function formatPrMergeResult(result: ExecutePrMergeResult & { cleanedWorktrees: number }): string {
  const lines = [`Merged run "${result.runId}" through GitHub.`];
  for (const { alias, pr, mergeCommit, reconciled } of result.outcomes) {
    const label = result.outcomes.length > 1 || alias !== "default" ? `${alias}: ` : "";
    const how = reconciled ? "reconciled: already merged on GitHub" : `${result.method} merge`;
    lines.push(`  ${label}PR #${pr.number} ${pr.url} (${how})`);
    lines.push(`  ${label}Merge commit: ${mergeCommit}`);
  }
  lines.push(`Merged at: ${result.mergedAt}`);
  lines.push(`Cleaned up ${result.cleanedWorktrees} task worktree(s).`);
  return `${lines.join("\n")}\n`;
}

async function handlePrMerge(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "runsDir" | "prCommandRunner">,
): Promise<number> {
  const rawRunId = args[0];
  if (!rawRunId) {
    throw new Error(
      "Usage: pato pr merge <run-id> [--squash|--merge|--rebase] [--delete-branch|--no-delete-branch] [--admin] [--remote <name>]",
    );
  }
  const createOnly = PR_CREATE_ONLY_FLAGS.find((flag) => flags.has(flag));
  if (createOnly !== undefined) {
    throw new Error(`${createOnly} is not supported by "pato pr merge"`);
  }
  // `pato merge` spells it `--keep-branch`; ignoring that here would delete the branch.
  if (flags.has("--keep-branch")) {
    throw new Error('--keep-branch is not supported by "pato pr merge"; use --no-delete-branch');
  }
  const methods = PR_MERGE_METHODS.filter((method) => flags.has(`--${method}`));
  if (methods.length > 1) {
    throw new Error("--squash, --merge, and --rebase are mutually exclusive");
  }
  if (flags.has("--delete-branch") && flags.has("--no-delete-branch")) {
    throw new Error("--delete-branch and --no-delete-branch are mutually exclusive");
  }

  const result = await executePrMergeRun({
    ...deps,
    runId: rawRunId,
    method: methods[0] ?? "squash",
    deleteBranch: !flags.has("--no-delete-branch"),
    admin: flags.has("--admin"),
    remote: parsePrRemote(flags),
    runner: deps.prCommandRunner,
    warn: (message) => deps.stderr(`[warn] ${message}\n`),
  });
  deps.stdout(formatPrMergeResult(result));
  return 0;
}

async function handlePr(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "runsDir" | "prCommandRunner">,
): Promise<number> {
  if (args[0] === "merge") {
    return handlePrMerge(args.slice(1), flags, deps);
  }

  const rawRunId = args[0];
  if (!rawRunId) {
    throw new Error(
      "Usage: pato pr <run-id> [--draft] [--title <title>] [--remote <name>] [--dry-run]\n" +
        "       pato pr merge <run-id> [options]",
    );
  }
  const mergeOnly = PR_MERGE_ONLY_FLAGS.find((flag) => flags.has(flag));
  if (mergeOnly !== undefined) {
    throw new Error(`${mergeOnly} is only supported by "pato pr merge"`);
  }

  const titleFlag = flags.get("--title");
  let titleOverride: string | undefined;
  if (titleFlag !== undefined) {
    const trimmed = typeof titleFlag === "string" ? titleFlag.trim() : "";
    if (trimmed.length === 0) {
      throw new Error("--title must be a non-empty string");
    }
    titleOverride = trimmed;
  }

  const remote = parsePrRemote(flags);
  const draft = flags.get("--draft") === true;
  const dryRun = flags.get("--dry-run") === true;

  const { runsRoot, runId, state } = loadRunByInput(rawRunId, deps);
  // Resolve the short ID before publishing anything so the rerun hint is ready regardless of how
  // the runs root behaves once branches are pushed and PRs are opened.
  const shortId = computeShortIdForRun(runsRoot, state.run_id, runId);
  const result = await executePrRun({
    ...deps,
    runId,
    remote,
    draft,
    dryRun,
    title: titleOverride,
    runner: deps.prCommandRunner,
  });

  if (result.dryRun) {
    deps.stdout(formatPrDryRun(runId, result, draft));
    return 0;
  }

  const rerunCommand = buildPrRerunCommand(shortId, { draft, titleOverride, remote });
  const summary = formatPrResult(runId, result, draft, rerunCommand);
  deps.stdout(summary.text);
  return summary.hadFailures ? 1 : 0;
}

/** One checkout `pato merge` will merge, with every repo alias that points at it. */
interface MergeTarget {
  aliases: string[];
  repo: RepoTarget;
  canonicalRoot: string;
  canonicalCommonDir: string;
}

/** A target `pato merge` has already merged in this invocation. */
interface MergedBranch {
  aliases: string[];
  repo: RepoTarget;
  result: Awaited<ReturnType<typeof mergeFeatureBranch>>;
}

/**
 * Recovery advice for a conflict after other repositories were already merged. A rerun of
 * `pato merge` needs a feature branch in every repository, so it explains how to restore
 * the ones this merge deleted before offering `--resolve`.
 */
function partialMergeConflictHint(
  runId: string,
  failedAlias: string,
  resolveCommand: string,
  mergedBranches: MergedBranch[],
): string {
  const restoreCommands = mergedBranches
    .filter(({ result }) => result.branchDeleted)
    .map(
      ({ repo, result }) =>
        `\n  git -C ${shellQuoteArg(repo.path)} branch ${shellQuoteArg(repo.feature_branch)} ${result.mergeCommit}`,
    );
  const syncAdvice =
    `\nHint: run "pato sync ${runId} --repo ${failedAlias}" to resolve the conflicts on the feature branch, ` +
    `then merge it manually.`;
  if (restoreCommands.length === 0) {
    return (
      `${syncAdvice}\nAlternatively, "${resolveCommand}" can finish the run while the already merged ` +
      `repositories keep their feature branches; they are treated as already integrated.`
    );
  }
  return (
    `${syncAdvice}\nTo finish with "${resolveCommand}" instead, do not rerun it yet: it needs a feature branch ` +
    `in every repository. First restore the ones this merge deleted, so those repositories are treated as ` +
    `already integrated:${restoreCommands.join("")}`
  );
}

/**
 * `pato merge --resolve`: finds the targets whose merge would conflict and rebases their
 * feature branches onto the base branch (resolving conflicts and re-running gates) so the
 * merge that follows is clean. Never merges or modifies a base branch; throws when any
 * repository cannot be checked or synced.
 */
async function resolveMergeConflicts(
  options: Pick<
    SyncRunOptions,
    | "runId"
    | "runDir"
    | "baseConfig"
    | "gatesConfigPath"
    | "cliOverrides"
    | "adapters"
    | "specContent"
    | "tasksFile"
    | "isMultiRepo"
    | "warn"
  > & { mergeTargets: MergeTarget[]; stdout: (text: string) => void },
): Promise<void> {
  const { mergeTargets, stdout, ...syncOptions } = options;
  const { runId, warn } = syncOptions;
  const labelFor = (alias: string) =>
    (mergeTargets.find((target) => target.aliases[0] === alias)?.aliases ?? [alias])
      .map((name) => `"${name}"`)
      .join(", ");
  const toSyncTarget = ({ aliases, repo }: MergeTarget): RepoSyncTarget => ({
    alias: aliases[0]!,
    repo,
  });

  // A dry-run merge of the base into each feature branch conflicts exactly when the real
  // merge would, and changes no refs or checkouts.
  const probe = await syncRun({
    ...syncOptions,
    targets: mergeTargets.map(toSyncTarget),
    strategy: "merge",
    dryRun: true,
    resolveConflicts: false,
    runGates: false,
    syncRemote: false,
  });
  const unchecked = probe.repos.find((repo) => repo.status === "failed");
  if (unchecked !== undefined) {
    throw new Error(
      `Cannot merge run "${runId}": failed to check repository ${labelFor(unchecked.alias)} for merge conflicts: ${unchecked.error ?? "unknown error"}\nNo repository was changed.`,
    );
  }
  const conflictingAliases = new Set(
    probe.repos.filter((repo) => repo.status === "conflict").map((repo) => repo.alias),
  );
  const conflicting = mergeTargets.filter((target) => conflictingAliases.has(target.aliases[0]!));
  if (conflicting.length === 0) {
    return;
  }

  // The sync refuses to move a checked-out branch. Pre-flight proved these trees are clean,
  // so a primary checkout sitting on the feature branch can move to the base branch.
  const switched: RepoTarget[] = [];
  let synced = false;
  try {
    for (const { aliases, repo } of conflicting) {
      if ((await getCurrentBranch(repo.path)) !== repo.feature_branch) {
        continue;
      }
      const label = labelFor(aliases[0]!);
      const checkout = await runGit(
        ["checkout", "--no-overwrite-ignore", repo.base_branch],
        repo.path,
      );
      if (checkout.exitCode !== 0) {
        throw new Error(
          `Cannot merge run "${runId}": failed to check out "${repo.base_branch}" in repository ${label}: ${(checkout.stderr || checkout.stdout).trim()}`,
        );
      }
      switched.push(repo);
      // Different ignore rules on the base branch can expose files as untracked.
      if (!(await isWorkingTreeClean(repo.path))) {
        throw new Error(
          `Cannot merge run "${runId}": working tree of repository ${label} at ${repo.path} is not clean after checking out "${repo.base_branch}"`,
        );
      }
    }

    const result = await syncRun({
      ...syncOptions,
      targets: conflicting.map(toSyncTarget),
      strategy: "rebase",
      resolveConflicts: true,
      runGates: true,
      dryRun: false,
      syncRemote: false,
      rollbackAllOnFailure: true,
    });
    if (!result.ok) {
      // With `rollbackAllOnFailure` the sync stops at the first failure, so that repo is
      // last; any repos before it describe their rollback.
      const failed = result.repos.at(-1)!;
      const lines = [
        `Cannot merge run "${runId}": conflict resolution or gate verification failed in repository ${labelFor(failed.alias)}: ${failed.error ?? "unknown error"}`,
        "No base branch was merged or modified.",
        ...result.repos
          .slice(0, -1)
          .filter((repo) => repo.error !== undefined)
          .map((repo) => `Repository ${labelFor(repo.alias)}: ${repo.error}`),
      ];
      if (result.syncLogPath !== null) {
        lines.push(`Log: ${result.syncLogPath}`);
      }
      throw new Error(lines.join("\n"));
    }
    synced = true;
    stdout(`${formatSyncSummary(result)}\n`);
  } finally {
    if (!synced) {
      for (const repo of switched) {
        const restore = await runGit(
          ["checkout", "--no-overwrite-ignore", repo.feature_branch],
          repo.path,
        );
        if (restore.exitCode !== 0) {
          warn?.(
            `Failed to switch ${repo.path} back to "${repo.feature_branch}": ${(restore.stderr || restore.stdout).trim()}`,
          );
        }
      }
    }
  }
}

export interface MergeRunResult {
  runId: string;
  mergedAt: string;
  mergeCommit: string;
  mergeCommits: Record<string, string>;
  mergeBase?: string;
  mergeBases: Record<string, string>;
  squash: boolean;
  /** One entry per merged checkout; several aliases may share it. */
  repos: MergedBranch[];
  warnings: string[];
  /** Metadata of an earlier merge was recorded; nothing was merged by this call. */
  recovered: boolean;
}

/** Merges a completed run's feature branches and records the result in `state.json`. */
export async function executeMergeRun(
  options: EngineRunActionOptions & {
    squash?: boolean;
    resolve?: boolean;
    keepBranch?: boolean;
    message?: string;
  },
): Promise<MergeRunResult> {
  const squash = options.squash === true;
  const keepBranch = options.keepBranch === true;
  const resolveRequested = options.resolve === true;
  const customMessage = options.message;
  const cliOverrides = options.cliOverrides ?? {};
  const { runsRoot, runId, paths, state } = loadRunByInput(options.runId, options);
  // Hash the stored run_id so the short ID resolves via short-ID lookup; fall back to the
  // directory name (`runId`) when the runs root cannot be listed.
  const shortId = computeShortIdForRun(runsRoot, state.run_id, runId);

  const stateHasMergeCommits =
    state.merge_commits !== undefined && Object.keys(state.merge_commits).length > 0;
  const pendingMerge = readPendingMerge(paths.runDir, runId);
  if (pendingMerge !== null) {
    if (
      state.status === "completed" &&
      state.merged_at === null &&
      state.merge_commit === null &&
      !stateHasMergeCommits
    ) {
      persistMergeMetadata(runId, paths, state, pendingMerge, "Merge of this run", shortId);
      return {
        runId,
        mergedAt: pendingMerge.merged_at,
        mergeCommit: pendingMerge.merge_commit,
        mergeCommits: pendingMerge.merge_commits ?? {},
        mergeBase: pendingMerge.merge_base,
        mergeBases: pendingMerge.merge_bases ?? {},
        squash,
        repos: [],
        warnings: [],
        recovered: true,
      };
    }
    clearPendingMerge(paths.runDir);
  }

  if (state.status !== "completed") {
    throw new Error(
      `Cannot merge run "${runId}": status is "${state.status}" (must be "completed")`,
    );
  }
  if (state.merged_at !== null || state.merge_commit !== null || stateHasMergeCommits) {
    throw new Error(
      `Cannot merge run "${runId}": run is already merged` +
        (state.merged_at !== null ? ` at ${state.merged_at}` : "") +
        (state.merge_commit !== null ? ` (commit ${state.merge_commit})` : ""),
    );
  }

  const tasksFile = TasksFileSchema.parse(JSON.parse(readFileSync(paths.tasksPath, "utf-8")));
  const { repos, isMultiRepo, primaryRepoRoot } = await resolveRunRepos(
    runId,
    state,
    tasksFile,
    options.cwd,
  );
  const hasReposMetadata = tasksFile.repos !== undefined || state.repos !== undefined;

  const touchedAliases = new Set(tasksFile.tasks.map((task) => task.repo ?? "default"));
  const targetRepoEntries: Array<[string, RepoTarget]> = [];
  for (const [alias, repo] of Object.entries(repos)) {
    const isTouched = tasksFile.tasks.length === 0 || touchedAliases.has(alias);
    if (isTouched) {
      targetRepoEntries.push([alias, repo]);
    } else if (await branchExists(repo.path, repo.feature_branch)) {
      targetRepoEntries.push([alias, repo]);
    }
  }
  if (targetRepoEntries.length === 0) {
    throw new Error(`Cannot merge run "${runId}": no repositories with a feature branch to merge`);
  }

  // Multiple aliases may point at the same git checkout (for example, different
  // directories inside one repository, or duplicate path entries). Collapse those
  // into a single merge target before touching Git so the second alias cannot fail
  // after the first merge already moved the base branch and deleted the feature branch.
  //
  // Deduplicate by Git common directory, not just by the working-tree top-level:
  // a main checkout and a linked worktree have different roots but share branch refs,
  // so merging one would delete a feature branch the other still needs. Only collapse
  // aliases that resolve to the exact same checkout with the same target branches;
  // reject any other combination before mutating either repository.
  const targetsByCommonDir = new Map<string, MergeTarget>();
  const mergeTargets: MergeTarget[] = [];
  for (const [alias, repo] of targetRepoEntries) {
    const gitRoot = (await getRepoRoot(repo.path)) ?? repo.path;
    const canonicalRoot = canonicalizePath(gitRoot);
    const commonDir = (await getGitCommonDir(repo.path)) ?? gitRoot;
    const canonicalCommonDir = canonicalizePath(commonDir);
    const existing = targetsByCommonDir.get(canonicalCommonDir);
    if (existing !== undefined) {
      const sameCheckout = existing.canonicalRoot === canonicalRoot;
      const sameBranches =
        existing.repo.base_branch === repo.base_branch &&
        existing.repo.feature_branch === repo.feature_branch;
      if (sameCheckout && sameBranches) {
        existing.aliases.push(alias);
        continue;
      }
      const conflictingAliases = [...existing.aliases, alias].map((name) => `"${name}"`).join(", ");
      if (!sameCheckout) {
        throw new Error(
          `Cannot merge run "${runId}": repositories ${conflictingAliases} share the same Git directory at ${canonicalCommonDir} but point at different checkouts (${existing.canonicalRoot} and ${canonicalRoot}). Merging one would modify branches shared with the other, so neither repository was changed.`,
        );
      }
      throw new Error(
        `Cannot merge run "${runId}": repositories ${conflictingAliases} share the same Git directory at ${canonicalCommonDir} and checkout ${canonicalRoot} but have conflicting merge targets.`,
      );
    }
    const target: MergeTarget = {
      aliases: [alias],
      repo,
      canonicalRoot,
      canonicalCommonDir,
    };
    targetsByCommonDir.set(canonicalCommonDir, target);
    mergeTargets.push(target);
  }

  // Run pre-flight checks across every target repo before mutating any of them.
  for (const target of mergeTargets) {
    const { repo } = target;
    const aliasLabel = target.aliases.map((alias) => `"${alias}"`).join(", ");
    try {
      await checkMergePreflight({
        repoRoot: repo.path,
        baseBranch: repo.base_branch,
        featureBranch: repo.feature_branch,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      let reason = detail;
      if (err instanceof GitError) {
        if (err.code === "DIRTY_WORKING_TREE") {
          reason = detail.includes("another git operation is in progress")
            ? `working tree at ${repo.path} is not clean; ${detail}`
            : `working tree at ${repo.path} is not clean; commit or stash local changes first`;
        } else if (err.code === "BRANCH_NOT_FOUND" && detail.length > 0) {
          reason = detail[0]!.toLowerCase() + detail.slice(1);
        }
      }
      throw new Error(
        `Cannot merge run "${runId}": repository ${aliasLabel} failed pre-flight checks: ${reason}`,
      );
    }
  }

  const specContent = existsSync(paths.specPath) ? readFileSync(paths.specPath, "utf-8") : null;

  // Config loading and each sync phase can report the same problem.
  const { warnings, warn } = collectWarnings(options.warn);
  if (resolveRequested) {
    await resolveMergeConflicts({
      runId,
      runDir: paths.runDir,
      mergeTargets,
      baseConfig: loadRunConfig({
        repoRoot: primaryRepoRoot,
        runDir: paths.runDir,
        isMultiRepo,
        globalConfigPath: options.globalConfigPath,
        gatesConfigPath: options.gatesConfigPath,
        cliOverrides,
        warn,
      }),
      gatesConfigPath: isMultiRepo ? undefined : options.gatesConfigPath,
      cliOverrides,
      adapters: options.adapters,
      specContent,
      tasksFile,
      isMultiRepo,
      warn,
      stdout: (text) => options.log?.(text),
    });
  }

  const mergedCommits: Record<string, string> = {};
  const mergedBases: Record<string, string> = {};
  const mergedBranches: MergedBranch[] = [];

  for (const target of mergeTargets) {
    const { repo } = target;
    const aliasLabel = target.aliases.map((alias) => `"${alias}"`).join(", ");
    const message =
      customMessage ?? buildDefaultMergeMessage(runId, repo.feature_branch, specContent, tasksFile);
    try {
      const result = await mergeFeatureBranch({
        repoRoot: repo.path,
        baseBranch: repo.base_branch,
        featureBranch: repo.feature_branch,
        message,
        squash,
        keepBranch,
      });
      for (const alias of target.aliases) {
        mergedCommits[alias] = result.mergeCommit;
        mergedBases[alias] = result.mergeBase;
      }
      mergedBranches.push({ aliases: target.aliases, repo, result });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      const alreadyMerged =
        Object.entries(mergedCommits)
          .map(([mergedAlias, sha]) => `${mergedAlias} (${sha})`)
          .join(", ") || "(none)";
      let hint = "";
      if (!resolveRequested && err instanceof GitError && err.code === "MERGE_CONFLICT") {
        const resolveCommand = `pato merge --resolve ${runId}${squash ? " --squash" : ""}${keepBranch ? " --keep-branch" : ""}`;
        hint =
          mergedBranches.length === 0
            ? `\nHint: run "${resolveCommand}" to resolve the conflicts and merge, ` +
              `or "pato sync ${runId}" to only update the feature branch first.`
            : partialMergeConflictHint(runId, target.aliases[0]!, resolveCommand, mergedBranches);
      }
      throw new Error(
        `Failed to merge run "${runId}" in repository ${aliasLabel}: ${detail}\n` +
          `Already merged repositories: ${alreadyMerged}\n` +
          `Failed repository: ${target.aliases.join(", ")} (${detail})${hint}`,
      );
    }
  }

  const primaryAlias = Object.hasOwn(repos, "default") ? "default" : Object.keys(repos)[0]!;
  const mergeCommit = mergedCommits[primaryAlias] ?? Object.values(mergedCommits)[0] ?? "";
  const mergeBase = mergedBases[primaryAlias] ?? Object.values(mergedBases)[0] ?? "";
  const mergedAt = new Date().toISOString();
  const mergeMetadata: PendingMergeMetadata = {
    merged_at: mergedAt,
    merge_commit: mergeCommit,
    merge_base: mergeBase,
    ...(hasReposMetadata || isMultiRepo
      ? { merge_commits: mergedCommits, merge_bases: mergedBases }
      : {}),
  };
  const mergeContext =
    mergeTargets.length === 1
      ? `Merge of "${mergeTargets[0]!.repo.feature_branch}" into "${mergeTargets[0]!.repo.base_branch}"`
      : `Merge of run "${runId}" across ${mergeTargets.length} repositories`;
  persistMergeMetadata(runId, paths, state, mergeMetadata, mergeContext, shortId);

  for (const { result } of mergedBranches) {
    if (result.branchDeleteError !== undefined) {
      warn(result.branchDeleteError);
    }
  }

  return {
    runId,
    mergedAt,
    mergeCommit,
    mergeCommits: mergedCommits,
    mergeBase,
    mergeBases: mergedBases,
    squash,
    repos: mergedBranches,
    warnings: [...warnings],
    recovered: false,
  };
}

async function handleMerge(
  args: string[],
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const rawRunId = args[0];
  if (!rawRunId) {
    throw new Error(
      "Usage: pato merge <run-id> [--squash] [--resolve] [--message <msg>] [--keep-branch]",
    );
  }

  const messageFlag = flags.get("--message");
  let customMessage: string | undefined;
  if (typeof messageFlag === "string") {
    const trimmed = messageFlag.trim();
    if (trimmed.length === 0) {
      throw new Error("--message must be a non-empty string");
    }
    customMessage = trimmed;
  }

  const keepBranch = flags.get("--keep-branch") === true;
  const {
    runId,
    mergedAt,
    mergeCommit,
    squash,
    repos: mergedBranches,
    recovered,
  } = await executeMergeRun({
    ...deps,
    runId: rawRunId,
    cliOverrides,
    squash: flags.get("--squash") === true,
    resolve: flags.get("--resolve") === true,
    keepBranch,
    message: customMessage,
    log: deps.stdout,
    warn: (message) => deps.stderr(`[warn] ${message}\n`),
  });
  if (recovered) {
    deps.stdout(
      `Recorded merge metadata for run "${runId}" at commit ${mergeCommit} (merged at ${mergedAt}); no additional merge was performed.\n`,
    );
    return 0;
  }

  const branchStatusFor = (result: Awaited<ReturnType<typeof mergeFeatureBranch>>): string =>
    result.branchDeleted
      ? "deleted"
      : keepBranch
        ? "kept (--keep-branch)"
        : result.branchDeleteError !== undefined
          ? "kept (deletion failed)"
          : "kept";
  const mergeKind = squash ? "squash merge" : "no-ff merge";
  const mergeKindFor = (result: Awaited<ReturnType<typeof mergeFeatureBranch>>): string =>
    result.alreadyIntegrated ? `${mergeKind}, already integrated: no new commit` : mergeKind;

  if (mergedBranches.length === 1) {
    const { repo, result } = mergedBranches[0]!;
    const branchStatus = branchStatusFor(result);
    deps.stdout(
      `Merged run "${runId}": ${repo.feature_branch} into ${repo.base_branch} (${mergeKindFor(result)}).\n` +
        `Merge commit:   ${result.mergeCommit}\n` +
        `Merged at:      ${mergedAt}\n` +
        `Feature branch: ${repo.feature_branch} (${branchStatus})\n`,
    );
  } else {
    const repoLines = mergedBranches.map(({ aliases, repo, result }) => {
      const branchStatus = branchStatusFor(result);
      return `  ${aliases.join(", ")}: ${repo.feature_branch} into ${repo.base_branch} (${mergeKindFor(result)}) - merge commit ${result.mergeCommit}, feature branch ${branchStatus}`;
    });
    deps.stdout(
      `Merged run "${runId}" across ${mergedBranches.length} repositories (${mergeKind}).\n` +
        `${repoLines.join("\n")}\n` +
        `Merge commit:   ${mergeCommit}\n` +
        `Merged at:      ${mergedAt}\n`,
    );
  }
  return 0;
}

/** `building` and `reviewing` are not in `RunStatusSchema`, so statuses are matched as stored. */
const UNSYNCABLE_RUN_STATUSES: ReadonlySet<string> = new Set([
  "planning",
  "running",
  "building",
  "reviewing",
]);

/** Reads the run state, refusing runs whose branches may still be changed by an agent. */
function readSyncableState(runId: string, statePath: string): StateFile {
  const refuse = (reason: string) =>
    new Error(
      `Cannot sync run "${runId}": ${reason}. Active runs and runs with a live daemon or agent PID cannot be synced.`,
    );

  const { status } = JSON.parse(readFileSync(statePath, "utf-8")) as { status?: unknown };
  if (typeof status === "string" && UNSYNCABLE_RUN_STATUSES.has(status)) {
    throw refuse(`status is "${status}"`);
  }

  const state = readStateFile(statePath);
  if (isPidAlive(state.pid)) {
    throw refuse(`process ${state.pid} is still alive`);
  }
  const activeTask = Object.entries(state.tasks).find(([, task]) =>
    STALE_ACTIVE_TASK_STATUSES.has(task.status),
  );
  if (activeTask !== undefined) {
    throw refuse(`task "${activeTask[0]}" is "${activeTask[1].status}"`);
  }
  return state;
}

export function toSyncJson(result: SyncRunResult) {
  return {
    run_id: result.runId,
    strategy: result.strategy,
    dry_run: result.dryRun,
    ok: result.ok,
    repos: result.repos.map((repo) => ({
      alias: repo.alias,
      path: repo.path,
      base_branch: repo.baseBranch,
      feature_branch: repo.featureBranch,
      status: repo.status,
      previous_sha: repo.previousSha,
      new_sha: repo.newSha,
      conflicted_files: repo.conflictedFiles,
      resolved_files: repo.resolvedFiles,
      gates: {
        ran: repo.gates.ran,
        skipped: repo.gates.skipped,
        passed: repo.gates.passed,
        commands: repo.gates.commands.map((gate) => ({
          command: gate.command,
          exit_code: gate.exitCode,
          passed: gate.passed,
          duration_ms: gate.durationMs,
          timed_out: gate.timedOut,
        })),
      },
      log_paths: repo.logPaths,
      ...(repo.error !== undefined ? { error: repo.error } : {}),
    })),
    sync_log: result.syncLogPath,
  };
}

/** Resolves a run's sync targets and brings their feature branches up to date. */
export async function executeSyncRun(
  options: EngineRunActionOptions & {
    strategy?: SyncStrategy;
    repo?: string;
    resolve?: boolean;
    runGates?: boolean;
    dryRun?: boolean;
  },
): Promise<SyncRunResult> {
  const strategy = options.strategy ?? "rebase";
  const repoAlias = options.repo;
  const cliOverrides = options.cliOverrides ?? {};
  const { runId, paths } = resolveRunByInput(options.runId, options);
  const state = readSyncableState(runId, paths.statePath);

  let tasksFile: TasksFile;
  try {
    tasksFile = TasksFileSchema.parse(JSON.parse(readFileSync(paths.tasksPath, "utf-8")));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Cannot sync run "${runId}": failed to read ${paths.tasksPath}: ${detail}`);
  }
  const { repos, isMultiRepo, primaryRepoRoot } = await resolveRunRepos(
    runId,
    state,
    tasksFile,
    options.cwd,
  );
  if (repoAlias !== undefined && !Object.hasOwn(repos, repoAlias)) {
    throw new Error(
      `Unknown repository alias "${repoAlias}" for run "${runId}". Available aliases: ${Object.keys(repos).join(", ")}`,
    );
  }

  // Same target selection as `pato merge`: repos touched by the run's tasks, plus any
  // untouched repo that still has a feature branch.
  const touchedAliases = new Set(tasksFile.tasks.map((task) => task.repo ?? "default"));
  const targets: RepoSyncTarget[] = [];
  for (const [alias, repo] of Object.entries(repos)) {
    if (repoAlias !== undefined && alias !== repoAlias) {
      continue;
    }
    const isTouched = tasksFile.tasks.length === 0 || touchedAliases.has(alias);
    if (isTouched || (await branchExists(repo.path, repo.feature_branch))) {
      targets.push({ alias, repo });
    }
  }
  if (targets.length === 0) {
    throw new Error(`Cannot sync run "${runId}": no repositories with a feature branch to sync`);
  }

  // Loading the base config and resolving each repo's config can report the same problem.
  const { warn } = collectWarnings(options.warn);
  const baseConfig = loadRunConfig({
    repoRoot: primaryRepoRoot,
    runDir: paths.runDir,
    isMultiRepo,
    globalConfigPath: options.globalConfigPath,
    gatesConfigPath: options.gatesConfigPath,
    cliOverrides,
    warn,
  });

  return syncRun({
    runId,
    runDir: paths.runDir,
    targets,
    strategy,
    resolveConflicts: options.resolve !== false,
    runGates: options.runGates !== false,
    dryRun: options.dryRun === true,
    baseConfig,
    gatesConfigPath: options.gatesConfigPath,
    cliOverrides,
    adapters: options.adapters,
    specContent: existsSync(paths.specPath) ? readFileSync(paths.specPath, "utf-8") : null,
    tasksFile,
    isMultiRepo,
    warn,
  });
}

/**
 * `pato sync <run-id> [options]`: brings a run's feature branches up to date with their base
 * branches. Exits 1 when any repo ends in conflict or failure, including in a dry run.
 */
async function handleSync(
  args: string[],
  flags: Map<string, string | boolean>,
  multiFlags: Map<string, string[]>,
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const usage =
    "Usage: pato sync <run-id> [--strategy <rebase|merge>] [--repo <alias>] [--no-resolve] [--no-gates] [--dry-run|-n] [--json]";
  const [rawRunId, extraArg] = args;
  if (!rawRunId) {
    throw new Error(usage);
  }
  if (extraArg !== undefined) {
    throw new Error(`Unexpected argument "${extraArg}". ${usage}`);
  }
  // `-n` only carries a value when written as `-n=<v>` or before `sync`; ignoring it
  // would turn an intended dry run into a real one.
  if (typeof flags.get("-n") === "string") {
    throw new Error(`-n does not take a value for sync. ${usage}`);
  }

  const strategyFlag = flags.get("--strategy") ?? "rebase";
  if (strategyFlag !== "rebase" && strategyFlag !== "merge") {
    throw new Error(`--strategy must be "rebase" or "merge", got "${strategyFlag}"`);
  }
  const repoFlags = multiFlags.get("--repo") ?? [];
  if (repoFlags.length > 1) {
    throw new Error("--repo may only be specified once for pato sync");
  }

  const result = await executeSyncRun({
    ...deps,
    runId: rawRunId,
    cliOverrides,
    strategy: strategyFlag,
    repo: repoFlags[0],
    resolve: flags.get("--no-resolve") !== true,
    runGates: flags.get("--no-gates") !== true,
    dryRun: flags.get("--dry-run") === true || flags.get("-n") === true,
    warn: (message) => deps.stderr(`[warn] ${message}\n`),
  });

  deps.stdout(
    flags.get("--json") === true
      ? `${JSON.stringify(toSyncJson(result), null, 2)}\n`
      : `${formatSyncSummary(result)}\n`,
  );
  return result.ok ? 0 : 1;
}

/** Stops a run's daemon, removes its worktrees and runner refs, and marks it aborted. */
export async function executeAbortRun(options: RunActionOptions): Promise<{
  runId: string;
  status: "aborted";
  stage: "done";
  cleanedWorktrees: number;
  warnings: string[];
}> {
  const { warnings, warn } = collectWarnings(options.warn);
  const { runId, paths, state } = loadRunByInput(options.runId, options);

  // Resolve all repositories before signaling the daemon so a failed legacy resolution
  // cannot leave a stopped daemon behind a run still marked running.
  const activeWorktreeTasks = Object.entries(state.tasks).filter(
    ([, taskState]) => taskState.worktree !== null,
  );
  // Single-repo E2E state is top-level (no alias); multi-repo state is keyed by alias.
  const e2eHealRecords = [
    [undefined, state.e2e_gates] as const,
    ...Object.entries(state.e2e_gates.repos ?? {}),
  ].filter(([, e2e]) => e2e.healing?.worktree !== undefined);
  const taskRepoAliases = new Map<string, string>();
  if (existsSync(paths.tasksPath)) {
    try {
      const parsedTasks = TasksFileSchema.parse(JSON.parse(readFileSync(paths.tasksPath, "utf-8")));
      for (const task of parsedTasks.tasks) {
        taskRepoAliases.set(task.id, task.repo ?? "default");
      }
    } catch {
      // Invalid tasks.json is tolerated here; metadata resolution still handles
      // legacy runs that only record repo_root in tasks.json.
    }
  }

  const metadata = readRunRepoMetadata(paths.runDir, state);
  let repos: ReposMap | undefined =
    metadata.repos !== undefined && Object.keys(metadata.repos).length > 0
      ? metadata.repos
      : undefined;
  let repoResolutionError: string | undefined;
  if (repos === undefined) {
    try {
      // Always attempt legacy resolution (recorded repo_root, then git-root
      // discovery from cwd) so ref cleanup can still run for runs with no
      // recorded repo metadata, even when all task worktree fields are null.
      const recordedRepoRoot = metadata.repoRoot;
      const resolvedRoot = await resolveRunRepoRoot(runId, recordedRepoRoot, options.cwd);
      repos = {
        default: {
          path: resolvedRoot,
          base_branch: "main",
          feature_branch: `feat/${runId}`,
        },
      };
    } catch (err) {
      // Preserve existing behavior when no repository can be resolved: only warn if
      // active worktrees actually needed a repository for cleanup.
      if (activeWorktreeTasks.length > 0 || e2eHealRecords.length > 0) {
        repoResolutionError = err instanceof Error ? err.message : String(err);
      }
    }
  }

  const pidToKill = state.pid;
  const shouldSignalPid = pidToKill !== null && isPidAlive(pidToKill);
  // Planning runs record the aborted state before signaling so the terminating
  // planner worker cannot overwrite it with a `planning_failed` transition while
  // shutting down. Other runs keep their current status until cleanup finishes so
  // a caller cannot observe `aborted` and start a new daemon via `pato resume`
  // while the old daemon is still alive or its worktrees are being removed.
  const isPlanningRun = state.status === "planning";
  if (isPlanningRun) {
    state.status = "aborted";
    state.stage = "done";
    state.pid = null;
    writeStateAtomic(paths.statePath, state);
  }

  // A run approved through `pato ui` records the server's own PID; never signal ourselves.
  if (pidToKill !== null && pidToKill !== process.pid && shouldSignalPid) {
    try {
      process.kill(pidToKill, "SIGTERM");
      options.log?.(`Sent SIGTERM to daemon pid ${pidToKill}\n`);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ESRCH") {
        warn(
          `Failed to kill pid ${pidToKill}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  if (repoResolutionError !== undefined) {
    warn(`Cannot clean up active worktrees: ${repoResolutionError}`);
  }

  let cleanedWorktrees = 0;
  for (const [taskId, taskState] of Object.entries(state.tasks)) {
    if (!taskState.worktree) {
      continue;
    }
    if (repos === undefined) {
      // Keep the recorded worktree path so a later abort from inside the repo can still
      // locate and clean it up.
      continue;
    }
    const alias = taskState.repo ?? taskRepoAliases.get(taskId) ?? "default";
    const targetRepo = repos[alias];
    if (targetRepo === undefined) {
      warn(`Failed to remove worktree ${taskState.worktree}: unknown repo alias "${alias}"`);
      continue;
    }
    try {
      await removeWorktree({
        repoRoot: targetRepo.path,
        // Legacy runs may store a repo-relative worktree path; resolve it against the
        // recorded repo rather than the invoking process cwd.
        worktreePath: resolve(targetRepo.path, taskState.worktree),
        branch: getTaskBranchName(runId, taskId),
      });
      cleanedWorktrees++;
      state.tasks[taskId] = {
        ...taskState,
        worktree: null,
      };
    } catch (err) {
      warn(
        `Failed to remove worktree ${taskState.worktree}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  for (const [alias, { healing }] of e2eHealRecords) {
    if (repos === undefined || healing?.worktree === undefined) {
      continue;
    }
    const worktreePath = healing.worktree.path;
    const targetRepo =
      alias === undefined ? (repos.default ?? Object.values(repos)[0]) : repos[alias];
    if (targetRepo === undefined) {
      warn(`Failed to remove worktree ${worktreePath}: unknown repo alias "${alias}"`);
      continue;
    }
    try {
      // The heal branch is deleted with the other runner refs below.
      await removeWorktree({ repoRoot: targetRepo.path, worktreePath });
      cleanedWorktrees++;
      delete healing.worktree;
    } catch (err) {
      warn(
        `Failed to remove worktree ${worktreePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (repos !== undefined) {
    const repoRoots = new Set(Object.values(repos).map((repo) => repo.path));
    for (const repoRoot of repoRoots) {
      try {
        await cleanupRunRefs(repoRoot, runId);
      } catch (err) {
        warn(
          `Failed to clean up runner refs in ${repoRoot}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  state.status = "aborted";
  state.stage = "done";
  state.pid = null;
  writeStateAtomic(paths.statePath, state);

  return { runId, status: "aborted", stage: "done", cleanedWorktrees, warnings: [...warnings] };
}

async function handleAbort(
  args: string[],
  deps: Required<Pick<CliDependencies, "cwd" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "runsDir">,
): Promise<number> {
  const rawRunId = args[0];
  if (!rawRunId) {
    throw new Error("Usage: pato abort <run-id>");
  }

  const { runId, cleanedWorktrees } = await executeAbortRun({
    ...deps,
    runId: rawRunId,
    log: deps.stdout,
    warn: (message) => deps.stderr(`[warn] ${message}\n`),
  });
  deps.stdout(`Aborted run "${runId}" (cleaned up ${cleanedWorktrees} active worktree(s)).\n`);
  return 0;
}

const PLAN_PID_HANDOFF_MARKER = ".plan-pid-handoff";

interface ShutdownSignalHandling {
  controller: AbortController;
  receivedSignal: () => NodeJS.Signals | undefined;
  dispose: () => void;
}

/**
 * Installs SIGTERM/SIGINT handlers that trigger an AbortSignal so in-flight
 * planner adapters can tear down their child process groups before the process
 * exits. The default signal termination behavior is intentionally replaced.
 */
function installShutdownSignalHandlers(): ShutdownSignalHandling {
  const controller = new AbortController();
  let received: NodeJS.Signals | undefined;
  const onSigterm = () => {
    if (received === undefined) {
      received = "SIGTERM";
    }
    controller.abort("SIGTERM");
  };
  const onSigint = () => {
    if (received === undefined) {
      received = "SIGINT";
    }
    controller.abort("SIGINT");
  };
  process.on("SIGTERM", onSigterm);
  process.on("SIGINT", onSigint);
  return {
    controller,
    receivedSignal: () => received,
    dispose: () => {
      process.off("SIGTERM", onSigterm);
      process.off("SIGINT", onSigint);
    },
  };
}

function exitCodeForShutdownSignal(signal: NodeJS.Signals | undefined): number {
  return signal === "SIGINT" ? 130 : 143;
}

function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolveWait) => {
    let timer: ReturnType<typeof setTimeout>;
    const onAbort = () => {
      clearTimeout(timer);
      resolveWait();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveWait();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Waits until the spawning parent has finished recording the worker PID (and
 * removed the handoff marker). The parent can still write `state.json` until it
 * removes the marker, so only clear a stale marker once the recorded parent PID
 * is confirmed dead; otherwise the worker could race ahead and have its
 * terminal state overwritten by the parent's delayed PID write.
 */
async function waitForPlanPidHandoff(runDir: string, signal?: AbortSignal): Promise<void> {
  const markerPath = join(runDir, PLAN_PID_HANDOFF_MARKER);
  for (;;) {
    if (signal?.aborted) {
      return;
    }
    let raw: string;
    try {
      raw = readFileSync(markerPath, "utf-8").trim();
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return;
      }
      throw err;
    }

    const match = /^(\d+)$/.exec(raw);
    const parentPid = match ? Number(match[1]) : null;
    if (parentPid !== null && !isPidAlive(parentPid)) {
      // The parent process is gone and can no longer write state.json, so the
      // marker is stale and safe to clear.
      try {
        rmSync(markerPath, { force: true });
      } catch {
        // Best-effort cleanup of a stale handoff marker.
      }
      return;
    }

    // The parent is still alive (or the marker is momentarily empty while being
    // written). Keep waiting until it removes the marker or dies.
    await waitWithAbort(10, signal);
  }
}

function resolveWorkerPlanLogPath(recorded: string | null | undefined, runDir: string): string {
  return typeof recorded === "string" && recorded.length > 0 && isAbsolute(recorded)
    ? recorded
    : getPlanLogPath(runDir);
}

async function handlePlanWorker(
  args: string[],
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr" | "spawnDaemon">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const rawRunId = args[0];
  if (!rawRunId) {
    throw new Error("Usage: pato _plan <run-id>");
  }

  const log = (msg: string) => {
    deps.stdout(`[${new Date().toISOString()}] ${msg}\n`);
  };

  const { runId, paths } = resolveRunByInput(rawRunId, deps);
  const shutdown = installShutdownSignalHandlers();
  try {
    await waitForPlanPidHandoff(paths.runDir, shutdown.controller.signal);
    const receivedDuringHandoff = shutdown.receivedSignal();
    if (receivedDuringHandoff !== undefined) {
      log(
        `Planner worker interrupted by ${receivedDuringHandoff} before starting for run "${runId}"`,
      );
      return exitCodeForShutdownSignal(receivedDuringHandoff);
    }

    const startingState = readStateFile(paths.statePath);
    if (startingState.status !== "planning") {
      deps.stderr(
        `[${new Date().toISOString()}] [error] Refusing to run planner worker for run "${runId}": status is "${startingState.status}" (must be "planning")\n`,
      );
      return 1;
    }
    if (
      startingState.pid !== null &&
      startingState.pid !== process.pid &&
      isPidAlive(startingState.pid)
    ) {
      deps.stderr(
        `[${new Date().toISOString()}] [error] Refusing to run planner worker for run "${runId}": planner pid ${startingState.pid} is still alive\n`,
      );
      return 1;
    }

    try {
      const state = startingState;
      const spec = readFileSync(paths.specPath, "utf-8").trim();
      const repos: ReposMap = state.repos ?? {};
      if (Object.keys(repos).length === 0) {
        throw new Error(
          `Run "${runId}" does not record any repositories in state.json; cannot run planner`,
        );
      }
      const isSingleRepo = Object.keys(repos).length === 1;
      const planLogPath = resolveWorkerPlanLogPath(state.plan_log, paths.runDir);

      log(`Planner worker started for run "${runId}" (pid ${process.pid})`);
      await runPlanner({
        runDir: paths.runDir,
        runId,
        spec,
        repos,
        isSingleRepo,
        globalConfigPath: deps.globalConfigPath,
        gatesConfigPath: deps.gatesConfigPath,
        cliOverrides,
        adapters: deps.adapters,
        pid: process.pid,
        planLogPath,
        redirectedLog: true,
        log,
        warn: (msg) => deps.stderr(`[${new Date().toISOString()}] [warn] ${msg}\n`),
        signal: shutdown.controller.signal,
      });
      log(`Planner worker finished for run "${runId}"`);

      if (
        shutdown.receivedSignal() !== undefined ||
        readStateFile(paths.statePath).status !== "awaiting_approval"
      ) {
        return 0;
      }
      // A failure past this point is not a planning failure: the plan stays approvable.
      try {
        const primaryRepo = repos.default ?? Object.values(repos)[0]!;
        const autoApprove = resolveAutoApprove({
          repoRoot: primaryRepo.path,
          isMultiRepo: !isSingleRepo,
          globalConfigPath: deps.globalConfigPath,
          gatesConfigPath: deps.gatesConfigPath,
          cliOverrides,
        });
        if (autoApprove) {
          const { pid } = await startApprovedRunDaemon({
            ...deps,
            runId,
            cliOverrides,
            log: (text) => deps.stdout(`[${new Date().toISOString()}] ${text}`),
          });
          log(`Auto-approved run "${runId}". Daemon started (pid ${pid})`);
        }
        return 0;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        deps.stderr(`[${new Date().toISOString()}] [error] Auto-approve failed: ${message}\n`);
        try {
          const current = readStateFile(paths.statePath);
          if (current.status === "awaiting_approval") {
            writeStateAtomic(paths.statePath, { ...current, error: message, pid: null });
          }
        } catch {
          // Best-effort error recording
        }
        return 1;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const receivedSignal = shutdown.receivedSignal();
      if (receivedSignal !== undefined) {
        deps.stderr(
          `[${new Date().toISOString()}] [error] Planner worker interrupted by ${receivedSignal}: ${message}\n`,
        );
      } else {
        deps.stderr(`[${new Date().toISOString()}] [error] Planner worker failed: ${message}\n`);
      }
      try {
        const state = readStateFile(paths.statePath);
        // Preserve a state transition (such as `aborted`) recorded by another
        // process before this worker began shutting down.
        if (state.status === "planning") {
          writeStateAtomic(paths.statePath, {
            ...state,
            status: "planning_failed",
            stage: "done",
            planning_error: message,
            plan_log: resolveWorkerPlanLogPath(state.plan_log, paths.runDir),
            pid: null,
          });
        }
      } catch {
        // Best-effort state cleanup
      }
      return receivedSignal !== undefined ? exitCodeForShutdownSignal(receivedSignal) : 1;
    }
  } finally {
    shutdown.dispose();
  }
}

async function handleDaemon(
  args: string[],
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const rawRunId = args[0];
  if (!rawRunId) {
    throw new Error("Usage: pato _daemon <run-id>");
  }

  const { runId, paths } = resolveRunByInput(rawRunId, deps);
  const log = (msg: string) => {
    deps.stdout(`[${new Date().toISOString()}] ${msg}\n`);
  };

  try {
    const state = readStateFile(paths.statePath);
    // Parse tasks.json strictly so corrupt task files surface as their own error.
    const rawTasksJson = JSON.parse(readFileSync(paths.tasksPath, "utf-8")) as Record<
      string,
      unknown
    >;
    const tasksFile = TasksFileSchema.parse(rawTasksJson);
    const { isMultiRepo, primaryRepoRoot } = await resolveRunRepos(
      runId,
      state,
      tasksFile,
      deps.cwd,
    );
    if (isMultiRepo) {
      // Multi-repo runs record repo_root only under repos, never at the top level.
      let stateChanged = false;
      if (state.repo_root !== undefined) {
        delete state.repo_root;
        stateChanged = true;
      }
      if (stateChanged) {
        writeStateAtomic(paths.statePath, state);
      }
      if (rawTasksJson.repo_root !== undefined) {
        const { repo_root: _droppedRepoRoot, ...rest } = rawTasksJson;
        writeFileSync(paths.tasksPath, `${JSON.stringify(rest, null, 2)}\n`, "utf-8");
      }
    } else if (state.repo_root !== primaryRepoRoot) {
      state.repo_root = primaryRepoRoot;
      writeStateAtomic(paths.statePath, state);
    }
    const config = loadRunConfig({
      repoRoot: primaryRepoRoot,
      runDir: paths.runDir,
      isMultiRepo,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
      cliOverrides,
      warn: (msg) => deps.stderr(`[${new Date().toISOString()}] [warn] ${msg}\n`),
    });

    log(`Daemon started for run "${runId}" (pid ${process.pid})`);
    const result = await runOrchestrator({
      repoRoot: primaryRepoRoot,
      runDir: paths.runDir,
      config,
      adapters: deps.adapters,
      pid: process.pid,
      log,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: isMultiRepo ? undefined : deps.gatesConfigPath,
      cliOverrides,
      e2eRetry:
        flags.get("--retry-e2e") === true
          ? { skipReview: flags.get("--skip-review") === true }
          : undefined,
    });
    log(`Daemon finished for run "${runId}" with status: ${result.state.status}`);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.stderr(`[${new Date().toISOString()}] [error] Daemon failed: ${message}\n`);
    try {
      const state = readStateFile(paths.statePath);
      state.status = "partial_failure";
      state.stage = "done";
      state.error = message;
      state.pid = null;
      writeStateAtomic(paths.statePath, state);
    } catch {
      // Best-effort state cleanup
    }
    return 1;
  }
}

export async function runCli(argv: string[], overrides: CliDependencies = {}): Promise<number> {
  const cwd = overrides.cwd ?? process.cwd();
  const deps = {
    cwd,
    globalConfigPath: resolveConfigPath(
      overrides.globalConfigPath ?? process.env.PATO_GLOBAL_CONFIG,
      cwd,
    ),
    gatesConfigPath: resolveConfigPath(
      overrides.gatesConfigPath ?? process.env.PATO_GATES_CONFIG,
      cwd,
    ),
    runsDir: overrides.runsDir,
    stateDir: overrides.stateDir,
    adapters: overrides.adapters ?? createDefaultAdapterRegistry(),
    stdout: overrides.stdout ?? ((text: string) => process.stdout.write(text)),
    stderr: overrides.stderr ?? ((text: string) => process.stderr.write(text)),
    spawnDaemon: overrides.spawnDaemon ?? defaultSpawnDaemon,
    spawnPlanner: overrides.spawnPlanner ?? defaultSpawnPlanner,
    prCommandRunner: overrides.prCommandRunner,
    isTTY: overrides.isTTY,
    env: overrides.env,
    signal: overrides.signal,
    followPollIntervalMs: overrides.followPollIntervalMs,
    confirm: overrides.confirm,
    now: overrides.now,
    uiStaticDir: overrides.uiStaticDir ?? process.env.PATO_UI_STATIC_DIR,
  };

  let parsed: ParsedGlobalArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    deps.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const [command, ...restArgs] = parsed.positionals;

  const printVersion = (): number => {
    deps.stdout(
      parsed.flags.get("--json") === true
        ? `${JSON.stringify(getBuildInfo(), null, 2)}\n`
        : `${formatVersionString()}\n`,
    );
    return 0;
  };

  if (!command) {
    if (parsed.flags.get("--version") === true || parsed.flags.get("-v") === true) {
      return printVersion();
    }
    deps.stdout(getUsageText());
    return 0;
  }

  // Help is dispatched before any handler so it never validates arguments or touches state.
  const printCommandHelp = (name: string): number => {
    const entry = getCommandHelp(name);
    if (!entry) {
      deps.stderr(formatUnknownHelpCommandError(name));
      return 1;
    }
    deps.stdout(formatCommandHelp(entry));
    return 0;
  };
  if (command === "help") {
    const [topic] = restArgs;
    if (topic === undefined || topic === "help") {
      deps.stdout(getUsageText());
      return 0;
    }
    return printCommandHelp(topic);
  }
  if (parsed.flags.get("--help") === true || parsed.flags.get("-h") === true) {
    return printCommandHelp(command);
  }

  try {
    switch (command) {
      case "plan":
        return await handlePlan(
          restArgs,
          parsed.flags,
          parsed.multiFlags,
          parsed.cliOverrides,
          deps,
        );
      case "replan":
        return await handleReplan(restArgs, parsed.cliOverrides, deps);
      case "approve":
        return await handleApprove(restArgs, parsed.flags, parsed.cliOverrides, deps);
      case "list":
        return await handleList(parsed.flags, deps);
      case "status":
        return await handleStatus(restArgs, parsed.flags, deps);
      case "show":
        return handleShow(restArgs, deps);
      case "logs":
        return await handleLogs(restArgs, parsed.flags, deps);
      case "ui":
        return await handleUi(restArgs, parsed.flags, deps);
      case "resume":
        return await handleResume(restArgs, parsed.flags, parsed.cliOverrides, deps);
      case "retry":
        return await handleRetry(restArgs, parsed.flags, parsed.cliOverrides, deps);
      case "merge":
        return await handleMerge(restArgs, parsed.flags, parsed.cliOverrides, deps);
      case "sync":
        return await handleSync(
          restArgs,
          parsed.flags,
          parsed.multiFlags,
          parsed.cliOverrides,
          deps,
        );
      case "pr":
        return await handlePr(restArgs, parsed.flags, deps);
      case "abort":
        return await handleAbort(restArgs, deps);
      case "prune": {
        // Captured output (programmatic use, tests) is not a terminal unless declared so.
        const captured = overrides.stdout !== undefined;
        return await handlePrune(restArgs, parsed.flags, {
          ...deps,
          isTTY: overrides.isTTY ?? (!captured && Boolean(process.stdout.isTTY)),
          stdinIsTTY: overrides.stdinIsTTY ?? (!captured && Boolean(process.stdin.isTTY)),
        });
      }
      case "upgrade":
        return await handleUpgradeCommand(restArgs, parsed.flags, {
          ...deps,
          ...overrides.upgradeDeps,
        });
      case "version":
        if (restArgs.length > 0) {
          throw new Error(`Unexpected argument "${restArgs[0]}". Usage: pato version [--json]`);
        }
        return printVersion();
      case "_plan":
        return await handlePlanWorker(restArgs, parsed.cliOverrides, deps);
      case "_daemon":
        return await handleDaemon(restArgs, parsed.flags, parsed.cliOverrides, deps);
      default:
        deps.stderr(`Unknown command: "${command}"\n\n${getUsageText()}`);
        return 1;
    }
  } catch (err) {
    deps.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) {
        process.exit(code);
      }
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
