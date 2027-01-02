import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  type E2eGateStatus,
  type InvestigatorOutput,
  InvestigatorOutputSchema,
  type PatoConfig,
  type RepoE2eGatesState,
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
import {
  collectE2ePlanContext,
  computeE2eGateFingerprint,
  reclaimStaleE2eWorktree,
  recordE2eGateResults,
  runDetachedE2eBaseline,
} from "./e2e-baseline.ts";
import { runRepoE2eHeal } from "./e2e-heal.ts";
import { formatGateFailures, type GateRunResult, runGates } from "./gates.ts";
import {
  branchExists,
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
  isRegisteredLinkedWorktree,
  MergeLock,
  mergeWorktree,
  runGit,
  type WorktreeInfo,
} from "./git.ts";
import { getE2eRepoKey } from "./logs-discovery.ts";
import {
  type ExecuteAutoPrResult,
  executeAutoPr,
  type PrCommandRunner,
  type PrTarget,
} from "./pr.ts";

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
  /** Re-run only the final E2E gates of a run whose tasks are all merged. */
  e2eRetry?: { skipReview: boolean };
  /** `git`/`gh` runner used by auto-PR (defaults to the real commands). */
  prRunner?: PrCommandRunner;
}

export interface OrchestratorResult {
  state: StateFile;
  e2eResult?: GateRunResult;
  /** Per-repo E2E gate results keyed by repo alias for multi-repo runs. */
  e2eResultsByRepo?: Record<string, GateRunResult>;
  /** Present when auto-PR ran to completion for at least one enabled repo. */
  prResult?: ExecuteAutoPrResult;
}

const MAX_CROSS_REPO_DIFF_CHARS = 8_000;
const MAX_CROSS_REPO_TOTAL_CHARS = 24_000;
const CROSS_REPO_SECTION_PREAMBLE =
  "## Cross-Repo Upstream Changes\n\nUpstream tasks in other repositories changed code that this task depends on. Use the following diffs as the source of truth for cross-repo contracts and APIs.";
const TRUNCATED_SUFFIX = "\n...[truncated]";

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
  if (cliOverrides.autoApprove !== undefined) {
    engine.auto_approve = cliOverrides.autoApprove;
  }
  if (cliOverrides.autoPr !== undefined) {
    engine.auto_pr = cliOverrides.autoPr;
  }
  if (cliOverrides.e2eAutoHeal !== undefined) {
    engine.e2e_auto_heal = cliOverrides.e2eAutoHeal;
  }
  return { ...config, engine };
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

