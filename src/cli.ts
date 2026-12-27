#!/usr/bin/env bun
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, type CliConfigOverrides } from "./config.ts";
import {
  AdapterRegistry,
  createDefaultAdapterRegistry,
  parseStructuredOutput,
} from "./engine/adapters/index.ts";
import { prepareDag, renderPlanMarkdown, validateDag } from "./engine/dag.ts";
import {
  ensureFeatureBranch,
  getCurrentBranch,
  getTaskBranchName,
  removeWorktree,
} from "./engine/git.ts";
import {
  createInitialState,
  createInitialTaskState,
  readStateFile,
  runOrchestrator,
  writeStateAtomic,
} from "./engine/runner.ts";
import {
  buildPlannerPrompt,
  buildReplanPrompt,
  getSystemPrompt,
  loadContextFiles,
} from "./prompts.ts";
import {
  PlannerOutputSchema,
  TasksFileSchema,
  type RunStatus,
  type StateFile,
  type TaskStatus,
  type TasksFile,
} from "./schemas.ts";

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
  cliOverrides: CliConfigOverrides;
  globalConfigPath?: string;
  gatesConfigPath?: string;
}

export interface CliDependencies {
  cwd?: string;
  globalConfigPath?: string;
  gatesConfigPath?: string;
  adapters?: AdapterRegistry;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  spawnDaemon?: (opts: SpawnDaemonOptions) => number;
}

export interface ParsedGlobalArgs {
  positionals: string[];
  flags: Map<string, string | boolean>;
  cliOverrides: CliConfigOverrides;
}

const VALUE_FLAGS = new Set([
  "--spec",
  "--base",
  "--max-agents",
  "--max-gates",
]);

const BOOLEAN_FLAGS = new Set([
  "--foreground",
  "--json",
  "--help",
  "-h",
]);

