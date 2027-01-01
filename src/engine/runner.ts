import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type CliConfigOverrides, resolveRepoConfig } from "../config.ts";
import {
  buildBuilderPrompt,
  buildInvestigatorPrompt,
  buildReviewerPrompt,
  type CrossRepoUpstreamChange,
  DEFAULT_MAX_DIFF_CHARS,
  getSystemPrompt,
  loadContextFiles,
} from "../prompts.ts";
import {
  type E2eGateResult,
  type E2eGateStatus,
  type InvestigatorOutput,
  InvestigatorOutputSchema,
  type PatoConfig,
  type ReposMap,
  type ReviewAttemptRecord,
  type ReviewerOutput,
  ReviewerOutputSchema,
  type RunStage,
  type RunStatus,
  type StateFile,
  type StateFileInput,
  StateFileSchema,
  type Task,
  type TaskState,
  type TasksFile,
  TasksFileSchema,
} from "../schemas.ts";
import {
  type AdapterRegistry,
  createDefaultAdapterRegistry,
  parseOrRepairStructuredOutput,
} from "./adapters/index.ts";
import { getDownstreamTaskIds, validateDag } from "./dag.ts";
import { formatGateFailures, type GateRunResult, runCommands, runGates } from "./gates.ts";
import {
  commitWorktreeChanges,
  createReviewSnapshot,
  createWorktree,
  deleteTaskReviewRefs,
  detachWorktreeHead,
  ensureFeatureBranch,
  getChangedFiles,
  getCommitDiffSummary,
  getCurrentBranch,
  getDeltaDiff,
  getDiff,
  getHeadSha,
  getTaskBranchName,
  getTaskMergeRefName,
  getTaskReviewRefName,
  getWorktreePath,
  MergeLock,
  mergeWorktree,
  removeWorktree,
  runGit,
  runShellCommand,
  type WorktreeInfo,
} from "./git.ts";

/**
 * Bounded FIFO async semaphore used for `agentSem` and `gateSem`.
 */
export class Semaphore {
  private available: number;
  private readonly queue: Array<() => void> = [];

  constructor(maxPermits: number) {
    if (!Number.isInteger(maxPermits) || maxPermits <= 0) {
      throw new Error(`Semaphore maxPermits must be a positive integer, got ${maxPermits}`);
    }
    this.available = maxPermits;
  }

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
            this.available++;
          }
        };
        resolve(release);
      };

      if (this.available > 0) {
        this.available--;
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

let atomicWriteCounter = 0;

/**
 * Atomically writes `state.json` via a temporary file in the same directory followed by `rename`.
 */
export function writeStateAtomic(statePath: string, state: StateFileInput): void {
  const validated = StateFileSchema.parse({
    ...state,
    updated_at: new Date().toISOString(),
  });
  mkdirSync(dirname(statePath), { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${++atomicWriteCounter}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, "utf-8");
  renameSync(tmpPath, statePath);
}

export function readStateFile(statePath: string): StateFile {
  const raw = readFileSync(statePath, "utf-8");
  return StateFileSchema.parse(JSON.parse(raw));
}

export function createInitialTaskState(repo = "default"): TaskState {
  return {
    repo,
    status: "pending",
    attempts: 0,
    investigated: false,
    worktree: null,
    commit_sha: null,
    last_error: null,
    skip_review: false,
  };
}

export function createInitialState(
  tasksFile: TasksFile,
  status: RunStatus = "awaiting_approval",
  pid: number | null = null,
): StateFile {
  const now = new Date().toISOString();
  const tasks: Record<string, TaskState> = {};
  for (const task of tasksFile.tasks) {
    tasks[task.id] = createInitialTaskState(task.repo ?? "default");
  }
  const stage: RunStage =
    status === "planning"
      ? "planning"
      : status === "awaiting_approval"
        ? "awaiting_approval"
        : status === "running"
          ? "executing"
          : "done";
  return {
    run_id: tasksFile.run_id,
    ...(tasksFile.repo_root !== undefined ? { repo_root: tasksFile.repo_root } : {}),
    ...(tasksFile.repos !== undefined ? { repos: tasksFile.repos } : {}),
    status,
    stage,
    error: null,
    e2e_gates: {
      status: "pending",
      results: [],
    },
    pid,
    started_at: now,
    updated_at: now,
    merged_at: null,
    merge_commit: null,
    tasks,
  };
}

function truncateText(text: string, maxChars = 4_000): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  const suffix = "\n...[truncated]";
  return `${trimmed.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

export interface RunOrchestratorOptions {
  /**
   * Root directory of the target git repository. Optional; when omitted, falls back to
   * `repo_root` recorded in `state.json`/`tasks.json`.
   */
  repoRoot?: string;
  /** Run directory containing `tasks.json`, `spec.md`, `state.json`, and `logs/`. */
  runDir: string;
  /** Resolved Pato configuration. */
  config: PatoConfig;
  /** Adapter registry used to resolve per-role harnesses (defaults to PiAdapter). */
  adapters?: AdapterRegistry;
  /** Optional PID to record in `state.json` while running (defaults to `process.pid`). */
  pid?: number;
  /** Optional logger for orchestrator lifecycle events. */
  log?: (message: string) => void;
  /** Optional path to global config YAML (retained for caller compatibility). */
  globalConfigPath?: string;
  /** Optional path to a repo-local gates YAML for single-repo runs. */
  gatesConfigPath?: string;
  /** Optional CLI flag overrides re-applied to per-repo config resolution. */
  cliOverrides?: CliConfigOverrides;
  /** Optional pre-resolved per-repo configurations keyed by repo alias. */
  repoConfigs?: Record<string, PatoConfig>;
}

export interface OrchestratorResult {
  state: StateFile;
  e2eResult?: GateRunResult;
  /** Per-repo E2E gate results keyed by repo alias for multi-repo runs. */
  e2eResultsByRepo?: Record<string, GateRunResult>;
}

const MAX_CROSS_REPO_DIFF_CHARS = 8_000;
const MAX_CROSS_REPO_TOTAL_CHARS = 24_000;
const CROSS_REPO_SECTION_PREAMBLE =
  "## Cross-Repo Upstream Changes\n\nUpstream tasks in other repositories changed code that this task depends on. Use the following diffs as the source of truth for cross-repo contracts and APIs.";
const TRUNCATED_SUFFIX = "\n...[truncated]";

function sanitizeRepoAliasForWorktree(alias: string): string {
  // Percent-encode every path-unsafe character instead of collapsing runs to "-".
  // This is injective: distinct aliases such as "api/v2" and "api-v2" map to
  // distinct ("api%2Fv2" vs "api-v2") suffixes and can never share a worktree path.
  const encoded = alias.replace(/[^A-Za-z0-9._-]/gu, (char) =>
    Array.from(
      Buffer.from(char, "utf8"),
      (byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
    ).join(""),
  );
  const base = encoded.length > 0 ? encoded : "repo";
  if (base.length <= 80) {
    return base;
  }
  // Keep filenames within filesystem limits while staying collision-resistant.
  const hash = createHash("sha256").update(alias).digest("hex").slice(0, 10);
  return `${base.slice(0, 40)}-${hash}`;
}

function applyCliOverridesToConfig(
  config: PatoConfig,
  cliOverrides: CliConfigOverrides | undefined,
): PatoConfig {
  if (!cliOverrides) {
    return config;
  }
  const engine = { ...config.engine };
  if (cliOverrides.maxAgents !== undefined) {
    engine.max_concurrent_agents = cliOverrides.maxAgents;
  }
  if (cliOverrides.maxGates !== undefined) {
    engine.max_concurrent_gates = cliOverrides.maxGates;
  }
  if (
    engine.max_concurrent_agents === config.engine.max_concurrent_agents &&
    engine.max_concurrent_gates === config.engine.max_concurrent_gates
  ) {
    return config;
  }
  return { ...config, engine };
}

function canonicalizePath(inputPath: string): string {
  try {
    return realpathSync(inputPath);
  } catch {
    return resolve(inputPath);
  }
}

async function isRegisteredLinkedWorktree(
  repoRoot: string,
  resolvedPath: string,
): Promise<boolean> {
  // Verify the path's `.git` metadata is a linked-worktree pointer file, not a
  // standalone checkout (whose `.git` is a directory) or an unrelated directory.
  const dotGitPath = join(resolvedPath, ".git");
  try {
    if (!existsSync(dotGitPath) || !statSync(dotGitPath).isFile()) {
      return false;
    }
  } catch {
    return false;
  }

  let dotGitContent: string;
  try {
    dotGitContent = readFileSync(dotGitPath, "utf-8");
  } catch {
    return false;
  }
  const gitdirMatch = dotGitContent.match(/^gitdir:\s*(.+)$/m);
  if (!gitdirMatch?.[1]) {
    return false;
  }
  const linkedGitDir = canonicalizePath(resolve(resolvedPath, gitdirMatch[1].trim()));
  try {
    if (!statSync(linkedGitDir).isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }

  const commonDirRes = await runGit(["rev-parse", "--git-common-dir"], repoRoot);
  if (commonDirRes.exitCode !== 0) {
    return false;
  }
  const commonDirRaw = commonDirRes.stdout.trim();
  if (commonDirRaw.length === 0) {
    return false;
  }
  const repoCommonDir = canonicalizePath(resolve(repoRoot, commonDirRaw));
  if (dirname(linkedGitDir) !== canonicalizePath(join(repoCommonDir, "worktrees"))) {
    return false;
  }

  const backlinkPath = join(linkedGitDir, "gitdir");
  try {
    if (!existsSync(backlinkPath) || !statSync(backlinkPath).isFile()) {
      return false;
    }
  } catch {
    return false;
  }
  let backlinkContent: string;
  try {
    backlinkContent = readFileSync(backlinkPath, "utf-8").trim();
  } catch {
    return false;
  }
  if (backlinkContent.length === 0) {
    return false;
  }
  if (canonicalizePath(resolve(linkedGitDir, backlinkContent)) !== canonicalizePath(dotGitPath)) {
    return false;
  }

  const listRes = await runGit(["worktree", "list", "--porcelain"], repoRoot);
  if (listRes.exitCode !== 0) {
    return false;
  }
  const registeredPaths = listRes.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim())
    .filter((line) => line.length > 0)
    .map((line) => canonicalizePath(line));
  const target = canonicalizePath(resolvedPath);
  const primary = canonicalizePath(repoRoot);
  // The first entry is the repository's primary worktree; only accept linked worktrees
  // registered to this repository, never the primary checkout itself.
  const index = registeredPaths.indexOf(target);
  return index > 0 && target !== primary;
}

function createDiffFence(diff: string): string {
  let maxBacktickRun = 0;
  for (const match of diff.matchAll(/`+/g)) {
    maxBacktickRun = Math.max(maxBacktickRun, match[0].length);
  }
  return "`".repeat(Math.max(3, maxBacktickRun + 1));
}

