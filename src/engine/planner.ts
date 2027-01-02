import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CliConfigOverrides, loadConfig } from "../config.ts";
import { buildPlannerPrompt, getSystemPrompt, loadContextFiles } from "../prompts.ts";
import {
  PlannerOutputSchema,
  type ReposMap,
  type StateFile,
  type TasksFile,
  TasksFileSchema,
} from "../schemas.ts";
import { type AdapterRegistry, parseOrRepairStructuredOutput } from "./adapters/index.ts";
import { prepareDag, renderPlanMarkdown } from "./dag.ts";
import { createInitialState, readStateFile, writeStateAtomic } from "./runner.ts";

export function getPlanLogPath(runDir: string): string {
  return join(runDir, "logs", "plan.log");
}

export function getPlannerJsonlPath(runDir: string): string {
  return join(runDir, "logs", "planner.jsonl");
}

export function getPlannerRepairJsonlPath(runDir: string): string {
  return join(runDir, "logs", "planner-repair.jsonl");
}

export interface CreateInitialPlanningStateOptions {
  runId?: string;
  run_id?: string;
  repos?: ReposMap;
  isSingleRepo?: boolean;
  repoRoot?: string;
  repo_root?: string;
  pid?: number | null;
  planLogPath?: string;
  planLog?: string;
  plan_log?: string;
  discussionId?: string;
  discussion_id?: string;
  autoPr?: boolean;
  auto_pr?: boolean;
  runDir?: string;
  startedAt?: string;
  started_at?: string;
}

/**
 * Builds the initial `state.json` record persisted while the planner is running.
 * Single-repo runs record `repo_root`; multi-repo runs never do.
 */
export function createInitialPlanningState(options: CreateInitialPlanningStateOptions): StateFile {
  const runId = options.runId ?? options.run_id;
  if (typeof runId !== "string" || runId.length === 0) {
    throw new Error("createInitialPlanningState requires a runId");
  }

  const repos: ReposMap = options.repos ?? {};
  const repoEntries = Object.values(repos);
  const isSingleRepo = options.isSingleRepo ?? repoEntries.length === 1;
  const primaryRepo = repos.default ?? repoEntries[0];
  const repoRoot = isSingleRepo
    ? (options.repo_root ?? options.repoRoot ?? primaryRepo?.path)
    : undefined;

  const planLog =
    options.plan_log ??
    options.planLogPath ??
    options.planLog ??
    (options.runDir !== undefined ? getPlanLogPath(options.runDir) : null) ??
    null;

  const discussionId = options.discussion_id ?? options.discussionId;
  const autoPr = options.auto_pr ?? options.autoPr;

  const now = new Date().toISOString();
  const startedAt = options.started_at ?? options.startedAt ?? now;

  return {
    run_id: runId,
    ...(repoRoot !== undefined ? { repo_root: repoRoot } : {}),
    repos,
    status: "planning",
    stage: "planning",
    error: null,
    planning_error: null,
    plan_log: planLog,
    ...(discussionId !== undefined ? { discussion_id: discussionId } : {}),
    ...(autoPr !== undefined ? { auto_pr: autoPr } : {}),
    e2e_gates: {
      status: "pending",
      results: [],
    },
    pid: options.pid ?? null,
    started_at: startedAt,
    updated_at: now,
    merged_at: null,
    merge_commit: null,
    tasks: {},
  };
}

export interface RunPlannerOptions {
  runDir: string;
  runId: string;
  spec: string;
  repos: ReposMap;
  isSingleRepo: boolean;
  globalConfigPath?: string;
  gatesConfigPath?: string;
  cliOverrides?: CliConfigOverrides;
  adapters: AdapterRegistry;
  pid?: number;
  planLogPath?: string;
  redirectedLog?: boolean;
  log?: (message: string) => void;
  warn?: (message: string) => void;
  /** Optional cancellation signal propagated to the planner adapter. */
  signal?: AbortSignal;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) {
    return;
  }
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    throw reason;
  }
  const err = new Error(
    typeof reason === "string" && reason.trim().length > 0
      ? `Planner aborted: ${reason}`
      : "Planner aborted",
  );
  err.name = "AbortError";
  throw err;
}

