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
import {
  buildBuilderPrompt,
  buildInvestigatorPrompt,
  buildReviewerPrompt,
  getSystemPrompt,
  loadContextFiles,
} from "../prompts.ts";
import {
  InvestigatorOutputSchema,
  ReviewerOutputSchema,
  StateFileSchema,
  TasksFileSchema,
  type LoomConfig,
  type RunStage,
  type RunStatus,
  type StateFile,
  type StateFileInput,
  type Task,
  type TaskState,
  type TasksFile,
} from "../schemas.ts";
import {
  AdapterRegistry,
  createDefaultAdapterRegistry,
  parseStructuredOutput,
} from "./adapters/index.ts";
import { getDownstreamTaskIds, validateDag } from "./dag.ts";
import {
  formatGateFailures,
  runCommands,
  runGates,
  type GateRunResult,
} from "./gates.ts";
import {
  MergeLock,
  commitWorktreeChanges,
  createWorktree,
  detachWorktreeHead,
  ensureFeatureBranch,
  getChangedFiles,
  getCurrentBranch,
  getDiff,
  getTaskBranchName,
  getTaskMergeRefName,
  getWorktreePath,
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
    status === "awaiting_approval"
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
  /** Resolved Loom configuration. */
  config: LoomConfig;
  /** Adapter registry used to resolve per-role harnesses (defaults to PiAdapter). */
  adapters?: AdapterRegistry;
  /** Optional PID to record in `state.json` while running (defaults to `process.pid`). */
  pid?: number;
  /** Optional logger for orchestrator lifecycle events. */
  log?: (message: string) => void;
}

export interface OrchestratorResult {
  state: StateFile;
  e2eResult?: GateRunResult;
}