/** Mirrors `formatCrossRepoChangesSection` in `src/prompts.ts` exactly. */
function formatCrossRepoEntry(change: CrossRepoUpstreamChange): string {
  const shortSha = change.commitSha.slice(0, 7);
  const title = change.taskTitle?.trim();
  const heading = `### Upstream Task: ${change.taskId} (repo: \`${change.repoAlias}\`, commit: \`${shortSha}\`)${title ? ` — ${title}` : ""}`;
  const fence = createDiffFence(change.diff);
  const diffBody = change.diff.endsWith("\n") ? change.diff : `${change.diff}\n`;
  return `${heading}\n\n${fence}diff\n${diffBody}${fence}`;
}

function formatCrossRepoEntryWithMeta(
  base: Omit<CrossRepoUpstreamChange, "diff">,
  diff: string,
): string {
  return formatCrossRepoEntry({ ...base, diff });
}

/**
 * Truncates `diff` until its fully rendered prompt entry (heading, fences, and
 * separators included) fits within `maxEntryChars`. Returns `null` when even a
 * minimal non-empty entry cannot fit.
 */
function fitCrossRepoDiffToBudget(
  base: Omit<CrossRepoUpstreamChange, "diff">,
  diff: string,
  maxEntryChars: number,
): string | null {
  if (diff.trim().length === 0) {
    return null;
  }
  if (formatCrossRepoEntryWithMeta(base, diff).length <= maxEntryChars) {
    return diff;
  }

  const fits = (candidate: string): boolean =>
    candidate.trim().length > 0 &&
    formatCrossRepoEntryWithMeta(base, candidate).length <= maxEntryChars;

  // Prefer a prefix that keeps a complete truncation marker.
  let lo = 1;
  let hi = diff.length;
  let withMarker: string | null = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const prefix = diff.slice(0, mid);
    const candidate = `${prefix}${TRUNCATED_SUFFIX}`;
    if (prefix.trim().length > 0 && fits(candidate)) {
      withMarker = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (withMarker !== null) {
    return withMarker;
  }

  lo = 0;
  hi = diff.length;
  let plain: string | null = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = diff.slice(0, mid);
    if (fits(candidate)) {
      plain = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return plain;
}

function createE2eInfrastructureFailure(command: string, error: unknown): GateRunResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    passed: false,
    matchedGroups: [],
    results: [
      {
        command,
        exitCode: 1,
        stdout: "",
        stderr: message,
        passed: false,
        durationMs: 0,
        timedOut: false,
      },
    ],
  };
}

/**
 * Executes the Pato DAG orchestrator loop until every task is either `merged` or `blocked`,
 * runs `e2e_gates` if all tasks merged, updates final `state.json`, clears `pid`, and returns.
 */
