import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  loadConfig,
  type CliConfigOverrides,
} from "../config.ts";
import {
  buildPlannerPrompt,
  getSystemPrompt,
  loadContextFiles,
} from "../prompts.ts";
import {
  PlannerOutputSchema,
  TasksFileSchema,
  type ReposMap,
  type StateFile,
  type TasksFile,
} from "../schemas.ts";
import {
  AdapterRegistry,
  parseStructuredOutput,
} from "./adapters/index.ts";
import { prepareDag, renderPlanMarkdown } from "./dag.ts";
import {
  createInitialState,
  readStateFile,
  writeStateAtomic,
} from "./runner.ts";

export function getPlanLogPath(runDir: string): string {
  return join(runDir, "logs", "plan.log");
}

export function getPlannerJsonlPath(runDir: string): string {
  return join(runDir, "logs", "planner.jsonl");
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
  runDir?: string;
  startedAt?: string;
  started_at?: string;
}

/**
 * Builds the initial `state.json` record persisted while the planner is running.
 * Single-repo runs record `repo_root`; multi-repo runs never do.
 */
export function createInitialPlanningState(
  options: CreateInitialPlanningStateOptions,
): StateFile {
  const runId = options.runId ?? options.run_id;
  if (typeof runId !== "string" || runId.length === 0) {
    throw new Error("createInitialPlanningState requires a runId");
  }

  const repos: ReposMap = options.repos ?? {};
  const repoEntries = Object.values(repos);
  const isSingleRepo =
    options.isSingleRepo ?? (repoEntries.length === 1);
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
    const reopenedStartedAt = readExistingStartedAt(statePath);
    const repoEntries = Object.entries(repos);
    const primaryRepo = repos.default ?? repoEntries[0]?.[1];
    if (primaryRepo === undefined) {
      throw new Error(`Cannot run planner for "${runId}": no repositories configured`);
    }

    planningState = createInitialPlanningState({
      runId,
      repos,
      isSingleRepo,
      pid: options.pid ?? process.pid,
      planLogPath,
      startedAt: reopenedStartedAt,
    });
    writeStateAtomic(statePath, planningState);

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
          loadContextFiles(repo.path, config.defaults.context_files).map(
            (file) => ({ path: `${alias}/${file.path}`, content: file.content }),
          ),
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
      logPath: getPlannerJsonlPath(runDir),
    });

    if (plannerResult.timedOut) {
      throw new Error(
        `Planner timed out after ${config.roles.planner.idle_timeout_sec}s`,
      );
    }
    if (plannerResult.exitCode !== 0) {
      throw new Error(
        `Planner failed with exit code ${plannerResult.exitCode}: ${plannerResult.rawOutput.trim()}`,
      );
    }

    const rawTasksFile = PlannerOutputSchema.parse(
      parseStructuredOutput(plannerResult.rawOutput, PlannerOutputSchema),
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

    const planMd = renderPlanMarkdown(tasksFile, prepared);
    writeFileSync(
      join(runDir, "tasks.json"),
      `${JSON.stringify(tasksFile, null, 2)}\n`,
      "utf-8",
    );
    writeFileSync(join(runDir, "plan.md"), planMd, "utf-8");

    const awaitingApproval = createInitialState(
      tasksFile,
      "awaiting_approval",
      null,
    );
    const nextState: StateFile = {
      ...awaitingApproval,
      ...(planningState.started_at !== undefined
        ? { started_at: planningState.started_at }
        : {}),
      planning_error: null,
      plan_log: planLogPath,
      pid: null,
    };
    writeStateAtomic(statePath, nextState);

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
      const baseState: StateFile =
        readStateIfPossible(statePath) ??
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
    } catch {
      // Preserve the original planning error.
    }

    throw err;
  }
}