/**
 * Executes the Loom DAG orchestrator loop until every task is either `merged` or `blocked`,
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

  const repoRoot = options.repoRoot ?? state.repo_root ?? tasksFile.repo_root;
  if (repoRoot === undefined) {
    throw new Error(
      "Missing repo_root: provide options.repoRoot or record repo_root in state.json/tasks.json",
    );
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

  state.repo_root = state.repo_root ?? tasksFile.repo_root ?? resolve(repoRoot);
  state.status = "running";
  state.stage = "executing";
  state.error = null;
  state.e2e_gates = { status: "pending", results: [] };
  state.pid = options.pid ?? process.pid;
  if (!state.started_at) {
    state.started_at = new Date().toISOString();
  }
  persistState();

  // Ensure feature branch exists before launching any worktrees
  try {
    await ensureFeatureBranch(repoRoot, tasksFile.feature_branch, tasksFile.base_branch);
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

  const agentSem = new Semaphore(config.engine.max_concurrent_agents);
  const gateSem = new Semaphore(config.engine.max_concurrent_gates);
  const mergeLock = new MergeLock();

  // Git interprets relative worktree paths against repoRoot, while filesystem and agent
  // operations use them relative to the process cwd. Normalize once so they always agree.
  const worktreeRoot = resolve(repoRoot, config.engine.worktree_root);

  const builderAdapter = adapters.get(config.roles.builder.harness);
  const investigatorAdapter = adapters.get(config.roles.investigator.harness);
  const reviewerAdapter = adapters.get(config.roles.reviewer.harness);

  const executeTask = async (task: Task): Promise<"merged" | "blocked"> => {
    log(`[${task.id}] Starting task: ${task.title}`);
    updateTaskState(task.id, { status: "running", last_error: null });

    const canonicalizePath = (inputPath: string): string => {
      try {
        return realpathSync(inputPath);
      } catch {
        return resolve(inputPath);
      }
    };

    const isRegisteredLinkedWorktree = async (resolvedPath: string): Promise<boolean> => {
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
      const linkedGitDir = canonicalizePath(
        resolve(resolvedPath, gitdirMatch[1].trim()),
      );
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
      if (
        canonicalizePath(resolve(linkedGitDir, backlinkContent)) !==
        canonicalizePath(dotGitPath)
      ) {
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
    };

    type ResolvedWorktree = Omit<WorktreeInfo, "branch"> & { branch: string | null };

    const resolveExistingWorktree = async (): Promise<ResolvedWorktree | null> => {
      const existingWorktree = state.tasks[task.id]?.worktree ?? null;
      if (!existingWorktree) {
        return null;
      }
      const resolvedPath = resolve(repoRoot, existingWorktree);
      if (!existsSync(resolvedPath) || !existsSync(join(resolvedPath, ".git"))) {
        return null;
      }
      const insideRes = await runGit(["rev-parse", "--is-inside-work-tree"], resolvedPath);
      if (insideRes.exitCode !== 0 || insideRes.stdout.trim() !== "true") {
        return null;
      }
      if (!(await isRegisteredLinkedWorktree(resolvedPath))) {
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
      const targetWorktreePath = getWorktreePath(
        worktreeRoot,
        tasksFile.run_id,
        task.id,
      );
      if (
        existsSync(targetWorktreePath) &&
        !(await isRegisteredLinkedWorktree(targetWorktreePath))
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
          repoRoot,
          worktreeRoot,
          runId: tasksFile.run_id,
          taskId: task.id,
          featureBranch: tasksFile.feature_branch,
          worktreeSetup: config.worktree_setup,
          force: true,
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
      const res = await runGit(["merge-base", tasksFile.feature_branch, "HEAD"], worktree.path);
      const ref = res.stdout.trim();
      return res.exitCode === 0 && ref.length > 0 ? ref : "HEAD";
    };

    const contextFiles = loadContextFiles(worktree.path, config.defaults.context_files);
    const maxNormalAttempts = 1 + config.roles.builder.max_retries;
    let normalAttemptsUsed = 0;
    let steeredAttemptsRemaining = 0;
    let investigated = state.tasks[task.id]?.investigated ?? false;
    let builderCallCount = state.tasks[task.id]?.attempts ?? 0;
    let investigatorCallCount = 0;
    let reviewerCallCount = 0;

    let previousError: string | undefined;
    let reviewIssues: string[] | undefined;
    let previousReviewIssues: string[] | undefined;
    let investigatorGuidance: { rootCause: string; guidance: string } | undefined;

    const handleFailure = async (
      failureMessage: string,
      issues?: string[],
    ): Promise<"retry" | "block"> => {
      updateTaskState(task.id, { last_error: truncateText(failureMessage) });

      // 1. Normal retries remaining
      if (normalAttemptsUsed < maxNormalAttempts) {
        previousError = issues ? undefined : failureMessage;
        reviewIssues = issues;
        return "retry";
      }

      // 2. Steered attempts still remaining (when max_steered_attempts > 1)
      if (steeredAttemptsRemaining > 0) {
        previousError = issues ? undefined : failureMessage;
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
        const invPrompt = buildInvestigatorPrompt({
          task,
          spec,
          diff,
          failureOutput: failureMessage,
        });
        const invLogPath = join(
          logsDir,
          `${task.id}.investigator.${investigatorCallCount}.jsonl`,
        );

        const invResult = await agentSem.runExclusive(() =>
          investigatorAdapter.run({
            cwd: worktree.path,
            model: config.roles.investigator.model,
            tools: config.roles.investigator.tools,
            mcpTools: config.roles.investigator.mcp_tools,
            systemPrompt: getSystemPrompt("investigator"),
            prompt: invPrompt,
            maxTurns: config.roles.investigator.max_turns,
            idleTimeoutSec: config.roles.investigator.idle_timeout_sec,
            logPath: invLogPath,
          }),
        );

        if (invResult.timedOut || invResult.exitCode !== 0) {
          const reason = invResult.timedOut
            ? `Investigator timed out after ${config.roles.investigator.idle_timeout_sec}s`
            : `Investigator exited with code ${invResult.exitCode}`;
          updateTaskState(task.id, {
            status: "blocked",
            last_error: truncateText(`${reason}. Previous failure: ${failureMessage}`),
          });
          return "block";
        }

        let parsedInv;
        try {
          parsedInv = parseStructuredOutput(invResult.rawOutput, InvestigatorOutputSchema);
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
          config.roles.investigator.max_steered_attempts <= 0
        ) {
          updateTaskState(task.id, {
            status: "blocked",
            last_error: truncateText(parsedInv.root_cause || failureMessage),
          });
          return "block";
        }

        // Investigator steered the builder for final steered attempt(s)
        steeredAttemptsRemaining = config.roles.investigator.max_steered_attempts;
        investigatorGuidance = {
          rootCause: parsedInv.root_cause,
          guidance: parsedInv.guidance,
        };
        previousError = issues ? undefined : failureMessage;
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
        reviewIssues,
        investigatorGuidance,
        attempt: builderCallCount,
      });
      // Consume feedback for this attempt
      previousError = undefined;
      reviewIssues = undefined;
      investigatorGuidance = undefined;

      const builderLogPath = join(logsDir, `${task.id}.builder.${builderCallCount}.jsonl`);
      const builderResult = await agentSem.runExclusive(() =>
        builderAdapter.run({
          cwd: worktree.path,
          model: config.roles.builder.model,
          tools: config.roles.builder.tools,
          mcpTools: config.roles.builder.mcp_tools,
          systemPrompt: getSystemPrompt("builder"),
          prompt: builderPrompt,
          maxTurns: config.roles.builder.max_turns,
          idleTimeoutSec: config.roles.builder.idle_timeout_sec,
          logPath: builderLogPath,
        }),
      );

      if (builderResult.timedOut || builderResult.exitCode !== 0) {
        previousReviewIssues = undefined;
        const msg = builderResult.timedOut
          ? `Builder timed out after ${config.roles.builder.idle_timeout_sec}s`
          : `Builder exited with code ${builderResult.exitCode}${
              builderResult.rawOutput.trim()
                ? `: ${truncateText(builderResult.rawOutput, 2_000)}`
                : ""
            }`;
        const decision = await handleFailure(msg);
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
          gates: config.gates,
        }),
      );

      if (!gateResult.passed) {
        previousReviewIssues = undefined;
        const formatted = formatGateFailures(gateResult);
        const decision = await handleFailure(formatted || "Verification gates failed");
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
      reviewerCallCount++;
      updateTaskState(task.id, { status: "reviewing" });
      const reviewBaseRef = await resolveDiffBaseRef();
      const diff = await getDiff(worktree.path, reviewBaseRef);
      const reviewPrompt = buildReviewerPrompt({
        task,
        diff,
        attempt: builderCallCount,
        previousReviewIssues,
      });
      const reviewLogPath = join(logsDir, `${task.id}.reviewer.${reviewerCallCount}.jsonl`);

      const reviewResult = await agentSem.runExclusive(() =>
        reviewerAdapter.run({
          cwd: worktree.path,
          model: config.roles.reviewer.model,
          tools: config.roles.reviewer.tools,
          mcpTools: config.roles.reviewer.mcp_tools,
          systemPrompt: getSystemPrompt("reviewer"),
          prompt: reviewPrompt,
          maxTurns: config.roles.reviewer.max_turns,
          idleTimeoutSec: config.roles.reviewer.idle_timeout_sec,
          logPath: reviewLogPath,
        }),
      );

      if (reviewResult.timedOut || reviewResult.exitCode !== 0) {
        previousReviewIssues = undefined;
        const msg = reviewResult.timedOut
          ? `Reviewer timed out after ${config.roles.reviewer.idle_timeout_sec}s`
          : `Reviewer exited with code ${reviewResult.exitCode}`;
        const decision = await handleFailure(msg, [msg]);
        if (decision === "block") {
          return "blocked";
        }
        continue;
      }

      let parsedReview;
      try {
        parsedReview = parseStructuredOutput(reviewResult.rawOutput, ReviewerOutputSchema);
      } catch (err) {
        previousReviewIssues = undefined;
        const msg = err instanceof Error ? err.message : String(err);
        const decision = await handleFailure(`Reviewer output invalid: ${msg}`, [
          `Reviewer output invalid: ${msg}`,
        ]);
        if (decision === "block") {
          return "blocked";
        }
        continue;
      }

      if (!parsedReview.approved) {
        const issues =
          parsedReview.issues.length > 0
            ? parsedReview.issues
            : ["Reviewer rejected changes without listing specific issues"];
        previousReviewIssues = issues;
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
        repoRoot,
        worktreePath: worktree.path,
        ...(isRunnerOwnedTaskBranch
          ? { taskBranch: expectedTaskBranch }
          : { mergeRef: getTaskMergeRefName(tasksFile.run_id, task.id) }),
        featureBranch: tasksFile.feature_branch,
        mergeLock,
        removeAfterMerge: true,
      });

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
      if (!taskState || taskState.status !== "pending" || inFlight.has(task.id)) {
        continue;
      }

      const depsReady = task.depends_on.every(
        (depId) => state.tasks[depId]?.status === "merged",
      );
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
  const allMerged = tasksFile.tasks.every(
    (task) => state.tasks[task.id]?.status === "merged",
  );

  let e2eResult: GateRunResult | undefined;
  let finalStatus: RunStatus = allMerged ? "completed" : "partial_failure";

  if (allMerged && config.e2e_gates.length > 0) {
    state.stage = "e2e_gates";
    state.e2e_gates = {
      status: "running",
      results: [],
    };
    persistState();

    log(`Running ${config.e2e_gates.length} e2e gate(s) on ${tasksFile.feature_branch}`);
    e2eResult = await runE2eGates({
      repoRoot,
      worktreeRoot,
      runId: tasksFile.run_id,
      featureBranch: tasksFile.feature_branch,
      worktreeSetup: config.worktree_setup,
      e2eGates: config.e2e_gates,
    });

    const recordedResults = e2eResult.results.map((r) => {
      const combinedOutput = [r.stdout.trim(), r.stderr.trim()]
        .filter((part) => part.length > 0)
        .join("\n");
      const output = r.timedOut
        ? truncateText(
            combinedOutput ? `${combinedOutput}\n[timed out]` : "[timed out]",
          )
        : truncateText(combinedOutput);
      return {
        command: r.command,
        exit_code: r.exitCode,
        output,
      };
    });

    if (e2eResult.passed) {
      state.e2e_gates = {
        status: "passed",
        results: recordedResults,
      };
    } else {
      state.e2e_gates = {
        status: "failed",
        results: recordedResults,
      };
      const failedSummary = formatGateFailures(e2eResult);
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

  state.status = finalStatus;
  state.stage = "done";
  state.pid = null;
  persistState();

  return { state, e2eResult };
}

async function runE2eGates(options: {
  repoRoot: string;
  worktreeRoot: string;
  runId: string;
  featureBranch: string;
  worktreeSetup: string[];
  e2eGates: string[];
}): Promise<GateRunResult> {
  const { repoRoot, worktreeRoot, runId, featureBranch, worktreeSetup, e2eGates } = options;
  const currentBranch = await getCurrentBranch(repoRoot);

  if (currentBranch === featureBranch) {
    return runCommands(e2eGates, { cwd: repoRoot });
  }

  const e2eWorktreePath = getWorktreePath(resolve(repoRoot, worktreeRoot), runId, "e2e");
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