function readExistingStartedAt(statePath: string): string | undefined {
  if (!existsSync(statePath)) {
    return undefined;
  }
  try {
    const state = readStateFile(statePath);
    return typeof state.started_at === "string" && state.started_at.length > 0
      ? state.started_at
      : undefined;
  } catch {
    return undefined;
  }
}

function readStateIfPossible(statePath: string): StateFile | undefined {
  if (!existsSync(statePath)) {
    return undefined;
  }
  try {
    return readStateFile(statePath);
  } catch {
    return undefined;
  }
}

/**
 * Runs the planner agent for a reserved run directory, writing `tasks.json` and
 * `plan.md` and transitioning `state.json` from `planning` to `awaiting_approval`.
 * On failure the state transitions to `planning_failed` before re-throwing.
 */
export async function runPlanner(options: RunPlannerOptions): Promise<TasksFile> {
  const { runDir, runId, spec, repos, isSingleRepo, adapters } = options;
  const planLogPath = options.planLogPath ?? getPlanLogPath(runDir);
  const statePath = join(runDir, "state.json");
  let planningState: StateFile | undefined;

  try {
    throwIfAborted(options.signal);
    const existingBeforeStart = readStateIfPossible(statePath);
    if (existingBeforeStart !== undefined && existingBeforeStart.status !== "planning") {
      const err = new Error(
        `Cannot run planner for run "${runId}": status is "${existingBeforeStart.status}" (must be "planning")`,
      );
      err.name = "AbortError";
      throw err;
    }

    const repoEntries = Object.entries(repos);
    const primaryRepo = repos.default ?? repoEntries[0]?.[1];
    if (primaryRepo === undefined) {
      throw new Error(`Cannot run planner for "${runId}": no repositories configured`);
    }

    const desiredPid = options.pid ?? process.pid;
    if (existingBeforeStart !== undefined) {
      // Preserve the existing planning record (and its started_at/pid handoff)
      // instead of rewriting state.json while another process may be aborting it.
      planningState = existingBeforeStart;
      if (existingBeforeStart.pid !== desiredPid) {
        throwIfAborted(options.signal);
        const latestBeforePidWrite = readStateIfPossible(statePath);
        if (latestBeforePidWrite !== undefined && latestBeforePidWrite.status !== "planning") {
          const err = new Error(
            `Cannot run planner for run "${runId}": status is "${latestBeforePidWrite.status}" (must be "planning")`,
          );
          err.name = "AbortError";
          throw err;
        }
        planningState = {
          ...existingBeforeStart,
          pid: desiredPid,
          updated_at: new Date().toISOString(),
        };
        writeStateAtomic(statePath, planningState);
      }
    } else {
      planningState = createInitialPlanningState({
        runId,
        repos,
        isSingleRepo,
        pid: desiredPid,
        planLogPath,
      });
      writeStateAtomic(statePath, planningState);
    }

    const config = loadConfig({
      repoRoot: primaryRepo.path,
      globalConfigPath: options.globalConfigPath,
      gatesConfigPath: options.gatesConfigPath,
      cliOverrides: options.cliOverrides,
      warn: options.warn,
    });
    const plannerAdapter = adapters.get(config.roles.planner.harness);

    const contextFiles = isSingleRepo
      ? loadContextFiles(primaryRepo.path, config.defaults.context_files)
      : repoEntries.flatMap(([alias, repo]) =>
          loadContextFiles(repo.path, config.defaults.context_files).map((file) => ({
            path: `${alias}/${file.path}`,
            content: file.content,
          })),
        );

    const featureBranch = primaryRepo.feature_branch;
    const plannerPrompt = buildPlannerPrompt({
      runId,
      baseBranch: primaryRepo.base_branch,
      featureBranch,
      spec,
      contextFiles,
      repos,
    });

    mkdirSync(dirname(planLogPath), { recursive: true });
    mkdirSync(dirname(getPlannerJsonlPath(runDir)), { recursive: true });

    const plannerResult = await plannerAdapter.run({
      cwd: primaryRepo.path,
      model: config.roles.planner.model,
      tools: config.roles.planner.tools,
      mcpTools: config.roles.planner.mcp_tools,
      systemPrompt: getSystemPrompt("planner"),
      prompt: plannerPrompt,
      maxTurns: config.roles.planner.max_turns,
      idleTimeoutSec: config.roles.planner.idle_timeout_sec,
      thinking: config.roles.planner.thinking,
      logPath: getPlannerJsonlPath(runDir),
      signal: options.signal,
    });
    throwIfAborted(options.signal);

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
        cwd: primaryRepo.path,
        model: config.roles.planner.model,
        idleTimeoutSec: config.roles.planner.idle_timeout_sec,
        thinking: config.roles.planner.thinking,
        systemPrompt: getSystemPrompt("planner"),
        signal: options.signal,
        repairLogPath: getPlannerRepairJsonlPath(runDir),
      }),
    );
    const prepared = prepareDag(rawTasksFile.tasks);
    const tasksFile: TasksFile = TasksFileSchema.parse({
      run_id: runId,
      base_branch: primaryRepo.base_branch,
      feature_branch: featureBranch,
      repos,
      ...(isSingleRepo ? { repo_root: primaryRepo.path } : {}),
      tasks: prepared.tasks,
    });

    throwIfAborted(options.signal);
    const stateBeforeFinalize = readStateIfPossible(statePath);
    if (stateBeforeFinalize !== undefined && stateBeforeFinalize.status !== "planning") {
      const err = new Error(
        `Cannot finalize planner output for run "${runId}": status is "${stateBeforeFinalize.status}"`,
      );
      err.name = "AbortError";
      throw err;
    }

    const planMd = renderPlanMarkdown(tasksFile, prepared);
    writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");
    writeFileSync(join(runDir, "plan.md"), planMd, "utf-8");

    const awaitingApproval = createInitialState(tasksFile, "awaiting_approval", null);
    const nextState: StateFile = {
      ...awaitingApproval,
      ...(planningState.started_at !== undefined ? { started_at: planningState.started_at } : {}),
      planning_error: null,
      plan_log: planLogPath,
      ...(planningState.discussion_id !== undefined
        ? { discussion_id: planningState.discussion_id }
        : {}),
      ...(planningState.auto_pr !== undefined ? { auto_pr: planningState.auto_pr } : {}),
      pid: null,
    };
    const currentState = readStateIfPossible(statePath);
    if (currentState === undefined || currentState.status === "planning") {
      writeStateAtomic(statePath, nextState);
    }

    return tasksFile;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    if (!options.redirectedLog || !existsSync(planLogPath)) {
      try {
        mkdirSync(dirname(planLogPath), { recursive: true });
        appendFileSync(planLogPath, `${message}\n`, "utf-8");
      } catch {
        // Best-effort: the state transition below still records the failure.
      }
    }

    try {
      const existingState = readStateIfPossible(statePath);
      // Never overwrite a state transition (such as `aborted`) written by another
      // process while this planner was shutting down.
      if (existingState === undefined || existingState.status === "planning") {
        const baseState: StateFile =
          existingState ??
          planningState ??
          createInitialPlanningState({
            runId,
            repos,
            isSingleRepo,
            pid: null,
            planLogPath,
            startedAt: readExistingStartedAt(statePath),
          });
        const failedState: StateFile = {
          ...baseState,
          run_id: runId,
          status: "planning_failed",
          stage: "done",
          planning_error: message,
          plan_log: planLogPath,
          pid: null,
        };
        writeStateAtomic(statePath, failedState);
      }
    } catch {
      // Preserve the original planning error.
    }

    throw err;
  }
}