export async function runOrchestrator(
  options: RunOrchestratorOptions,
): Promise<OrchestratorResult> {
  const { runDir, config } = options;
  const adapters = options.adapters ?? createDefaultAdapterRegistry();
  const log = options.log ?? (() => {});

  const tasksPath = join(runDir, "tasks.json");
  const specPath = join(runDir, "spec.md");
  const statePath = join(runDir, "state.json");
  const logsDir = join(runDir, "logs");
  const promptsDir = join(runDir, "prompts");

  mkdirSync(logsDir, { recursive: true });

  const tasksFile = TasksFileSchema.parse(JSON.parse(readFileSync(tasksPath, "utf-8")));
  validateDag(tasksFile.tasks);

  const spec = existsSync(specPath) ? readFileSync(specPath, "utf-8") : "";

  // Load or initialize state.json
  let state: StateFile;
  if (existsSync(statePath)) {
    state = readStateFile(statePath);
    for (const task of tasksFile.tasks) {
      if (!state.tasks[task.id]) {
        state.tasks[task.id] = createInitialTaskState(task.repo ?? "default");
      }
    }
  } else {
    state = createInitialState(tasksFile, "running", options.pid ?? process.pid);
  }

  const stateRepos =
    state.repos !== undefined && Object.keys(state.repos).length > 0 ? state.repos : undefined;
  const tasksRepos =
    tasksFile.repos !== undefined && Object.keys(tasksFile.repos).length > 0
      ? tasksFile.repos
      : undefined;
  const explicitRepos = tasksRepos ?? stateRepos;

  let resolvedRepos: ReposMap;
  let legacyRepoRoot: string | undefined;

  if (explicitRepos !== undefined) {
    resolvedRepos = explicitRepos;
  } else {
    const repoRoot = options.repoRoot ?? state.repo_root ?? tasksFile.repo_root;
    if (repoRoot === undefined) {
      throw new Error(
        "Missing repo_root: provide options.repoRoot or record repo_root in state.json/tasks.json",
      );
    }
    legacyRepoRoot = repoRoot;
    resolvedRepos = {
      default: {
        path: resolve(repoRoot),
        base_branch: tasksFile.base_branch,
        feature_branch: tasksFile.feature_branch,
      },
    };
  }

  const isMultiRepo = Object.keys(resolvedRepos).length > 1;

  for (const task of tasksFile.tasks) {
    const alias = task.repo ?? "default";
    if (!Object.hasOwn(resolvedRepos, alias)) {
      const available = Object.keys(resolvedRepos).join(", ");
      throw new Error(
        `Task "${task.id}" references repo alias "${alias}" which is not defined in repos. Available aliases: ${available}`,
      );
    }
  }

  const usedRepoAliases = new Set(tasksFile.tasks.map((task) => task.repo ?? "default"));
  let touchedRepoAliases = Object.keys(resolvedRepos).filter((alias) => usedRepoAliases.has(alias));
  if (touchedRepoAliases.length === 0) {
    touchedRepoAliases = Object.keys(resolvedRepos);
  }

  const repoConfigs = new Map<string, PatoConfig>();
  for (const alias of touchedRepoAliases) {
    const repo = resolvedRepos[alias];
    if (!repo) {
      continue;
    }
    const repoConfig =
      options.repoConfigs?.[alias] ??
      resolveRepoConfig(config, repo.path, {
        gatesConfigPath: isMultiRepo ? undefined : options.gatesConfigPath,
        cliOverrides: options.cliOverrides,
        warn: (msg) => log(`[warn] ${msg}`),
        inheritBaseGatesIfMissing: !isMultiRepo,
      });
    repoConfigs.set(alias, repoConfig);
  }

  const persistState = () => {
    state.updated_at = new Date().toISOString();
    writeStateAtomic(statePath, state);
  };

  const updateTaskState = (taskId: string, patch: Partial<TaskState>) => {
    const existing = state.tasks[taskId] ?? createInitialTaskState();
    state.tasks[taskId] = { ...existing, ...patch };
    persistState();
  };

  const propagateBlocked = (blockedTaskId: string) => {
    const downstreamIds = getDownstreamTaskIds(tasksFile.tasks, blockedTaskId);
    let changed = false;
    for (const depId of downstreamIds) {
      const depState = state.tasks[depId];
      if (depState && depState.status === "pending") {
        state.tasks[depId] = {
          ...depState,
          status: "blocked",
          last_error: `Blocked by upstream task "${blockedTaskId}"`,
        };
        changed = true;
      }
    }
    if (changed) {
      persistState();
    }
  };

  if (explicitRepos !== undefined) {
    state.repos = resolvedRepos;
  } else {
    state.repo_root = state.repo_root ?? tasksFile.repo_root ?? resolve(legacyRepoRoot!);
  }
  state.status = "running";
  state.stage = "executing";
  state.error = null;
  state.e2e_gates = { status: "pending", results: [] };
  state.pid = options.pid ?? process.pid;
  if (!state.started_at) {
    state.started_at = new Date().toISOString();
  }
  persistState();

  // Ensure each touched repo's feature branch exists before launching any worktrees
  try {
    for (const alias of touchedRepoAliases) {
      const repo = resolvedRepos[alias];
      if (!repo) {
        continue;
      }
      await ensureFeatureBranch(repo.path, repo.feature_branch, repo.base_branch, { log });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.status = "partial_failure";
    state.stage = "done";
    state.error = truncateText(`Git setup failed: ${msg}`);
    state.pid = null;
    persistState();
    throw err;
  }

  // Propagate any pre-existing blocked tasks (e.g. after resume)
  for (const task of tasksFile.tasks) {
    if (state.tasks[task.id]?.status === "blocked") {
      propagateBlocked(task.id);
    }
  }

  // CLI concurrency overrides apply to execution semaphores as well as to
  // per-repo configs; otherwise a lower `--max-agents`/`--max-gates` would not cap
  // work launched by the scheduler.
  const executionConfig = applyCliOverridesToConfig(config, options.cliOverrides);
  const agentSem = new Semaphore(executionConfig.engine.max_concurrent_agents);
  const gateSem = new Semaphore(executionConfig.engine.max_concurrent_gates);
  const mergeLocks = new Map<string, MergeLock>();
  const getMergeLock = (repoAlias: string): MergeLock => {
    let lock = mergeLocks.get(repoAlias);
    if (!lock) {
      lock = new MergeLock();
      mergeLocks.set(repoAlias, lock);
    }
    return lock;
  };

  const executeTask = async (task: Task): Promise<"merged" | "blocked"> => {
    const taskRepoAlias = task.repo ?? "default";
    const taskRepo = resolvedRepos[taskRepoAlias];
    if (!taskRepo) {
      const msg = `Task "${task.id}" references unknown repo alias "${taskRepoAlias}"`;
      updateTaskState(task.id, {
        status: "blocked",
        last_error: truncateText(msg),
      });
      log(`[${task.id}] ${msg}`);
      return "blocked";
    }
    const taskConfig = repoConfigs.get(taskRepoAlias) ?? config;
    // Git interprets relative worktree paths against the target repo, while filesystem
    // and agent operations use them relative to the process cwd. Normalize per repo.
    const taskWorktreeRoot = resolve(taskRepo.path, taskConfig.engine.worktree_root);
    const builderAdapter = adapters.get(taskConfig.roles.builder.harness);
    const investigatorAdapter = adapters.get(taskConfig.roles.investigator.harness);
    const reviewerAdapter = adapters.get(taskConfig.roles.reviewer.harness);

    log(`[${task.id}] Starting task: ${task.title}`);
    updateTaskState(task.id, { status: "running", last_error: null });

    type ResolvedWorktree = Omit<WorktreeInfo, "branch"> & { branch: string | null };

    const resolveExistingWorktree = async (): Promise<ResolvedWorktree | null> => {
      const existingWorktree = state.tasks[task.id]?.worktree ?? null;
      if (!existingWorktree) {
        return null;
      }
      const resolvedPath = resolve(taskRepo.path, existingWorktree);
      if (!existsSync(resolvedPath) || !existsSync(join(resolvedPath, ".git"))) {
        return null;
      }
      const insideRes = await runGit(["rev-parse", "--is-inside-work-tree"], resolvedPath);
      if (insideRes.exitCode !== 0 || insideRes.stdout.trim() !== "true") {
        return null;
      }
      if (!(await isRegisteredLinkedWorktree(taskRepo.path, resolvedPath))) {
        return null;
      }
      const taskBranch = getTaskBranchName(tasksFile.run_id, task.id);
      const currentBranch = await getCurrentBranch(resolvedPath);
      if (currentBranch !== null && currentBranch !== taskBranch) {
        // Detach HEAD at the current commit without touching the index, working tree,
        // or the checked-out branch ref so builder commits, rebases, and cleanup never
        // mutate or delete a user-owned branch.
        await detachWorktreeHead(resolvedPath);
        log(
          `[${task.id}] Detached HEAD from branch "${currentBranch}" in reused worktree to preserve user branch`,
        );
      }
      return {
        path: resolvedPath,
        branch: currentBranch === taskBranch ? taskBranch : null,
        taskId: task.id,
        runId: tasksFile.run_id,
      };
    };

    let worktree: ResolvedWorktree | null;
    try {
      worktree = await resolveExistingWorktree();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateTaskState(task.id, {
        status: "blocked",
        last_error: truncateText(msg),
      });
      log(`[${task.id}] ${msg}`);
      return "blocked";
    }
    if (worktree) {
      updateTaskState(task.id, { worktree: worktree.path });
      log(`[${task.id}] Reusing existing worktree at ${worktree.path}`);
    } else {
      const targetWorktreePath = getWorktreePath(taskWorktreeRoot, tasksFile.run_id, task.id);
      if (
        existsSync(targetWorktreePath) &&
        !(await isRegisteredLinkedWorktree(taskRepo.path, targetWorktreePath))
      ) {
        // Force-creating over a standalone checkout or unrelated directory would let
        // removeWorktree recursively delete it after git refuses to remove it.
        const msg = `Refusing to overwrite existing path "${targetWorktreePath}": it is not a registered linked worktree for this repository`;
        updateTaskState(task.id, {
          status: "blocked",
          last_error: truncateText(msg),
        });
        log(`[${task.id}] ${msg}`);
        return "blocked";
      }
      try {
        worktree = await createWorktree({
          repoRoot: taskRepo.path,
          worktreeRoot: taskWorktreeRoot,
          runId: tasksFile.run_id,
          taskId: task.id,
          featureBranch: taskRepo.feature_branch,
          worktreeSetup: taskConfig.worktree_setup,
          force: true,
          // Synced once above; parallel tasks must not contend on `git fetch`.
          syncRemote: false,
        });
        updateTaskState(task.id, { worktree: worktree.path });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        updateTaskState(task.id, {
          status: "blocked",
          last_error: truncateText(msg),
        });
        return "blocked";
      }
    }
    const skipReview = state.tasks[task.id]?.skip_review ?? false;
    const resolveDiffBaseRef = async (): Promise<string> => {
      const res = await runGit(["merge-base", taskRepo.feature_branch, "HEAD"], worktree.path);
      const ref = res.stdout.trim();
      return res.exitCode === 0 && ref.length > 0 ? ref : "HEAD";
    };

    const contextFiles = loadContextFiles(worktree.path, taskConfig.defaults.context_files);
    const maxNormalAttempts = 1 + taskConfig.roles.builder.max_retries;
    let normalAttemptsUsed = 0;
    let steeredAttemptsRemaining = 0;
    let investigated = state.tasks[task.id]?.investigated ?? false;
    let builderCallCount = state.tasks[task.id]?.attempts ?? 0;
    let investigatorCallCount = 0;
    const reviewHistory: ReviewAttemptRecord[] = [...(state.tasks[task.id]?.review_history ?? [])];
    const lastReview = reviewHistory.at(-1);
    // Failed reviewer calls are not recorded, so the last attempt number can exceed
    // the history length; never reuse an attempt number on resume.
    let reviewerCallCount = Math.max(reviewHistory.length, lastReview?.attempt ?? 0);

    let previousError: string | undefined;
    let previousLogPath: string | undefined;
    let reviewIssues: string[] | undefined;
    let previousReviewIssues: string[] | undefined;
    let previousReviewRef: string | undefined;
    let previousReviewBaseRef: string | undefined;
    if (lastReview && !lastReview.approved && lastReview.issues.length > 0) {
      previousReviewIssues = [...lastReview.issues];
      previousReviewRef = lastReview.snapshot_failed ? undefined : lastReview.ref;
      previousReviewBaseRef = lastReview.base_ref;
    }
    let investigatorGuidance: { rootCause: string; guidance: string } | undefined;

    const writePromptDiff = (filename: string, diff: string): string => {
      mkdirSync(promptsDir, { recursive: true });
      const diffPath = resolve(join(promptsDir, filename));
      writeFileSync(diffPath, diff, "utf-8");
      return diffPath;
    };

    const writeFullDiffIfLarge = (filename: string, diff: string): string | undefined => {
      if (diff.trim().length <= DEFAULT_MAX_DIFF_CHARS) {
        return undefined;
      }
      return writePromptDiff(filename, diff);
    };

    /** Forces the next review to be a full one. */
    const clearPreviousReview = () => {
      previousReviewIssues = undefined;
      previousReviewRef = undefined;
      previousReviewBaseRef = undefined;
    };

    const handleFailure = async (
      failureMessage: string,
      issues?: string[],
      logPath?: string,
    ): Promise<"retry" | "block"> => {
      updateTaskState(task.id, { last_error: truncateText(failureMessage) });

      // 1. Normal retries remaining
      if (normalAttemptsUsed < maxNormalAttempts) {
        previousError = issues ? undefined : failureMessage;
        previousLogPath = issues ? undefined : logPath;
        reviewIssues = issues;
        return "retry";
      }

      // 2. Steered attempts still remaining (when max_steered_attempts > 1)
      if (steeredAttemptsRemaining > 0) {
        previousError = issues ? undefined : failureMessage;
        previousLogPath = issues ? undefined : logPath;
        reviewIssues = issues;
        return "retry";
      }

      // 3. Investigator escalation (once per task)
      if (!investigated) {
        investigated = true;
        investigatorCallCount++;
        updateTaskState(task.id, { status: "investigating", investigated: true });
        log(`[${task.id}] Escalating to investigator`);

        const invBaseRef = await resolveDiffBaseRef();
        const diff = await getDiff(worktree.path, invBaseRef).catch(() => "");
        const fullDiffPath = writeFullDiffIfLarge(
          `${task.id}.investigator.${investigatorCallCount}.diff`,
          diff,
        );
        const invPrompt = buildInvestigatorPrompt({
          task,
          spec,
          diff,
          failureOutput: failureMessage,
          diffBaseRef: invBaseRef,
          fullDiffPath,
          failureLogPath: logPath,
        });
        const invLogPath = join(logsDir, `${task.id}.investigator.${investigatorCallCount}.jsonl`);

        const invResult = await agentSem.runExclusive(() =>
          investigatorAdapter.run({
            cwd: worktree.path,
            model: taskConfig.roles.investigator.model,
            tools: taskConfig.roles.investigator.tools,
            mcpTools: taskConfig.roles.investigator.mcp_tools,
            systemPrompt: getSystemPrompt("investigator"),
            prompt: invPrompt,
            maxTurns: taskConfig.roles.investigator.max_turns,
            idleTimeoutSec: taskConfig.roles.investigator.idle_timeout_sec,
            thinking: taskConfig.roles.investigator.thinking,
            logPath: invLogPath,
          }),
        );

        if (invResult.timedOut || invResult.exitCode !== 0) {
          const reason = invResult.timedOut
            ? `Investigator timed out after ${taskConfig.roles.investigator.idle_timeout_sec}s`
            : `Investigator exited with code ${invResult.exitCode}`;
          updateTaskState(task.id, {
            status: "blocked",
            last_error: truncateText(`${reason}. Previous failure: ${failureMessage}`),
          });
          return "block";
        }

        let parsedInv: InvestigatorOutput;
        try {
          // One-shot 1-turn no-tool repair retry keeps the original JSONL log intact.
          parsedInv = await parseOrRepairStructuredOutput(
            invResult.rawOutput,
            InvestigatorOutputSchema,
            {
              adapter: {
                name: investigatorAdapter.name,
                run: (opts) => agentSem.runExclusive(() => investigatorAdapter.run(opts)),
              },
              cwd: worktree.path,
              model: taskConfig.roles.investigator.model,
              idleTimeoutSec: taskConfig.roles.investigator.idle_timeout_sec,
              thinking: taskConfig.roles.investigator.thinking,
              systemPrompt: getSystemPrompt("investigator"),
              repairLogPath: join(
                logsDir,
                `${task.id}.investigator.${investigatorCallCount}.repair.jsonl`,
              ),
            },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          updateTaskState(task.id, {
            status: "blocked",
            last_error: truncateText(`Investigator output invalid: ${msg}`),
          });
          return "block";
        }

        if (
          parsedInv.action === "block" ||
          taskConfig.roles.investigator.max_steered_attempts <= 0
        ) {
          updateTaskState(task.id, {
            status: "blocked",
            last_error: truncateText(parsedInv.root_cause || failureMessage),
          });
          return "block";
        }

        // Investigator steered the builder for final steered attempt(s)
        steeredAttemptsRemaining = taskConfig.roles.investigator.max_steered_attempts;
        investigatorGuidance = {
          rootCause: parsedInv.root_cause,
          guidance: parsedInv.guidance,
        };
        previousError = issues ? undefined : failureMessage;
        previousLogPath = issues ? undefined : logPath;
        reviewIssues = issues;
        return "retry";
      }

      // 4. Steered attempt(s) exhausted -> mark blocked, leave worktree intact
      updateTaskState(task.id, {
        status: "blocked",
        last_error: truncateText(failureMessage),
      });
      return "block";
    };

    const crossRepoChanges: CrossRepoUpstreamChange[] = [];
    // Budget against the rendered prompt section (preamble, headings, fences, and
    // separators included) so both the per-upstream and total caps are respected.
    let remainingCrossRepoBudget =
      MAX_CROSS_REPO_TOTAL_CHARS - CROSS_REPO_SECTION_PREAMBLE.length - 2;
    for (const depId of task.depends_on) {
      const depTask = tasksFile.tasks.find((candidate) => candidate.id === depId);
      const depRepoAlias = depTask?.repo ?? "default";
      if (depRepoAlias === taskRepoAlias) {
        continue;
      }
      const depCommitSha = state.tasks[depId]?.commit_sha;
      if (!depCommitSha) {
        continue;
      }
      const depRepo = resolvedRepos[depRepoAlias];
      if (!depRepo) {
        log(
          `[warn] [${task.id}] Cannot include upstream diff from task "${depId}": unknown repo alias "${depRepoAlias}"`,
        );
        continue;
      }
      const separatorChars = crossRepoChanges.length > 0 ? 2 : 0;
      const entryBudget = Math.min(
        MAX_CROSS_REPO_DIFF_CHARS,
        remainingCrossRepoBudget - separatorChars,
      );
      if (entryBudget <= 0) {
        log(
          `[warn] [${task.id}] Skipping cross-repo diff for upstream task "${depId}": total prompt budget exhausted`,
        );
        continue;
      }
      const changeBase: Omit<CrossRepoUpstreamChange, "diff"> = {
        taskId: depId,
        taskTitle: depTask?.title,
        repoAlias: depRepoAlias,
        commitSha: depCommitSha,
      };
      try {
        const rawDiff = await getCommitDiffSummary(depRepo.path, depCommitSha, {
          maxChars: entryBudget,
          maxStatChars: Math.min(2_000, entryBudget),
        });
        const diff = fitCrossRepoDiffToBudget(changeBase, rawDiff, entryBudget);
        if (diff === null) {
          log(
            `[warn] [${task.id}] Skipping cross-repo diff for upstream task "${depId}": prompt budget too small after formatting`,
          );
          continue;
        }
        const change: CrossRepoUpstreamChange = { ...changeBase, diff };
        crossRepoChanges.push(change);
        remainingCrossRepoBudget -= separatorChars + formatCrossRepoEntry(change).length;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(
          `[warn] [${task.id}] Failed to extract cross-repo diff for upstream task "${depId}" in repo "${depRepoAlias}": ${msg}`,
        );
      }
    }

    while (true) {
      if (normalAttemptsUsed < maxNormalAttempts) {
        normalAttemptsUsed++;
      } else if (steeredAttemptsRemaining > 0) {
        steeredAttemptsRemaining--;
      } else {
        updateTaskState(task.id, {
          status: "blocked",
          last_error: state.tasks[task.id]?.last_error ?? "Task retries exhausted",
        });
        return "blocked";
      }

      // --- Builder ---
      builderCallCount++;
      updateTaskState(task.id, { status: "running", attempts: builderCallCount });
      const builderPrompt = buildBuilderPrompt({
        task,
        spec,
        contextFiles,
        previousError,
        previousLogPath,
        reviewIssues,
        investigatorGuidance,
        crossRepoChanges,
        attempt: builderCallCount,
      });
      // Consume feedback for this attempt
      previousError = undefined;
      previousLogPath = undefined;
      reviewIssues = undefined;
      investigatorGuidance = undefined;

      const builderLogPath = join(logsDir, `${task.id}.builder.${builderCallCount}.jsonl`);
      const builderResult = await agentSem.runExclusive(() =>
        builderAdapter.run({
          cwd: worktree.path,
          model: taskConfig.roles.builder.model,
          tools: taskConfig.roles.builder.tools,
          mcpTools: taskConfig.roles.builder.mcp_tools,
          systemPrompt: getSystemPrompt("builder"),
          prompt: builderPrompt,
          maxTurns: taskConfig.roles.builder.max_turns,
          idleTimeoutSec: taskConfig.roles.builder.idle_timeout_sec,
          thinking: taskConfig.roles.builder.thinking,
          logPath: builderLogPath,
        }),
      );

      if (builderResult.timedOut || builderResult.exitCode !== 0) {
        clearPreviousReview();
        const msg = builderResult.timedOut
          ? `Builder timed out after ${taskConfig.roles.builder.idle_timeout_sec}s`
          : `Builder exited with code ${builderResult.exitCode}${
              builderResult.rawOutput.trim()
                ? `: ${truncateText(builderResult.rawOutput, 2_000)}`
                : ""
            }`;
        const decision = await handleFailure(msg, undefined, builderLogPath);
        if (decision === "block") {
          return "blocked";
        }
        continue;
      }

      // --- Verification Gates ---
      updateTaskState(task.id, { status: "verifying" });
      const gateBaseRef = await resolveDiffBaseRef();
      const changedFiles = await getChangedFiles(worktree.path, gateBaseRef);
      const gateResult = await gateSem.runExclusive(() =>
        runGates({
          cwd: worktree.path,
          changedFiles,
          gates: taskConfig.gates,
        }),
      );

      if (!gateResult.passed) {
        clearPreviousReview();
        const formatted = formatGateFailures(gateResult);
        const decision = await handleFailure(
          formatted || "Verification gates failed",
          undefined,
          builderLogPath,
        );
        if (decision === "block") {
          return "blocked";
        }
        continue;
      }

      if (skipReview) {
        log(`[${task.id}] Skipping reviewer (skip_review enabled)`);
        break;
      }

      // --- Adversarial Review ---
      const passedGates = gateResult.results.filter((r) => r.passed).map((r) => r.command);
      reviewerCallCount++;
      updateTaskState(task.id, { status: "reviewing" });
      const reviewBaseRef = await resolveDiffBaseRef();
      const fullDiff = await getDiff(worktree.path, reviewBaseRef);
      const fullDiffPath = writePromptDiff(
        `${task.id}.reviewer.${reviewerCallCount}.diff`,
        fullDiff,
      );

      let currentSnapshotRef: string;
      let snapshotError: string | undefined;
      try {
        currentSnapshotRef = await createReviewSnapshot({
          worktreePath: worktree.path,
          snapshotRef: getTaskReviewRefName(tasksFile.run_id, task.id, reviewerCallCount),
        });
      } catch (err) {
        snapshotError = err instanceof Error ? err.message : String(err);
        log(
          `[warn] [${task.id}] Failed to snapshot worktree for reviewer attempt ${reviewerCallCount}; recording HEAD instead: ${snapshotError}`,
        );
        currentSnapshotRef = await getHeadSha(worktree.path);
      }

      const reviewPromptBase = {
        task,
        diff: fullDiff,
        diffBaseRef: reviewBaseRef,
        fullDiffPath,
        passedGates,
      };
      let reviewPrompt: string;
      if (
        reviewerCallCount > 1 &&
        previousReviewIssues !== undefined &&
        previousReviewIssues.length > 0
      ) {
        // A HEAD fallback omits uncommitted work, so it cannot be the delta target.
        const deltaResult =
          snapshotError !== undefined
            ? {
                available: false,
                diff: "",
                fallbackReason: `Current worktree snapshot failed: ${truncateText(snapshotError, 500)}`,
              }
            : previousReviewRef !== undefined
              ? await getDeltaDiff({
                  worktreePath: worktree.path,
                  previousRef: previousReviewRef,
                  currentRef: currentSnapshotRef,
                  previousBaseRef: previousReviewBaseRef,
                  currentBaseRef: reviewBaseRef,
                })
              : { available: false, diff: "", fallbackReason: undefined };

        if (deltaResult.available) {
          const deltaDiffPath = writePromptDiff(
            `${task.id}.reviewer.${reviewerCallCount}.delta.diff`,
            deltaResult.diff,
          );
          // The prompt cap counts UTF-16 code units; lower it so the inline delta
          // also stays within that many UTF-8 bytes.
          const { read: maxDiffChars } = new TextEncoder().encodeInto(
            deltaResult.diff.trim(),
            new Uint8Array(DEFAULT_MAX_DIFF_CHARS),
          );
          reviewPrompt = buildReviewerPrompt({
            ...reviewPromptBase,
            attempt: reviewerCallCount,
            previousReviewIssues,
            maxDiffChars,
            deltaDiff: deltaResult.diff,
            previousReviewRef,
            deltaDiffPath,
          });
        } else {
          const fallbackReason =
            deltaResult.fallbackReason ?? "Previous reviewed ref is unavailable";
          log(
            `[warn] [${task.id}] Delta diff unavailable for reviewer attempt ${reviewerCallCount} (${fallbackReason}); falling back to full diff`,
          );
          reviewPrompt = buildReviewerPrompt({
            ...reviewPromptBase,
            attempt: reviewerCallCount,
            previousReviewIssues,
            deltaFallbackReason: fallbackReason,
          });
        }
      } else {
        reviewPrompt = buildReviewerPrompt({
          ...reviewPromptBase,
          spec,
          attempt: previousReviewIssues ? reviewerCallCount : 1,
        });
      }
      const reviewLogPath = join(logsDir, `${task.id}.reviewer.${reviewerCallCount}.jsonl`);

      const reviewResult = await agentSem.runExclusive(() =>
        reviewerAdapter.run({
          cwd: worktree.path,
          model: taskConfig.roles.reviewer.model,
          tools: taskConfig.roles.reviewer.tools,
          mcpTools: taskConfig.roles.reviewer.mcp_tools,
          systemPrompt: getSystemPrompt("reviewer"),
          prompt: reviewPrompt,
          maxTurns: taskConfig.roles.reviewer.max_turns,
          idleTimeoutSec: taskConfig.roles.reviewer.idle_timeout_sec,
          thinking: taskConfig.roles.reviewer.thinking,
          logPath: reviewLogPath,
        }),
      );

      if (reviewResult.timedOut || reviewResult.exitCode !== 0) {
        clearPreviousReview();
        const msg = reviewResult.timedOut
          ? `Reviewer timed out after ${taskConfig.roles.reviewer.idle_timeout_sec}s`
          : `Reviewer exited with code ${reviewResult.exitCode}`;
        const decision = await handleFailure(msg, [msg]);
        if (decision === "block") {
          return "blocked";
        }
        continue;
      }

      let parsedReview: ReviewerOutput;
      try {
        // One-shot 1-turn no-tool repair retry keeps the original JSONL log intact.
        parsedReview = await parseOrRepairStructuredOutput(
          reviewResult.rawOutput,
          ReviewerOutputSchema,
          {
            adapter: {
              name: reviewerAdapter.name,
              run: (opts) => agentSem.runExclusive(() => reviewerAdapter.run(opts)),
            },
            cwd: worktree.path,
            model: taskConfig.roles.reviewer.model,
            idleTimeoutSec: taskConfig.roles.reviewer.idle_timeout_sec,
            thinking: taskConfig.roles.reviewer.thinking,
            systemPrompt: getSystemPrompt("reviewer"),
            repairLogPath: join(logsDir, `${task.id}.reviewer.${reviewerCallCount}.repair.jsonl`),
          },
        );
      } catch (err) {
        clearPreviousReview();
        const msg = err instanceof Error ? err.message : String(err);
        const decision = await handleFailure(`Reviewer output invalid: ${msg}`, [
          `Reviewer output invalid: ${msg}`,
        ]);
        if (decision === "block") {
          return "blocked";
        }
        continue;
      }

      const issues = parsedReview.approved
        ? []
        : parsedReview.issues.length > 0
          ? parsedReview.issues
          : ["Reviewer rejected changes without listing specific issues"];
      reviewHistory.push({
        attempt: reviewerCallCount,
        ref: currentSnapshotRef,
        ...(snapshotError !== undefined ? { snapshot_failed: true } : {}),
        base_ref: reviewBaseRef,
        approved: parsedReview.approved,
        issues,
      });
      updateTaskState(task.id, { review_history: [...reviewHistory] });

      if (!parsedReview.approved) {
        previousReviewIssues = issues;
        previousReviewRef = snapshotError === undefined ? currentSnapshotRef : undefined;
        previousReviewBaseRef = reviewBaseRef;
        const msg = `Reviewer rejected changes:\n${issues.map((i) => `- ${i}`).join("\n")}`;
        const decision = await handleFailure(msg, issues);
        if (decision === "block") {
          return "blocked";
        }
        continue;
      }

      // Gates passed and reviewer approved!
      break;
    }

    // --- Serialized Merge ---
    try {
      const expectedTaskBranch = getTaskBranchName(tasksFile.run_id, task.id);
      const branchBeforeMerge = await getCurrentBranch(worktree.path);
      const isRunnerOwnedTaskBranch = branchBeforeMerge === expectedTaskBranch;

      if (!isRunnerOwnedTaskBranch && branchBeforeMerge !== null) {
        // Never commit onto, rebase, or delete a non-runner-owned branch.
        await detachWorktreeHead(worktree.path);
      }

      await commitWorktreeChanges({
        worktreePath: worktree.path,
        taskId: task.id,
        title: task.title,
      });

      const mergeResult = await mergeWorktree({
        repoRoot: taskRepo.path,
        worktreePath: worktree.path,
        ...(isRunnerOwnedTaskBranch
          ? { taskBranch: expectedTaskBranch }
          : { mergeRef: getTaskMergeRefName(tasksFile.run_id, task.id) }),
        featureBranch: taskRepo.feature_branch,
        mergeLock: getMergeLock(taskRepoAlias),
        removeAfterMerge: true,
      });
      await deleteTaskReviewRefs(taskRepo.path, tasksFile.run_id, task.id).catch(() => {});

      updateTaskState(task.id, {
        status: "merged",
        worktree: null,
        commit_sha: mergeResult.commitSha,
        last_error: null,
        skip_review: false,
      });
      log(`[${task.id}] Merged (${mergeResult.commitSha.slice(0, 7)})`);
      return "merged";
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      updateTaskState(task.id, {
        status: "blocked",
        last_error: truncateText(msg),
      });
      return "blocked";
    }
  };

  // --- Event-driven DAG Scheduler Loop ---
  const inFlight = new Map<string, Promise<void>>();

  const launchReadyTasks = () => {
    for (const task of tasksFile.tasks) {
      const taskState = state.tasks[task.id];
      if (taskState?.status !== "pending" || inFlight.has(task.id)) {
        continue;
      }

      const depsReady = task.depends_on.every((depId) => state.tasks[depId]?.status === "merged");
      if (!depsReady) {
        continue;
      }

      const promise = executeTask(task)
        .then((outcome) => {
          if (outcome === "blocked") {
            propagateBlocked(task.id);
          }
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          updateTaskState(task.id, {
            status: "blocked",
            last_error: truncateText(`Unexpected orchestrator error: ${msg}`),
          });
          propagateBlocked(task.id);
        })
        .finally(() => {
          inFlight.delete(task.id);
        });

      inFlight.set(task.id, promise);
    }
  };

  launchReadyTasks();
  while (inFlight.size > 0) {
    await Promise.race(inFlight.values());
    launchReadyTasks();
  }

  // --- Post-merge E2E Gates & Final Status ---
  const allMerged = tasksFile.tasks.every((task) => state.tasks[task.id]?.status === "merged");

  let e2eResult: GateRunResult | undefined;
  let e2eResultsByRepo: Record<string, GateRunResult> | undefined = isMultiRepo ? {} : undefined;
  let finalStatus: RunStatus = allMerged ? "completed" : "partial_failure";

  const recordE2eResults = (
    result: GateRunResult,
  ): Array<{ command: string; exit_code: number; output: string }> =>
    result.results.map((r) => {
      const combinedOutput = [r.stdout.trim(), r.stderr.trim()]
        .filter((part) => part.length > 0)
        .join("\n");
      const output = r.timedOut
        ? truncateText(combinedOutput ? `${combinedOutput}\n[timed out]` : "[timed out]")
        : truncateText(combinedOutput);
      return {
        command: r.command,
        exit_code: r.exitCode,
        output,
      };
    });

  if (allMerged) {
    if (!isMultiRepo) {
      const singleAlias = touchedRepoAliases[0] ?? Object.keys(resolvedRepos)[0];
      const singleRepo = singleAlias !== undefined ? resolvedRepos[singleAlias] : undefined;
      const singleConfig =
        singleAlias !== undefined ? (repoConfigs.get(singleAlias) ?? config) : config;

      if (singleRepo && singleConfig.e2e_gates.length > 0) {
        state.stage = "e2e_gates";
        state.e2e_gates = {
          status: "running",
          results: [],
        };
        persistState();

        log(`Running ${singleConfig.e2e_gates.length} e2e gate(s) on ${singleRepo.feature_branch}`);
        const singleAliasLabel = singleAlias ?? "default";
        let singleE2eResult: GateRunResult;
        try {
          singleE2eResult = await runE2eGates({
            repoRoot: singleRepo.path,
            worktreeRoot: resolve(singleRepo.path, singleConfig.engine.worktree_root),
            runId: tasksFile.run_id,
            featureBranch: singleRepo.feature_branch,
            worktreeSetup: singleConfig.worktree_setup,
            e2eGates: singleConfig.e2e_gates,
            usePrimaryCheckout: true,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`[warn] E2E gates for repo "${singleAliasLabel}" failed to run: ${msg}`);
          singleE2eResult = createE2eInfrastructureFailure(
            `run E2E gates for repo "${singleAliasLabel}"`,
            err,
          );
        }
        e2eResult = singleE2eResult;

        const recordedResults = recordE2eResults(singleE2eResult);

        if (singleE2eResult.passed) {
          state.e2e_gates = {
            status: "passed",
            results: recordedResults,
          };
        } else {
          state.e2e_gates = {
            status: "failed",
            results: recordedResults,
          };
          const failedSummary = formatGateFailures(singleE2eResult);
          state.error =
            failedSummary ||
            recordedResults
              .filter((r) => r.exit_code !== 0)
              .map(
                (r) =>
                  `E2E gate failed (exit ${r.exit_code}): ${r.command}${r.output ? `\n${r.output}` : ""}`,
              )
              .join("\n\n") ||
            "E2E gates failed";
          finalStatus = "partial_failure";
        }
      } else {
        state.e2e_gates = {
          status: "skipped",
          results: [],
        };
      }
    } else {
      const repoStates: Record<string, { status: E2eGateStatus; results: E2eGateResult[] }> = {};
      const aggregatedResults: E2eGateResult[] = [];
      const failureDetails: string[] = [];

      const reposWithGates = touchedRepoAliases.filter(
        (alias) => (repoConfigs.get(alias) ?? config).e2e_gates.length > 0,
      );
      if (reposWithGates.length > 0) {
        state.stage = "e2e_gates";
        state.e2e_gates = {
          status: "running",
          results: [],
          repos: {},
        };
        persistState();
      }

      for (const alias of touchedRepoAliases) {
        const repo = resolvedRepos[alias];
        if (!repo) {
          continue;
        }
        const repoConfig = repoConfigs.get(alias) ?? config;
        const gates = repoConfig.e2e_gates;
        if (gates.length === 0) {
          repoStates[alias] = { status: "skipped", results: [] };
          continue;
        }

        log(`Running ${gates.length} e2e gate(s) for repo "${alias}" on ${repo.feature_branch}`);
        let repoE2eResult: GateRunResult;
        try {
          repoE2eResult = await runE2eGates({
            repoRoot: repo.path,
            worktreeRoot: resolve(repo.path, repoConfig.engine.worktree_root),
            runId: tasksFile.run_id,
            featureBranch: repo.feature_branch,
            worktreeSetup: repoConfig.worktree_setup,
            e2eGates: gates,
            worktreeSuffix: `e2e-${sanitizeRepoAliasForWorktree(alias)}`,
            usePrimaryCheckout: false,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log(`[warn] E2E gates for repo "${alias}" failed to run: ${msg}`);
          repoE2eResult = createE2eInfrastructureFailure(`run E2E gates for repo "${alias}"`, err);
        }
        if (!e2eResultsByRepo) {
          e2eResultsByRepo = {};
        }
        e2eResultsByRepo[alias] = repoE2eResult;

        const recorded = recordE2eResults(repoE2eResult);
        repoStates[alias] = {
          status: repoE2eResult.passed ? "passed" : "failed",
          results: recorded,
        };
        for (const item of recorded) {
          aggregatedResults.push({ repo: alias, ...item });
        }

        if (!repoE2eResult.passed) {
          const failedSummary =
            formatGateFailures(repoE2eResult) ||
            recorded
              .filter((r) => r.exit_code !== 0)
              .map(
                (r) =>
                  `E2E gate failed (exit ${r.exit_code}): ${r.command}${r.output ? `\n${r.output}` : ""}`,
              )
              .join("\n\n") ||
            "E2E gates failed";
          failureDetails.push(`Repo "${alias}" E2E gates failed:\n${failedSummary}`);
        }
      }

      const anyExecuted = Object.values(repoStates).some(
        (repoState) => repoState.status !== "skipped",
      );
      if (!anyExecuted) {
        state.e2e_gates = {
          status: "skipped",
          results: [],
          repos: repoStates,
        };
      } else if (failureDetails.length > 0) {
        state.e2e_gates = {
          status: "failed",
          results: aggregatedResults,
          repos: repoStates,
        };
        state.error = failureDetails.join("\n\n");
        finalStatus = "partial_failure";
      } else {
        state.e2e_gates = {
          status: "passed",
          results: aggregatedResults,
          repos: repoStates,
        };
      }
    }
  } else {
    state.e2e_gates = {
      status: "skipped",
      results: [],
    };
  }

  state.status = finalStatus;
  state.stage = "done";
  state.pid = null;
  persistState();

  return {
    state,
    e2eResult,
    ...(isMultiRepo ? { e2eResultsByRepo: e2eResultsByRepo ?? {} } : {}),
  };
}

async function runE2eGates(options: {
  repoRoot: string;
  worktreeRoot: string;
  runId: string;
  featureBranch: string;
  worktreeSetup: string[];
  e2eGates: string[];
  /** Worktree suffix to disambiguate per-repo E2E checkouts (default: "e2e"). */
  worktreeSuffix?: string;
  /**
   * Legacy single-repo shortcut: when true and the primary checkout is on the
   * feature branch, run gates directly there. Multi-repo runs disable this so
   * repo-scoped worktree setup always executes in an isolated worktree.
   */
  usePrimaryCheckout?: boolean;
}): Promise<GateRunResult> {
  const {
    repoRoot,
    worktreeRoot,
    runId,
    featureBranch,
    worktreeSetup,
    e2eGates,
    worktreeSuffix = "e2e",
    usePrimaryCheckout = true,
  } = options;
  if (usePrimaryCheckout) {
    const currentBranch = await getCurrentBranch(repoRoot);
    if (currentBranch === featureBranch) {
      return runCommands(e2eGates, { cwd: repoRoot });
    }
  }

  const e2eWorktreePath = getWorktreePath(resolve(repoRoot, worktreeRoot), runId, worktreeSuffix);
  if (
    existsSync(e2eWorktreePath) &&
    !(await isRegisteredLinkedWorktree(repoRoot, e2eWorktreePath))
  ) {
    // Only remove an existing linked worktree registered to this repository; never
    // delete an unrelated directory or another repository's checkout on a path collision.
    throw new Error(
      `Refusing to remove existing path "${e2eWorktreePath}": it is not a registered linked worktree for repository ${repoRoot}`,
    );
  }
  // Always prune stale worktree registrations (even when the directory is already
  // gone) before creating the E2E checkout.
  await removeWorktree({ repoRoot, worktreePath: e2eWorktreePath });
  mkdirSync(dirname(e2eWorktreePath), { recursive: true });

  const addRes = await runGit(
    ["worktree", "add", "--detach", e2eWorktreePath, featureBranch],
    repoRoot,
  );
  if (addRes.exitCode !== 0) {
    return {
      passed: false,
      matchedGroups: [],
      results: [
        {
          command: `git worktree add --detach ${e2eWorktreePath} ${featureBranch}`,
          exitCode: addRes.exitCode,
          stdout: addRes.stdout,
          stderr: addRes.stderr,
          passed: false,
          durationMs: 0,
          timedOut: false,
        },
      ],
    };
  }

  try {
    for (const cmd of worktreeSetup) {
      const setupRes = await runShellCommand(cmd, e2eWorktreePath);
      if (setupRes.exitCode !== 0) {
        return {
          passed: false,
          matchedGroups: [],
          results: [
            {
              command: cmd,
              exitCode: setupRes.exitCode,
              stdout: setupRes.stdout,
              stderr: setupRes.stderr,
              passed: false,
              durationMs: 0,
              timedOut: false,
            },
          ],
        };
      }
    }

    return await runCommands(e2eGates, { cwd: e2eWorktreePath });
  } finally {
    await removeWorktree({ repoRoot, worktreePath: e2eWorktreePath });
  }
}