/**
 * Executes the Pato DAG orchestrator loop until every task is either `merged` or `blocked`,
 * runs `e2e_gates` if all tasks merged, opens PRs for completed runs with auto-PR enabled,
 * updates final `state.json`, clears `pid`, and returns.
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
    const preResolved = options.repoConfigs?.[alias];
    const repoConfig = preResolved
      ? applyCliOverridesToConfig(preResolved, options.cliOverrides)
      : resolveRepoConfig(config, repo.path, {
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
  const priorE2e = state.e2e_gates;
  state.status = "running";
  state.stage = options.e2eRetry ? "e2e_gates" : "executing";
  state.error = null;
  // An E2E retry keeps the earlier evidence until each repo is re-evaluated.
  if (!options.e2eRetry) {
    state.e2e_gates = { status: "pending", results: [] };
  }
  state.pid = options.pid ?? process.pid;
  if (!state.started_at) {
    state.started_at = new Date().toISOString();
  }
  persistState();

  // Ensure each touched repo's feature branch exists before launching any worktrees
  try {
    if (options.e2eRetry && tasksFile.tasks.some((t) => state.tasks[t.id]?.status !== "merged")) {
      throw new Error("An E2E retry requires every task to be merged");
    }
    for (const alias of touchedRepoAliases) {
      const repo = resolvedRepos[alias];
      if (!repo) {
        continue;
      }
      if (!options.e2eRetry) {
        await ensureFeatureBranch(repo.path, repo.feature_branch, repo.base_branch, { log });
      } else if (!(await branchExists(repo.path, repo.feature_branch))) {
        // A retry verifies what was already merged, so the branch is never recreated.
        throw new Error(
          `Feature branch "${repo.feature_branch}" does not exist in repo "${alias}" (${repo.path})`,
        );
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    state.status = "partial_failure";
    state.stage = "done";
    state.error = truncateText(`${options.e2eRetry ? "E2E retry" : "Git setup"} failed: ${msg}`);
    state.pid = null;
    persistState();
    throw err;
  }

  // Reclaim heal worktrees left behind by an interrupted activation.
  for (const alias of touchedRepoAliases) {
    const repo = resolvedRepos[alias];
    if (!repo) {
      continue;
    }
    await reclaimStaleE2eWorktree({
      repoRoot: repo.path,
      runId: tasksFile.run_id,
      repoKey: getE2eRepoKey(alias),
      worktree: (isMultiRepo ? priorE2e.repos?.[alias] : priorE2e)?.healing?.worktree,
      log,
    }).catch((err) => log(`[warn] Failed to reclaim E2E worktree for repo "${alias}": ${err}`));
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
  const e2eResultsByRepo: Record<string, GateRunResult> = {};
  let finalStatus: RunStatus = allMerged ? "completed" : "partial_failure";

  /** The repo's entry in the E2E state that preceded an E2E retry. */
  const priorRepoE2e = (alias: string): RepoE2eGatesState | undefined => {
    if (!isMultiRepo) {
      return priorE2e;
    }
    if (priorE2e.repos) {
      return priorE2e.repos[alias];
    }
    // Legacy aggregate failure: an untagged failing result implicates every repo.
    const failed =
      priorE2e.status === "failed" &&
      priorE2e.results.some((r) => r.exit_code !== 0 && (r.repo ?? alias) === alias);
    return failed
      ? { status: "failed", results: priorE2e.results.filter((r) => r.repo === alias) }
      : undefined;
  };

  const repoStates: Record<string, RepoE2eGatesState> = {};
  if (options.e2eRetry) {
    for (const alias of touchedRepoAliases) {
      const prior = priorRepoE2e(alias);
      if (prior) {
        repoStates[alias] = prior;
      }
    }
  }

  /** Writes top-level state for single-repo runs, per-repo plus aggregate otherwise. */
  const persistE2e = (status: E2eGateStatus) => {
    state.e2e_gates = isMultiRepo
      ? {
          status,
          results: touchedRepoAliases.flatMap((alias) =>
            (repoStates[alias]?.results ?? []).map((r) => ({ repo: alias, ...r })),
          ),
          repos: { ...repoStates },
        }
      : (repoStates[touchedRepoAliases[0]!] ?? { status, results: [] });
    persistState();
  };
  const setRepoE2e = (alias: string, repoState: RepoE2eGatesState) => {
    repoStates[alias] = repoState;
    persistE2e("running");
  };

  if (allMerged) {
    const failures: string[] = [];
    for (const alias of touchedRepoAliases) {
      const repo = resolvedRepos[alias];
      if (!repo) {
        continue;
      }
      const repoConfig = repoConfigs.get(alias) ?? config;
      const { e2e_gates: e2eGates, worktree_setup: worktreeSetup } = repoConfig;
      const prior = repoStates[alias];
      const recordFailure = (detail: string) =>
        failures.push(isMultiRepo ? `Repo "${alias}" E2E gates failed:\n${detail}` : detail);

      if (e2eGates.length === 0) {
        if (prior?.status === "failed") {
          recordFailure(
            "e2e_gates are no longer configured, so the earlier E2E failure cannot be re-verified. Restore the gates and retry.",
          );
        } else {
          setRepoE2e(alias, { status: "skipped", results: [] });
        }
        continue;
      }

      if (isMultiRepo && prior?.status === "passed") {
        const head = await runGit(["rev-parse", `refs/heads/${repo.feature_branch}`], repo.path);
        if (
          prior.verified_head === head.stdout.trim() &&
          prior.gate_fingerprint === computeE2eGateFingerprint(e2eGates, worktreeSetup)
        ) {
          log(`Keeping verified E2E pass for repo "${alias}"`);
          continue;
        }
      }

      state.stage = "e2e_gates";
      setRepoE2e(alias, { status: "running", results: prior?.results ?? [] });
      log(`Running ${e2eGates.length} e2e gate(s) for repo "${alias}" on ${repo.feature_branch}`);
      const repoKey = getE2eRepoKey(alias);
      const baseline = await runDetachedE2eBaseline({
        repoRoot: repo.path,
        worktreeRoot: repoConfig.engine.worktree_root,
        runId: tasksFile.run_id,
        repoAlias: alias,
        repoKey,
        featureBranch: repo.feature_branch,
        worktreeSetup,
        e2eGates,
        logsDir,
        runWithGatePermit: (fn) => gateSem.runExclusive(fn),
      });

      let result = baseline.result;
      let repoState: RepoE2eGatesState = {
        status: "failed",
        results: baseline.recordedResults,
        last_log: baseline.logFilename,
      };
      const verifiedPass = (head: string) => ({
        status: "passed" as const,
        verified_head: head,
        gate_fingerprint: baseline.gateFingerprint,
      });

      if (baseline.kind === "passed") {
        repoState = { ...repoState, ...verifiedPass(baseline.pinnedHeadSha!) };
      } else if (baseline.kind === "gate_failed" && repoConfig.engine.e2e_auto_heal) {
        setRepoE2e(alias, { ...repoState, status: "running" });
        const heal = await runRepoE2eHeal({
          repoRoot: repo.path,
          runDir,
          runId: tasksFile.run_id,
          repoAlias: alias,
          featureBranch: repo.feature_branch,
          pinnedHeadSha: baseline.pinnedHeadSha!,
          repoConfig,
          plan: await collectE2ePlanContext({
            runDir,
            tasksFile,
            state,
            spec,
            targetRepoAlias: alias,
            repos: resolvedRepos,
            pinnedTargetSha: baseline.pinnedHeadSha!,
          }),
          baselineFailure: baseline.errorMessage!,
          baselineLogPath: baseline.logPath,
          adapters,
          agentSem,
          gateSem,
          mergeLock: getMergeLock(alias),
          skipReview: options.e2eRetry?.skipReview,
          onStateChange: ({ healing, lastLog }) =>
            setRepoE2e(alias, {
              ...repoState,
              status: "running",
              healing,
              last_log: lastLog ?? repoState.last_log,
            }),
          log,
        });
        repoState = {
          ...repoState,
          healing: heal.healing,
          last_log: heal.lastLog ?? repoState.last_log,
        };
        // Results only change once the fix is published (or the baseline proved flaky).
        if (heal.healed) {
          result = heal.passingResults!;
          repoState = {
            ...repoState,
            ...verifiedPass(heal.verifiedHead!),
            results: recordE2eGateResults(result),
          };
        }
      }
      setRepoE2e(alias, repoState);

      if (repoState.status === "failed") {
        const healError = repoState.healing?.last_error;
        recordFailure(
          `${formatGateFailures(result)}${healError ? `\n\nE2E auto-heal failed: ${healError}` : ""}`,
        );
      }
      if (isMultiRepo) {
        e2eResultsByRepo[alias] = result;
      } else {
        e2eResult = result;
      }
    }

    const anyPassed = Object.values(repoStates).some((repoState) => repoState.status === "passed");
    persistE2e(failures.length > 0 ? "failed" : anyPassed ? "passed" : "skipped");
    if (failures.length > 0) {
      state.error = failures.join("\n\n");
      finalStatus = "partial_failure";
    }
  } else {
    state.e2e_gates = {
      status: "skipped",
      results: [],
    };
  }

  state.status = finalStatus;
  state.stage = "done";

  // --- Auto-PR ---
  let prResult: ExecuteAutoPrResult | undefined;
  const alreadyMerged =
    state.merged_at !== null ||
    state.merge_commit !== null ||
    Object.keys(state.merge_commits ?? {}).length > 0;
  if (finalStatus === "completed" && !alreadyMerged) {
    const targets: PrTarget[] = [];
    for (const alias of touchedRepoAliases) {
      const repo = resolvedRepos[alias];
      const autoPr =
        options.cliOverrides?.autoPr ??
        state.auto_pr ??
        (repoConfigs.get(alias) ?? config).engine.auto_pr;
      if (repo && autoPr) {
        targets.push({ alias, repo });
      }
    }

    if (targets.length > 0) {
      // `pid` stays set while pushing, so the run still reads as owned by this process.
      persistState();
      // A PR failure never downgrades the run: `pato pr` and `pato merge` must stay usable.
      try {
        prResult = await executeAutoPr({
          runId: tasksFile.run_id,
          state,
          statePath,
          targets,
          specContent: spec,
          tasksFile,
          runner: options.prRunner,
        });
        for (const { alias, reason } of prResult.skipped) {
          log(`[auto-pr] Skipping repo "${alias}": ${reason}`);
        }

        const { result } = prResult;
        if (result !== null) {
          // Mirror what `executeAutoPr` wrote, so the final persist does not drop it.
          if (result.outcomes.some((outcome) => outcome.url !== null)) {
            state.pr_url = result.prUrl;
            state.pr_urls = result.prUrls;
            state.pr_created_at = result.prCreatedAt;
            state.pr = result.pr;
            state.prs = result.prs;
          }
          const failures: string[] = [];
          for (const { alias, status, url, error, crossLinkError } of result.outcomes) {
            if (status === "failed") {
              failures.push(`Repo "${alias}": ${error}`);
            } else {
              log(`[auto-pr] PR ${status} for repo "${alias}": ${url}`);
            }
            if (crossLinkError !== null) {
              failures.push(`Repo "${alias}": ${crossLinkError}`);
            }
          }
          for (const failure of failures) {
            log(`[auto-pr] ${failure}`);
          }
          if (result.hadFailures) {
            state.error = truncateText(`Auto-PR failed:\n${failures.join("\n")}`);
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`[auto-pr] ${msg}`);
        state.error = truncateText(`Auto-PR failed: ${msg}`);
      }
    }
  }

  state.pid = null;
  persistState();

  return {
    state,
    e2eResult,
    ...(isMultiRepo ? { e2eResultsByRepo } : {}),
    ...(prResult ? { prResult } : {}),
  };
}