export function parseCliArgs(argv: string[]): ParsedGlobalArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (BOOLEAN_FLAGS.has(token)) {
      flags.set(token, true);
      continue;
    }

    if (VALUE_FLAGS.has(token)) {
      const next = argv[i + 1];
      if (next === undefined) {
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
      if (VALUE_FLAGS.has(key)) {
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

  return { positionals, flags, cliOverrides };
}

export function slugify(input: string, maxLength = 36): string {
  const firstLine = input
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

export function getRunsRoot(repoRoot: string): string {
  return join(repoRoot, ".loom", "runs");
}

export function getRunDir(repoRoot: string, runId: string): string {
  return join(getRunsRoot(repoRoot), runId);
}

export function findMostRecentRunId(repoRoot: string): string | null {
  const runsRoot = getRunsRoot(repoRoot);
  if (!existsSync(runsRoot)) {
    return null;
  }

  const entries = readdirSync(runsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(runsRoot, entry.name, "state.json")))
    .map((entry) => ({
      name: entry.name,
      mtimeMs: statSync(join(runsRoot, entry.name, "state.json")).mtimeMs,
    }));

  if (entries.length === 0) {
    return null;
  }

  // Prefer lexicographical descending order (YYYYMMDD-HHMMSS-<slug>), tie-break by mtime
  entries.sort((a, b) => {
    const cmp = b.name.localeCompare(a.name);
    if (cmp !== 0) {
      return cmp;
    }
    return b.mtimeMs - a.mtimeMs;
  });

  return entries[0]!.name;
}

export interface RunSummary {
  run_id: string;
  status: RunStatus;
  started_at: string;
}

export function listRuns(repoRoot: string): RunSummary[] {
  const runsRoot = getRunsRoot(repoRoot);
  if (!existsSync(runsRoot)) {
    return [];
  }

  const runs: RunSummary[] = [];
  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const statePath = join(runsRoot, entry.name, "state.json");
    if (!existsSync(statePath)) {
      continue;
    }
    try {
      const state = readStateFile(statePath);
      runs.push({
        run_id: state.run_id,
        status: state.status,
        started_at: state.started_at,
      });
    } catch {
      // Skip corrupt or malformed state.json files
    }
  }

  runs.sort((a, b) => {
    const aTime = Date.parse(a.started_at);
    const bTime = Date.parse(b.started_at);
    const aValid = Number.isFinite(aTime);
    const bValid = Number.isFinite(bTime);
    if (aValid && bValid && aTime !== bTime) {
      return bTime - aTime;
    }
    if (aValid && !bValid) {
      return -1;
    }
    if (!aValid && bValid) {
      return 1;
    }
    const byStarted = b.started_at.localeCompare(a.started_at);
    if (byStarted !== 0) {
      return byStarted;
    }
    return b.run_id.localeCompare(a.run_id);
  });

  return runs;
}

export function formatRunsTable(runs: RunSummary[]): string {
  if (runs.length === 0) {
    return "No loom runs found.\n";
  }

  const headers = {
    run_id: "RUN ID",
    status: "STATUS",
    started_at: "STARTED",
  };

  const wRunId = Math.max(headers.run_id.length, ...runs.map((r) => r.run_id.length));
  const wStatus = Math.max(headers.status.length, ...runs.map((r) => r.status.length));
  const wStarted = Math.max(
    headers.started_at.length,
    ...runs.map((r) => r.started_at.length),
  );

  const formatRow = (r: typeof headers) =>
    `${r.run_id.padEnd(wRunId)}  ${r.status.padEnd(wStatus)}  ${r.started_at.padEnd(wStarted)}`.trimEnd();

  const lines: string[] = [];
  lines.push(formatRow(headers));
  lines.push(
    formatRow({
      run_id: "-".repeat(wRunId),
      status: "-".repeat(wStatus),
      started_at: "-".repeat(wStarted),
    }),
  );
  for (const run of runs) {
    lines.push(formatRow(run));
  }
  return `${lines.join("\n")}\n`;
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

export function formatStatusTable(state: StateFile, pidAlive: boolean, tasksFile?: TasksFile): string {
  const titleById = new Map<string, string>();
  if (tasksFile) {
    for (const task of tasksFile.tasks) {
      titleById.set(task.id, task.title);
    }
  }

  const daemonLabel =
    state.pid === null
      ? "none"
      : pidAlive
        ? `alive (pid ${state.pid})`
        : `exited (stale pid ${state.pid})`;

  const lines: string[] = [
    `Run:       ${state.run_id}`,
    `Status:    ${state.status}`,
    `Stage:     ${state.stage}`,
    `E2E Gates: ${state.e2e_gates.status}`,
    `Daemon:    ${daemonLabel}`,
    `Started:   ${state.started_at}`,
    `Updated:   ${state.updated_at}`,
    "",
  ];

  const entries = Object.entries(state.tasks);
  if (entries.length === 0) {
    lines.push("(no tasks)");
  } else {
    const rows = entries.map(([id, taskState]) => ({
      id,
      status: taskState.status,
      attempts: String(taskState.attempts),
      commit: taskState.commit_sha ? taskState.commit_sha.slice(0, 7) : "-",
      info: taskState.last_error
        ? taskState.last_error.replace(/\s+/g, " ").slice(0, 80)
        : (titleById.get(id) ?? ""),
    }));

    const headers = {
      id: "TASK",
      status: "STATUS",
      attempts: "ATTEMPTS",
      commit: "COMMIT",
      info: "TITLE / ERROR",
    };

    const wId = Math.max(headers.id.length, ...rows.map((r) => r.id.length));
    const wStatus = Math.max(headers.status.length, ...rows.map((r) => r.status.length));
    const wAttempts = Math.max(headers.attempts.length, ...rows.map((r) => r.attempts.length));
    const wCommit = Math.max(headers.commit.length, ...rows.map((r) => r.commit.length));

    const formatRow = (r: typeof headers) =>
      `${r.id.padEnd(wId)}  ${r.status.padEnd(wStatus)}  ${r.attempts.padEnd(wAttempts)}  ${r.commit.padEnd(wCommit)}  ${r.info}`.trimEnd();

    lines.push(formatRow(headers));
    lines.push(
      formatRow({
        id: "-".repeat(wId),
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

  return `${lines.join("\n")}\n`;
}

export function getUsageText(): string {
  return [
    "Usage: loom <command> [options]",
    "",
    "Commands:",
    '  plan "<prompt>" [--spec <file>] [--base <branch>]   Generate a task DAG and plan.md',
    '  replan <run-id> "<feedback>"                        Update an awaiting_approval plan',
    "  approve <run-id> [--foreground]                     Approve plan and start daemon",
    "  list [--json]                                       List all runs (newest first)",
    "  status [<run-id>] [--json]                          Show run & task statuses",
    "  resume <run-id> [--foreground]                      Reset stale tasks and restart daemon",
    "  abort <run-id>                                      Stop daemon and clean up worktrees",
    "",
    "Global Options:",
    "  --max-agents <n>   Override engine.max_concurrent_agents",
    "  --max-gates <n>    Override engine.max_concurrent_gates",
    "  -h, --help         Show this help message",
    "",
  ].join("\n");
}

function defaultSpawnDaemon(opts: SpawnDaemonOptions): number {
  const logsDir = join(opts.runDir, "logs");
  mkdirSync(logsDir, { recursive: true });
  const daemonLogPath = join(logsDir, "daemon.log");
  const cliEntryPath = fileURLToPath(import.meta.url);

  const daemonArgs: string[] = [cliEntryPath, "_daemon", opts.runId];
  if (opts.cliOverrides.maxAgents !== undefined) {
    daemonArgs.push("--max-agents", String(opts.cliOverrides.maxAgents));
  }
  if (opts.cliOverrides.maxGates !== undefined) {
    daemonArgs.push("--max-gates", String(opts.cliOverrides.maxGates));
  }

  const logFd = openSync(daemonLogPath, "a");
  try {
    const child = spawn(process.execPath, daemonArgs, {
      cwd: opts.repoRoot,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        ...(opts.globalConfigPath ? { LOOM_GLOBAL_CONFIG: opts.globalConfigPath } : {}),
        ...(opts.gatesConfigPath ? { LOOM_GATES_CONFIG: opts.gatesConfigPath } : {}),
      },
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

function ensureRunExists(repoRoot: string, runId: string): {
  runDir: string;
  tasksPath: string;
  planPath: string;
  specPath: string;
  statePath: string;
} {
  const runDir = getRunDir(repoRoot, runId);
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

function syncStateTasksWithTasksFile(state: StateFile, tasksFile: TasksFile): StateFile {
  const nextTasks: StateFile["tasks"] = {};
  for (const task of tasksFile.tasks) {
    nextTasks[task.id] = state.tasks[task.id] ?? createInitialTaskState();
  }
  return {
    ...state,
    tasks: nextTasks,
  };
}

async function handlePlan(
  args: string[],
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath">,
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
    throw new Error('Usage: loom plan "<prompt>" [--spec <file>] [--base <branch>]');
  }
  const spec = specParts.join("\n\n");

  const baseFlag = flags.get("--base");
  const baseBranch =
    typeof baseFlag === "string" && baseFlag.trim().length > 0
      ? baseFlag.trim()
      : ((await getCurrentBranch(deps.cwd)) ?? "main");

  const runId = generateRunId(promptArg || specFileContent);
  const featureBranch = `feat/${runId}`;
  const runDir = getRunDir(deps.cwd, runId);
  const logsDir = join(runDir, "logs");

  mkdirSync(logsDir, { recursive: true });
  writeFileSync(join(runDir, "spec.md"), `${spec}\n`, "utf-8");

  const config = loadConfig({
    repoRoot: deps.cwd,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: deps.gatesConfigPath,
    cliOverrides,
    warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
  });

  const plannerAdapter = deps.adapters.get(config.roles.planner.harness);
  const contextFiles = loadContextFiles(deps.cwd, config.defaults.context_files);
  const plannerPrompt = buildPlannerPrompt({
    runId,
    baseBranch,
    featureBranch,
    spec,
    contextFiles,
  });

  const plannerResult = await plannerAdapter.run({
    cwd: deps.cwd,
    model: config.roles.planner.model,
    tools: config.roles.planner.tools,
    mcpTools: config.roles.planner.mcp_tools,
    systemPrompt: getSystemPrompt("planner"),
    prompt: plannerPrompt,
    maxTurns: config.roles.planner.max_turns,
    idleTimeoutSec: config.roles.planner.idle_timeout_sec,
    logPath: join(logsDir, "planner.jsonl"),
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
  const tasksFile: TasksFile = {
    run_id: runId,
    base_branch: baseBranch,
    feature_branch: featureBranch,
    tasks: prepared.tasks,
  };

  const planMd = renderPlanMarkdown(tasksFile, prepared);
  writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");
  writeFileSync(join(runDir, "plan.md"), planMd, "utf-8");

  const initialState = createInitialState(tasksFile, "awaiting_approval", null);
  writeStateAtomic(join(runDir, "state.json"), initialState);

  deps.stdout(planMd);
  deps.stdout(`\nRun ID: ${runId}\n`);
  deps.stdout(`Status: awaiting_approval (run \`loom approve ${runId}\` to start)\n`);
  return 0;
}

async function handleReplan(
  args: string[],
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath">,
): Promise<number> {
  const runId = args[0];
  const feedback = args.slice(1).join(" ").trim();
  if (!runId || !feedback) {
    throw new Error('Usage: loom replan <run-id> "<feedback>"');
  }

  const paths = ensureRunExists(deps.cwd, runId);
  const state = readStateFile(paths.statePath);
  if (state.status !== "awaiting_approval") {
    throw new Error(
      `Cannot replan run "${runId}": status is "${state.status}" (must be "awaiting_approval")`,
    );
  }

  const existingTasks = TasksFileSchema.parse(
    JSON.parse(readFileSync(paths.tasksPath, "utf-8")),
  );
  const spec = existsSync(paths.specPath) ? readFileSync(paths.specPath, "utf-8") : "";

  const config = loadConfig({
    repoRoot: deps.cwd,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: deps.gatesConfigPath,
    cliOverrides,
    warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
  });

  const plannerAdapter = deps.adapters.get(config.roles.planner.harness);
  const contextFiles = loadContextFiles(deps.cwd, config.defaults.context_files);
  const replanPrompt = buildReplanPrompt({
    spec,
    existingTasks,
    feedback,
    contextFiles,
  });

  const logsDir = join(paths.runDir, "logs");
  mkdirSync(logsDir, { recursive: true });

  const plannerResult = await plannerAdapter.run({
    cwd: deps.cwd,
    model: config.roles.planner.model,
    tools: config.roles.planner.tools,
    mcpTools: config.roles.planner.mcp_tools,
    systemPrompt: getSystemPrompt("planner"),
    prompt: replanPrompt,
    maxTurns: config.roles.planner.max_turns,
    idleTimeoutSec: config.roles.planner.idle_timeout_sec,
    logPath: join(logsDir, "planner.jsonl"),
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
  const updatedTasksFile: TasksFile = {
    run_id: existingTasks.run_id,
    base_branch: existingTasks.base_branch,
    feature_branch: existingTasks.feature_branch,
    tasks: prepared.tasks,
  };

  const planMd = renderPlanMarkdown(updatedTasksFile, prepared);
  writeFileSync(paths.tasksPath, `${JSON.stringify(updatedTasksFile, null, 2)}\n`, "utf-8");
  writeFileSync(paths.planPath, planMd, "utf-8");

  const updatedState = createInitialState(updatedTasksFile, "awaiting_approval", null);
  writeStateAtomic(paths.statePath, updatedState);

  deps.stdout(planMd);
  deps.stdout(`\nUpdated Run ID: ${runId}\n`);
  return 0;
}

async function handleApprove(
  args: string[],
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: Required<
    Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr" | "spawnDaemon">
  > &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath">,
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    throw new Error("Usage: loom approve <run-id> [--foreground]");
  }

  const paths = ensureRunExists(deps.cwd, runId);
  let state = readStateFile(paths.statePath);

  if (state.status === "running" && isPidAlive(state.pid)) {
    throw new Error(`Run "${runId}" is already running (pid ${state.pid})`);
  }
  if (state.status !== "awaiting_approval") {
    throw new Error(
      `Cannot approve run "${runId}": status is "${state.status}" (expected "awaiting_approval"; use \`loom resume ${runId}\` to continue an interrupted run)`,
    );
  }

  // Re-validate tasks.json from disk in case the user edited it manually
  const diskTasksFile = TasksFileSchema.parse(
    JSON.parse(readFileSync(paths.tasksPath, "utf-8")),
  );
  const prepared = prepareDag(diskTasksFile.tasks);
  const validatedTasksFile: TasksFile = {
    ...diskTasksFile,
    tasks: prepared.tasks,
  };

  // Persist normalized tasks.json and updated plan.md if overlaps were auto-serialized
  writeFileSync(
    paths.tasksPath,
    `${JSON.stringify(validatedTasksFile, null, 2)}\n`,
    "utf-8",
  );
  writeFileSync(
    paths.planPath,
    renderPlanMarkdown(validatedTasksFile, prepared),
    "utf-8",
  );

  state = syncStateTasksWithTasksFile(state, validatedTasksFile);

  // Ensure feature branch exists from base_branch
  await ensureFeatureBranch(
    deps.cwd,
    validatedTasksFile.feature_branch,
    validatedTasksFile.base_branch,
  );

  const foreground = flags.get("--foreground") === true;
  if (foreground) {
    writeStateAtomic(paths.statePath, {
      ...state,
      status: "running",
      stage: "executing",
      error: null,
      pid: process.pid,
    });

    const config = loadConfig({
      repoRoot: deps.cwd,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
      cliOverrides,
      warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
    });

    const result = await runOrchestrator({
      repoRoot: deps.cwd,
      runDir: paths.runDir,
      config,
      adapters: deps.adapters,
      pid: process.pid,
      log: (msg) => deps.stdout(`[${new Date().toISOString()}] ${msg}\n`),
    });

    deps.stdout(`Run "${runId}" finished with status: ${result.state.status}\n`);
    return 0;
  }

  const pid = deps.spawnDaemon({
    repoRoot: deps.cwd,
    runDir: paths.runDir,
    runId,
    cliOverrides,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: deps.gatesConfigPath,
  });

  writeStateAtomic(paths.statePath, {
    ...state,
    status: "running",
    stage: "executing",
    error: null,
    pid,
  });

  deps.stdout(
    `Approved run "${runId}". Daemon started (pid ${pid}).\n` +
      `Logs: ${join(paths.runDir, "logs", "daemon.log")}\n`,
  );
  return 0;
}

function handleList(
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "cwd" | "stdout">>,
): number {
  const runs = listRuns(deps.cwd);
  if (flags.get("--json") === true) {
    deps.stdout(`${JSON.stringify(runs, null, 2)}\n`);
    return 0;
  }
  deps.stdout(formatRunsTable(runs));
  return 0;
}

function handleStatus(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "cwd" | "stdout">>,
): number {
  const runId = args[0] ?? findMostRecentRunId(deps.cwd);
  if (!runId) {
    throw new Error(`No loom runs found in ${getRunsRoot(deps.cwd)}`);
  }

  const paths = ensureRunExists(deps.cwd, runId);
  const state = readStateFile(paths.statePath);
  const pidAlive = isPidAlive(state.pid);

  if (flags.get("--json") === true) {
    deps.stdout(
      `${JSON.stringify({ ...state, pid_alive: pidAlive }, null, 2)}\n`,
    );
    return 0;
  }

  let tasksFile: TasksFile | undefined;
  if (existsSync(paths.tasksPath)) {
    try {
      tasksFile = TasksFileSchema.parse(
        JSON.parse(readFileSync(paths.tasksPath, "utf-8")),
      );
    } catch {
      // Ignore malformed tasks.json during status display
    }
  }

  deps.stdout(formatStatusTable(state, pidAlive, tasksFile));
  return 0;
}

async function handleResume(
  args: string[],
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: Required<
    Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr" | "spawnDaemon">
  > &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath">,
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    throw new Error("Usage: loom resume <run-id> [--foreground]");
  }

  const paths = ensureRunExists(deps.cwd, runId);
  let state = readStateFile(paths.statePath);

  if (state.status === "running" && isPidAlive(state.pid)) {
    throw new Error(`Run "${runId}" is already running (pid ${state.pid})`);
  }

  const tasksFile = TasksFileSchema.parse(
    JSON.parse(readFileSync(paths.tasksPath, "utf-8")),
  );
  validateDag(tasksFile.tasks);
  state = syncStateTasksWithTasksFile(state, tasksFile);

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

  await ensureFeatureBranch(
    deps.cwd,
    tasksFile.feature_branch,
    tasksFile.base_branch,
  );

  const foreground = flags.get("--foreground") === true;
  if (foreground) {
    writeStateAtomic(paths.statePath, {
      ...state,
      status: "running",
      stage: "executing",
      error: null,
      e2e_gates: { status: "pending", results: [] },
      pid: process.pid,
    });

    const config = loadConfig({
      repoRoot: deps.cwd,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
      cliOverrides,
      warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
    });

    const result = await runOrchestrator({
      repoRoot: deps.cwd,
      runDir: paths.runDir,
      config,
      adapters: deps.adapters,
      pid: process.pid,
      log: (msg) => deps.stdout(`[${new Date().toISOString()}] ${msg}\n`),
    });

    deps.stdout(`Resumed run "${runId}" finished with status: ${result.state.status}\n`);
    return 0;
  }

  const pid = deps.spawnDaemon({
    repoRoot: deps.cwd,
    runDir: paths.runDir,
    runId,
    cliOverrides,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: deps.gatesConfigPath,
  });

  writeStateAtomic(paths.statePath, {
    ...state,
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

async function handleAbort(
  args: string[],
  deps: Required<Pick<CliDependencies, "cwd" | "stdout" | "stderr">>,
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    throw new Error("Usage: loom abort <run-id>");
  }

  const paths = ensureRunExists(deps.cwd, runId);
  const state = readStateFile(paths.statePath);

  if (state.pid !== null && isPidAlive(state.pid)) {
    try {
      process.kill(state.pid, "SIGTERM");
      deps.stdout(`Sent SIGTERM to daemon pid ${state.pid}\n`);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ESRCH") {
        deps.stderr(
          `[warn] Failed to kill pid ${state.pid}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
    }
  }

  let cleanedWorktrees = 0;
  for (const [taskId, taskState] of Object.entries(state.tasks)) {
    if (taskState.worktree) {
      try {
        await removeWorktree({
          repoRoot: deps.cwd,
          worktreePath: taskState.worktree,
          branch: getTaskBranchName(runId, taskId),
        });
        cleanedWorktrees++;
      } catch (err) {
        deps.stderr(
          `[warn] Failed to remove worktree ${taskState.worktree}: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }
      state.tasks[taskId] = {
        ...taskState,
        worktree: null,
      };
    }
  }

  state.status = "aborted";
  state.stage = "done";
  state.pid = null;
  writeStateAtomic(paths.statePath, state);

  deps.stdout(
    `Aborted run "${runId}" (cleaned up ${cleanedWorktrees} active worktree(s)).\n`,
  );
  return 0;
}

async function handleDaemon(
  args: string[],
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath">,
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    throw new Error("Usage: loom _daemon <run-id>");
  }

  const paths = ensureRunExists(deps.cwd, runId);
  const log = (msg: string) => {
    deps.stdout(`[${new Date().toISOString()}] ${msg}\n`);
  };

  try {
    const config = loadConfig({
      repoRoot: deps.cwd,
      globalConfigPath: deps.globalConfigPath ?? process.env.LOOM_GLOBAL_CONFIG,
      gatesConfigPath: deps.gatesConfigPath ?? process.env.LOOM_GATES_CONFIG,
      cliOverrides,
      warn: (msg) => deps.stderr(`[${new Date().toISOString()}] [warn] ${msg}\n`),
    });

    log(`Daemon started for run "${runId}" (pid ${process.pid})`);
    const result = await runOrchestrator({
      repoRoot: deps.cwd,
      runDir: paths.runDir,
      config,
      adapters: deps.adapters,
      pid: process.pid,
      log,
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

export async function runCli(
  argv: string[],
  overrides: CliDependencies = {},
): Promise<number> {
  const deps = {
    cwd: overrides.cwd ?? process.cwd(),
    globalConfigPath: overrides.globalConfigPath,
    gatesConfigPath: overrides.gatesConfigPath,
    adapters: overrides.adapters ?? createDefaultAdapterRegistry(),
    stdout: overrides.stdout ?? ((text: string) => process.stdout.write(text)),
    stderr: overrides.stderr ?? ((text: string) => process.stderr.write(text)),
    spawnDaemon: overrides.spawnDaemon ?? defaultSpawnDaemon,
  };

  let parsed: ParsedGlobalArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    deps.stderr(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }

  const [command, ...restArgs] = parsed.positionals;

  if (!command || parsed.flags.get("--help") === true || parsed.flags.get("-h") === true) {
    deps.stdout(getUsageText());
    return 0;
  }

  try {
    switch (command) {
      case "plan":
        return await handlePlan(restArgs, parsed.flags, parsed.cliOverrides, deps);
      case "replan":
        return await handleReplan(restArgs, parsed.cliOverrides, deps);
      case "approve":
        return await handleApprove(restArgs, parsed.flags, parsed.cliOverrides, deps);
      case "list":
        return handleList(parsed.flags, deps);
      case "status":
        return handleStatus(restArgs, parsed.flags, deps);
      case "resume":
        return await handleResume(restArgs, parsed.flags, parsed.cliOverrides, deps);
      case "abort":
        return await handleAbort(restArgs, deps);
      case "_daemon":
        return await handleDaemon(restArgs, parsed.cliOverrides, deps);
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
      process.stderr.write(
        `Error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}
