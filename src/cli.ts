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
import { fileURLToPath } from "node:url";
import {
  expandTilde,
  loadConfig,
  resolveRunsDir,
  resolveWorkspace,
  type CliConfigOverrides,
} from "./config.ts";
import {
  AdapterRegistry,
  createDefaultAdapterRegistry,
  parseStructuredOutput,
} from "./engine/adapters/index.ts";
import {
  getDownstreamTaskIds,
  prepareDag,
  renderPlanMarkdown,
  validateDag,
} from "./engine/dag.ts";
import {
  branchExists,
  ensureFeatureBranch,
  getCurrentBranch,
  getRepoRoot,
  getTaskBranchName,
  isWorkingTreeClean,
  mergeFeatureBranch,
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
  TasksFileBaseSchema,
  TasksFileSchema,
  type ReposMap,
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
  adapters?: AdapterRegistry;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  spawnDaemon?: (opts: SpawnDaemonOptions) => number;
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
  "--message",
  "--workspace",
]);

export const REPEATABLE_VALUE_FLAGS = new Set(["--repo"]);

const BOOLEAN_FLAGS = new Set([
  "--foreground",
  "--skip-review",
  "--here",
  "--json",
  "--squash",
  "--keep-branch",
  "--help",
  "-h",
]);

function isRecognizedOptionToken(token: string): boolean {
  if (
    BOOLEAN_FLAGS.has(token) ||
    VALUE_FLAGS.has(token) ||
    REPEATABLE_VALUE_FLAGS.has(token)
  ) {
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

  return { positionals, flags, multiFlags, cliOverrides };
}

export interface ParsedRepoFlag {
  alias: string;
  path: string;
}

export function parseRepoFlag(raw: string, cwd: string): ParsedRepoFlag {
  const eqIndex = raw.indexOf("=");
  if (eqIndex < 0) {
    throw new Error(
      `Invalid --repo value "${raw}": expected <alias>=<path>`,
    );
  }
  const alias = raw.slice(0, eqIndex);
  const rawPath = raw.slice(eqIndex + 1);
  if (alias.trim().length === 0) {
    throw new Error(
      `Invalid --repo value "${raw}": alias must not be empty`,
    );
  }
  if (/\s/.test(alias)) {
    throw new Error(
      `Invalid --repo value "${raw}": alias "${alias}" must not contain whitespace`,
    );
  }
  if (rawPath.trim().length === 0) {
    throw new Error(
      `Invalid --repo value "${raw}": path must not be empty`,
    );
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
      throw new Error(
        `Cannot run \`loom plan\`: ${options.cwd} is not inside a git repository`,
      );
    }
    return { default: repoRoot };
  }

  if (Object.keys(repos).length === 0) {
    throw new Error(
      options.workspaceName !== undefined
        ? `Workspace "${options.workspaceName}" does not define any repositories and no --repo flags were provided`
        : "No repositories resolved for loom plan",
    );
  }

  return repos;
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

export function getRunsRoot(options: { globalConfigPath?: string; runsDir?: string } = {}): string {
  return (
    options.runsDir ??
    resolveRunsDir({
      globalConfigPath: options.globalConfigPath ?? process.env.LOOM_GLOBAL_CONFIG,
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
function reserveRunDir(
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
  throw new Error(
    `Unable to reserve a unique run directory in ${runsRoot} for "${baseRunId}"`,
  );
}

interface StoredRun {
  dirName: string;
  state: StateFile;
}

function* readStoredRuns(runsRoot: string): Generator<StoredRun> {
  if (!existsSync(runsRoot)) {
    return;
  }

  for (const entry of readdirSync(runsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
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

export interface RunSummary {
  run_id: string;
  repo: string;
  status: RunStatus;
  started_at: string;
  repo_root?: string;
  repos?: ReposMap;
}

/** Resolves symlinks when possible so repo comparisons are reliable. */
export function canonicalizePath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const TasksRepoMetadataSchema = TasksFileBaseSchema.pick({ repo_root: true, repos: true });

interface RunRepoMetadata {
  repoRoot?: string;
  repos?: ReposMap;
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

export function listRuns(
  runsRoot: string,
  options: { repoRoot?: string } = {},
): RunSummary[] {
  const filterRepoRoot = options.repoRoot ? canonicalizePath(options.repoRoot) : undefined;
  const runs: RunSummary[] = [];
  for (const { dirName, state } of readStoredRuns(runsRoot)) {
    const { repoRoot, repos } = readRunRepoMetadata(join(runsRoot, dirName), state);
    if (filterRepoRoot !== undefined) {
      const candidatePaths: string[] = [];
      if (repoRoot !== undefined) {
        candidatePaths.push(repoRoot);
      }
      if (repos !== undefined) {
        for (const target of Object.values(repos)) {
          candidatePaths.push(target.path);
        }
      }
      if (!candidatePaths.some((p) => canonicalizePath(p) === filterRepoRoot)) {
        continue;
      }
    }

    const repoAliases = repos ? Object.keys(repos) : [];
    const useAliasList =
      repos !== undefined &&
      (repoAliases.length > 1 ||
        (repoAliases.length === 1 && repoAliases[0] !== "default"));
    const fallbackRepoPath = repoRoot ?? repos?.default?.path;
    const repo = useAliasList
      ? repoAliases.join(",")
      : fallbackRepoPath
        ? basename(fallbackRepoPath)
        : "-";

    const summary: RunSummary = {
      run_id: state.run_id,
      repo,
      status: state.status,
      started_at: state.started_at,
    };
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

export function formatRunsTable(runs: RunSummary[]): string {
  if (runs.length === 0) {
    return "No loom runs found.\n";
  }

  const headers = {
    run_id: "RUN ID",
    repo: "REPO",
    status: "STATUS",
    started_at: "STARTED",
  };

  const wRunId = Math.max(headers.run_id.length, ...runs.map((r) => r.run_id.length));
  const wRepo = Math.max(headers.repo.length, ...runs.map((r) => r.repo.length));
  const wStatus = Math.max(headers.status.length, ...runs.map((r) => r.status.length));
  const wStarted = Math.max(
    headers.started_at.length,
    ...runs.map((r) => r.started_at.length),
  );

  const formatRow = (r: typeof headers) =>
    `${r.run_id.padEnd(wRunId)}  ${r.repo.padEnd(wRepo)}  ${r.status.padEnd(wStatus)}  ${r.started_at.padEnd(wStarted)}`.trimEnd();

  const lines: string[] = [];
  lines.push(formatRow(headers));
  lines.push(
    formatRow({
      run_id: "-".repeat(wRunId),
      repo: "-".repeat(wRepo),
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
  const repoRoot =
    state.repo_root ?? tasksFile?.repo_root ?? repoEntries[0]?.[1].path;
  const isMerged = state.merged_at !== null || state.merge_commit !== null;
  const mergedLine = isMerged
    ? `Merged:    ${state.merged_at ?? "unknown"}${state.merge_commit !== null ? ` (${state.merge_commit.slice(0, 7)})` : ""}`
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
  const lines: string[] = [
    `Run:       ${state.run_id}`,
    ...repoHeaderLines,
    `Status:    ${state.status}`,
    ...(mergedLine !== null ? [mergedLine] : []),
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
          .map((line) => line.trim().replace(/^#+\s*/, "").trim())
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
  return [
    "Usage: loom <command> [options]",
    "",
    "Commands:",
    '  plan "<prompt>" [--spec <file>] [--base <branch>] [--workspace <name>] [--repo <alias=path>...]   Generate a task DAG and plan.md',
    '  replan <run-id> "<feedback>"                        Update an awaiting_approval plan',
    "  approve <run-id> [--foreground]                     Approve plan and start daemon",
    "  list [--here] [--json]                              List all runs (newest first)",
    "  status [<run-id>] [--json]                          Show run & task statuses",
    "  resume <run-id> [--foreground]                      Reset stale tasks and restart daemon",
    "  retry <run-id> <task-id> [--skip-review] [--foreground]  Retry a blocked task",
    "  merge <run-id> [--squash] [--message <msg>] [--keep-branch]  Merge feature branch into base branch and clean up",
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
    // The daemon changes cwd to repoRoot, so every path passed through the environment
    // must already be resolved against the invoking process's cwd.
    const child = spawn(process.execPath, daemonArgs, {
      cwd: opts.repoRoot,
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        ...(opts.runsDir ? { LOOM_RUNS_DIR: resolve(opts.runsDir) } : {}),
        ...(opts.globalConfigPath
          ? { LOOM_GLOBAL_CONFIG: resolve(opts.globalConfigPath) }
          : {}),
        ...(opts.gatesConfigPath
          ? { LOOM_GATES_CONFIG: resolve(opts.gatesConfigPath) }
          : {}),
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

function ensureRunExists(runsRoot: string, runId: string): {
  runDir: string;
  tasksPath: string;
  planPath: string;
  specPath: string;
  statePath: string;
} {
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
 * Rejects runs that require multi-repo execution. Multi-repo runs are planned and
 * persisted but cannot yet be executed by the single-repo orchestrator.
 */
export function assertSingleRepoRunExecutable(
  action: string,
  runId: string,
  state: StateFile,
  tasksFile: TasksFile,
): void {
  const recordedRepoRoot = state.repo_root ?? tasksFile.repo_root;
  const repoAliases = new Set([
    ...Object.keys(tasksFile.repos ?? {}),
    ...Object.keys(state.repos ?? {}),
  ]);
  const hasReposMetadata =
    tasksFile.repos !== undefined || state.repos !== undefined;
  if (
    hasReposMetadata &&
    (repoAliases.size > 1 || recordedRepoRoot === undefined)
  ) {
    const aliasList = Array.from(repoAliases).join(", ");
    const suffix =
      action === "approve"
        ? ". Only single-repository runs can be approved."
        : ". Only single-repository runs can be executed.";
    throw new Error(
      `Cannot ${action} run "${runId}": multi-repo execution is not yet supported` +
        (aliasList.length > 0 ? ` (repositories: ${aliasList})` : "") +
        suffix,
    );
  }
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

/**
 * Resolves a config path (CLI override or env var) against the invoking cwd once so the
 * foreground commands, detached daemon spawn, and runs-dir lookup all read the same files.
 */
function resolveConfigPath(
  configPath: string | undefined,
  cwd: string,
): string | undefined {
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
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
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
    throw new Error('Usage: loom plan "<prompt>" [--spec <file>] [--base <branch>]');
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
    typeof baseFlag === "string" && baseFlag.trim().length > 0
      ? baseFlag.trim()
      : undefined;

  // Validate every target repository before reserving a run directory so a bad path
  // never leaves behind an empty run.
  const validatedRepos: Array<{ alias: string; gitRoot: string; baseBranch: string }> = [];
  for (const [alias, repoPath] of Object.entries(resolvedRepoPaths)) {
    if (!existsSync(repoPath)) {
      throw new Error(
        `Repository "${alias}" path does not exist: ${repoPath}`,
      );
    }
    let isDirectory = false;
    try {
      isDirectory = statSync(repoPath).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw new Error(
        `Repository "${alias}" path is not a directory: ${repoPath}`,
      );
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
      throw new Error(
        `Repository "${alias}" at ${repoPath} is not inside a git repository`,
      );
    }
    let baseBranch: string;
    try {
      baseBranch =
        requestedBaseBranch ?? ((await getCurrentBranch(gitRoot)) ?? "main");
    } catch (err: unknown) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Repository "${alias}" at ${repoPath} could not resolve its base branch: ${detail}`,
      );
    }
    validatedRepos.push({ alias, gitRoot, baseBranch });
  }
  if (validatedRepos.length === 0) {
    throw new Error("No repositories resolved for loom plan");
  }

  const baseRunId = generateRunId(promptArg || specFileContent);
  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const { runId, runDir } = reserveRunDir(runsRoot, baseRunId);
  const featureBranch = `feat/${runId}`;
  const logsDir = join(runDir, "logs");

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

  const config = loadConfig({
    repoRoot: primaryRepo.path,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: deps.gatesConfigPath,
    cliOverrides,
    warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
  });

  const plannerAdapter = deps.adapters.get(config.roles.planner.harness);
  let contextFiles;
  if (isSingleRepo) {
    contextFiles = loadContextFiles(primaryRepo.path, config.defaults.context_files);
  } else {
    contextFiles = [];
    for (const [alias, repo] of Object.entries(repos)) {
      for (const file of loadContextFiles(repo.path, config.defaults.context_files)) {
        contextFiles.push({ path: `${alias}/${file.path}`, content: file.content });
      }
    }
  }
  const plannerPrompt = buildPlannerPrompt({
    runId,
    baseBranch: primaryRepo.base_branch,
    featureBranch,
    spec,
    contextFiles,
    repos,
  });

  const plannerResult = await plannerAdapter.run({
    cwd: primaryRepo.path,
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
  const tasksFile: TasksFile = TasksFileSchema.parse({
    run_id: runId,
    base_branch: primaryRepo.base_branch,
    feature_branch: featureBranch,
    repos,
    ...(isSingleRepo ? { repo_root: primaryRepo.path } : {}),
    tasks: prepared.tasks,
  });

  const planMd = renderPlanMarkdown(tasksFile, prepared);
  writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");
  writeFileSync(join(runDir, "plan.md"), planMd, "utf-8");

  const initialState = createInitialState(tasksFile, "awaiting_approval", null);
  writeStateAtomic(join(runDir, "state.json"), initialState);

  deps.stdout(planMd);
  deps.stdout(`\nRun ID: ${runId}\n`);
  deps.stdout(
    isSingleRepo
      ? `Status: awaiting_approval (run \`loom approve ${runId}\` to start)\n`
      : "Status: awaiting_approval (multi-repo execution is not yet supported)\n",
  );
  return 0;
}

async function handleReplan(
  args: string[],
  cliOverrides: CliConfigOverrides,
  deps: Required<Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const runId = args[0];
  const feedback = args.slice(1).join(" ").trim();
  if (!runId || !feedback) {
    throw new Error('Usage: loom replan <run-id> "<feedback>"');
  }

  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const paths = ensureRunExists(runsRoot, runId);
  const state = readStateFile(paths.statePath);
  if (state.status !== "awaiting_approval") {
    throw new Error(
      `Cannot replan run "${runId}": status is "${state.status}" (must be "awaiting_approval")`,
    );
  }

  const existingTasks = TasksFileSchema.parse(
    JSON.parse(readFileSync(paths.tasksPath, "utf-8")),
  );
  const recordedRepoRoot =
    state.repo_root ??
    existingTasks.repo_root ??
    existingTasks.repos?.default?.path ??
    (existingTasks.repos !== undefined
      ? Object.values(existingTasks.repos)[0]?.path
      : undefined);
  const repoRoot = await resolveRunRepoRoot(
    runId,
    recordedRepoRoot,
    deps.cwd,
  );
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
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    throw new Error("Usage: loom approve <run-id> [--foreground]");
  }

  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const paths = ensureRunExists(runsRoot, runId);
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
  assertSingleRepoRunExecutable("approve", runId, state, diskTasksFile);
  const repoRoot = await resolveRunRepoRoot(
    runId,
    state.repo_root ?? diskTasksFile.repo_root,
    deps.cwd,
  );
  const prepared = prepareDag(diskTasksFile.tasks);
  const validatedTasksFile: TasksFile = {
    ...diskTasksFile,
    repo_root: repoRoot,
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
  state.repo_root = repoRoot;

  // Ensure feature branch exists from base_branch
  await ensureFeatureBranch(
    repoRoot,
    validatedTasksFile.feature_branch,
    validatedTasksFile.base_branch,
  );

  const foreground = flags.get("--foreground") === true;
  if (foreground) {
    writeStateAtomic(paths.statePath, {
      ...state,
      repo_root: repoRoot,
      status: "running",
      stage: "executing",
      error: null,
      pid: process.pid,
    });

    const config = loadConfig({
      repoRoot,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
      cliOverrides,
      warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
    });

    const result = await runOrchestrator({
      repoRoot,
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
    repoRoot,
    runDir: paths.runDir,
    runId,
    runsDir: runsRoot,
    cliOverrides,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: deps.gatesConfigPath,
  });

  writeStateAtomic(paths.statePath, {
    ...state,
    repo_root: repoRoot,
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
      throw new Error(
        "Cannot use --here: current directory is not inside a git repository",
      );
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

function handleStatus(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "stdout">> &
    Pick<CliDependencies, "cwd" | "globalConfigPath" | "runsDir">,
): number {
  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const runId = args[0] ?? findMostRecentRunId(runsRoot);
  if (!runId) {
    throw new Error(`No loom runs found in ${runsRoot}`);
  }

  const paths = ensureRunExists(runsRoot, runId);
  const state = readStateFile(paths.statePath);
  const pidAlive = isPidAlive(state.pid);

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

  if (flags.get("--json") === true) {
    const repoRoot = state.repo_root ?? tasksFile?.repo_root;
    const repos = state.repos ?? tasksFile?.repos;
    const payload = {
      ...state,
      ...(repoRoot !== undefined ? { repo_root: repoRoot } : {}),
      ...(repos !== undefined ? { repos } : {}),
      pid_alive: pidAlive,
    };
    deps.stdout(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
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
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    throw new Error("Usage: loom resume <run-id> [--foreground]");
  }

  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const paths = ensureRunExists(runsRoot, runId);
  let state = readStateFile(paths.statePath);

  if (state.status === "running" && isPidAlive(state.pid)) {
    throw new Error(`Run "${runId}" is already running (pid ${state.pid})`);
  }

  const rawTasksJson = JSON.parse(
    readFileSync(paths.tasksPath, "utf-8"),
  ) as Record<string, unknown>;
  const parsedTasksFile = TasksFileSchema.parse(rawTasksJson);
  assertSingleRepoRunExecutable("resume", runId, state, parsedTasksFile);
  // Validate and resolve the repository before touching tasks.json so a rejected
  // resume leaves the user-edited file (including extra annotations) untouched.
  validateDag(parsedTasksFile.tasks);
  const repoRoot = await resolveRunRepoRoot(
    runId,
    state.repo_root ?? parsedTasksFile.repo_root,
    deps.cwd,
  );
  const tasksFile: TasksFile = {
    ...parsedTasksFile,
    repo_root: repoRoot,
  };
  if (rawTasksJson.repo_root !== repoRoot) {
    // Preserve extra user annotations that the schema does not surface.
    writeFileSync(
      paths.tasksPath,
      `${JSON.stringify({ ...rawTasksJson, repo_root: repoRoot }, null, 2)}\n`,
      "utf-8",
    );
  }
  state = syncStateTasksWithTasksFile(state, tasksFile);
  state.repo_root = repoRoot;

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
    repoRoot,
    tasksFile.feature_branch,
    tasksFile.base_branch,
  );

  const foreground = flags.get("--foreground") === true;
  if (foreground) {
    writeStateAtomic(paths.statePath, {
      ...state,
      repo_root: repoRoot,
      status: "running",
      stage: "executing",
      error: null,
      e2e_gates: { status: "pending", results: [] },
      pid: process.pid,
    });

    const config = loadConfig({
      repoRoot,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
      cliOverrides,
      warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
    });

    const result = await runOrchestrator({
      repoRoot,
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
    repoRoot,
    runDir: paths.runDir,
    runId,
    runsDir: runsRoot,
    cliOverrides,
    globalConfigPath: deps.globalConfigPath,
    gatesConfigPath: deps.gatesConfigPath,
  });

  writeStateAtomic(paths.statePath, {
    ...state,
    repo_root: repoRoot,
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

async function handleRetry(
  args: string[],
  flags: Map<string, string | boolean>,
  cliOverrides: CliConfigOverrides,
  deps: Required<
    Pick<CliDependencies, "cwd" | "adapters" | "stdout" | "stderr" | "spawnDaemon">
  > &
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const runId = args[0];
  const taskId = args[1];
  if (!runId || !taskId) {
    throw new Error(
      "Usage: loom retry <run-id> <task-id> [--skip-review] [--foreground]",
    );
  }

  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const paths = ensureRunExists(runsRoot, runId);
  const previousState = readStateFile(paths.statePath);
  let state = previousState;

  if (state.status === "running" && isPidAlive(state.pid)) {
    throw new Error(`Run "${runId}" is already running (pid ${state.pid})`);
  }

  const rawTasksJson = JSON.parse(
    readFileSync(paths.tasksPath, "utf-8"),
  ) as Record<string, unknown>;
  const parsedTasksFile = TasksFileSchema.parse(rawTasksJson);
  assertSingleRepoRunExecutable("retry", runId, state, parsedTasksFile);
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

  const repoRoot = await resolveRunRepoRoot(
    runId,
    state.repo_root ?? parsedTasksFile.repo_root,
    deps.cwd,
  );
  const tasksFile: TasksFile = {
    ...parsedTasksFile,
    repo_root: repoRoot,
  };
  if (rawTasksJson.repo_root !== repoRoot) {
    // Preserve extra user annotations that the schema does not surface.
    writeFileSync(
      paths.tasksPath,
      `${JSON.stringify({ ...rawTasksJson, repo_root: repoRoot }, null, 2)}\n`,
      "utf-8",
    );
  }

  state = syncStateTasksWithTasksFile(state, tasksFile);
  state.repo_root = repoRoot;

  await ensureFeatureBranch(
    repoRoot,
    tasksFile.feature_branch,
    tasksFile.base_branch,
  );

  const preservedWorktree =
    existingTaskState.worktree !== null &&
    existsSync(resolve(repoRoot, existingTaskState.worktree))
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
    if (
      depState !== undefined &&
      depState.status === "blocked" &&
      !blockedByOtherTask.has(depId)
    ) {
      nextTasks[depId] = {
        ...depState,
        status: "pending",
        last_error: null,
      };
    }
  }

  const resetState: StateFile = {
    ...state,
    repo_root: repoRoot,
    status: "running",
    stage: "executing",
    error: null,
    e2e_gates: { status: "pending", results: [] },
    tasks: nextTasks,
  };

  const foreground = flags.get("--foreground") === true;
  if (foreground) {
    // Load config before persisting the reset so an invalid config leaves the run
    // untouched and the same retry can be retried after the config is fixed.
    const config = loadConfig({
      repoRoot,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
      cliOverrides,
      warn: (msg) => deps.stderr(`[warn] ${msg}\n`),
    });

    writeStateAtomic(paths.statePath, {
      ...resetState,
      pid: process.pid,
    });

    const result = await runOrchestrator({
      repoRoot,
      runDir: paths.runDir,
      config,
      adapters: deps.adapters,
      pid: process.pid,
      log: (msg) => deps.stdout(`[${new Date().toISOString()}] ${msg}\n`),
    });

    deps.stdout(
      `Retried task "${taskId}" in run "${runId}" finished with status: ${result.state.status}\n`,
    );
    return 0;
  }

  // Persist the reset state before spawning so the daemon never reads stale blocked state.
  writeStateAtomic(paths.statePath, {
    ...resetState,
    pid: null,
  });

  let pid: number;
  try {
    pid = deps.spawnDaemon({
      repoRoot,
      runDir: paths.runDir,
      runId,
      runsDir: runsRoot,
      cliOverrides,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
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
    `Retried task "${taskId}" in run "${runId}". Daemon started (pid ${pid}).\n` +
      `Logs: ${join(paths.runDir, "logs", "daemon.log")}\n`,
  );
  return 0;
}

interface PendingMergeMetadata {
  run_id?: string;
  merged_at: string;
  merge_commit: string;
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
    };
    if (
      typeof parsed.run_id === "string" &&
      parsed.run_id.length > 0 &&
      parsed.run_id !== runId
    ) {
      // Recovery metadata must belong to this run.
      return null;
    }
    if (
      typeof parsed.merged_at === "string" &&
      parsed.merged_at.length > 0 &&
      typeof parsed.merge_commit === "string" &&
      parsed.merge_commit.length > 0
    ) {
      return {
        ...(typeof parsed.run_id === "string" ? { run_id: parsed.run_id } : {}),
        merged_at: parsed.merged_at,
        merge_commit: parsed.merge_commit,
      };
    }
  } catch {
    // Ignore malformed recovery metadata.
  }
  return null;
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
function persistMergeMetadata(
  runId: string,
  paths: { runDir: string; statePath: string },
  state: StateFile,
  metadata: PendingMergeMetadata,
  context: string,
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
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    const landed =
      `${context} landed at commit ${metadata.merge_commit} (merged at ${metadata.merged_at}), ` +
      `but the run state could not be updated: ${detail}. The merge was not rolled back.`;
    if (recoveryMarkerSaved) {
      throw new Error(
        `${landed} Re-run "loom merge ${runId}" to record the merge metadata without merging again, ` +
          `or set merged_at and merge_commit in ${paths.statePath}.`,
      );
    }
    throw new Error(
      `${landed} No recovery marker could be saved, so do not re-run "loom merge" automatically. ` +
        `Manually set merged_at to "${metadata.merged_at}" and merge_commit to "${metadata.merge_commit}" ` +
        `in ${paths.statePath}.`,
    );
  }

  clearPendingMerge(paths.runDir);
}

async function handleMerge(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: Required<Pick<CliDependencies, "cwd" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "runsDir">,
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    throw new Error(
      "Usage: loom merge <run-id> [--squash] [--message <msg>] [--keep-branch]",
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

  const squash = flags.get("--squash") === true;
  const keepBranch = flags.get("--keep-branch") === true;

  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const paths = ensureRunExists(runsRoot, runId);
  const state = readStateFile(paths.statePath);

  const pendingMerge = readPendingMerge(paths.runDir, runId);
  if (pendingMerge !== null) {
    if (
      state.status === "completed" &&
      state.merged_at === null &&
      state.merge_commit === null
    ) {
      persistMergeMetadata(runId, paths, state, pendingMerge, "Merge of this run");
      deps.stdout(
        `Recorded merge metadata for run "${runId}" at commit ${pendingMerge.merge_commit} (merged at ${pendingMerge.merged_at}); no additional merge was performed.\n`,
      );
      return 0;
    }
    clearPendingMerge(paths.runDir);
  }

  if (state.status !== "completed") {
    throw new Error(
      `Cannot merge run "${runId}": status is "${state.status}" (must be "completed")`,
    );
  }
  if (state.merged_at !== null || state.merge_commit !== null) {
    throw new Error(
      `Cannot merge run "${runId}": run is already merged` +
        (state.merged_at !== null ? ` at ${state.merged_at}` : "") +
        (state.merge_commit !== null ? ` (commit ${state.merge_commit})` : ""),
    );
  }

  const tasksFile = TasksFileSchema.parse(
    JSON.parse(readFileSync(paths.tasksPath, "utf-8")),
  );
  const repoRoot = await resolveRunRepoRoot(
    runId,
    state.repo_root ?? tasksFile.repo_root,
    deps.cwd,
  );
  const { base_branch: baseBranch, feature_branch: featureBranch } = tasksFile;

  if (!(await isWorkingTreeClean(repoRoot))) {
    throw new Error(
      `Cannot merge run "${runId}": working tree at ${repoRoot} is not clean; commit or stash local changes first`,
    );
  }
  if (!(await branchExists(repoRoot, baseBranch))) {
    throw new Error(
      `Cannot merge run "${runId}": base branch "${baseBranch}" does not exist in ${repoRoot}`,
    );
  }

  const specContent = existsSync(paths.specPath)
    ? readFileSync(paths.specPath, "utf-8")
    : null;
  const message =
    customMessage ??
    buildDefaultMergeMessage(runId, featureBranch, specContent, tasksFile);

  if (!(await branchExists(repoRoot, featureBranch))) {
    // A missing feature branch is only recoverable via the run-specific recovery
    // marker handled above; an unrelated commit whose subject matches the merge
    // message is not proof that this run was merged.
    throw new Error(
      `Cannot merge run "${runId}": feature branch "${featureBranch}" does not exist in ${repoRoot}`,
    );
  }

  const result = await mergeFeatureBranch({
    repoRoot,
    baseBranch,
    featureBranch,
    message,
    squash,
    keepBranch,
  });

  const mergedAt = new Date().toISOString();
  persistMergeMetadata(
    runId,
    paths,
    state,
    { merged_at: mergedAt, merge_commit: result.mergeCommit },
    `Merge of "${featureBranch}" into "${baseBranch}"`,
  );

  if (result.branchDeleteError !== undefined) {
    deps.stderr(`[warn] ${result.branchDeleteError}\n`);
  }

  const branchStatus = result.branchDeleted
    ? "deleted"
    : keepBranch
      ? "kept (--keep-branch)"
      : result.branchDeleteError !== undefined
        ? "kept (deletion failed)"
        : "kept";

  deps.stdout(
    `Merged run "${runId}": ${featureBranch} into ${baseBranch} (${squash ? "squash merge" : "no-ff merge"}).\n` +
      `Merge commit:   ${result.mergeCommit}\n` +
      `Merged at:      ${mergedAt}\n` +
      `Feature branch: ${featureBranch} (${branchStatus})\n`,
  );
  return 0;
}

async function handleAbort(
  args: string[],
  deps: Required<Pick<CliDependencies, "cwd" | "stdout" | "stderr">> &
    Pick<CliDependencies, "globalConfigPath" | "runsDir">,
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    throw new Error("Usage: loom abort <run-id>");
  }

  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const paths = ensureRunExists(runsRoot, runId);
  const state = readStateFile(paths.statePath);

  // Resolve the repository before signaling the daemon so a failed legacy resolution
  // cannot leave a stopped daemon behind a run still marked running.
  const activeWorktreeTasks = Object.entries(state.tasks).filter(
    ([, taskState]) => taskState.worktree !== null,
  );
  let repoRoot: string | undefined;
  let repoResolutionError: string | undefined;
  if (activeWorktreeTasks.length > 0) {
    try {
      const recordedRepoRoot = readRunRepoMetadata(paths.runDir, state).repoRoot;
      repoRoot = await resolveRunRepoRoot(runId, recordedRepoRoot, deps.cwd);
    } catch (err) {
      repoResolutionError = err instanceof Error ? err.message : String(err);
    }
  }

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

  if (repoResolutionError !== undefined) {
    deps.stderr(
      `[warn] Cannot clean up active worktrees: ${repoResolutionError}\n`,
    );
  }

  let cleanedWorktrees = 0;
  for (const [taskId, taskState] of Object.entries(state.tasks)) {
    if (!taskState.worktree) {
      continue;
    }
    if (repoRoot === undefined) {
      // Keep the recorded worktree path so a later abort from inside the repo can still
      // locate and clean it up.
      continue;
    }
    try {
      await removeWorktree({
        repoRoot,
        // Legacy runs may store a repo-relative worktree path; resolve it against the
        // recorded repo rather than the invoking process cwd.
        worktreePath: resolve(repoRoot, taskState.worktree),
        branch: getTaskBranchName(runId, taskId),
      });
      cleanedWorktrees++;
      state.tasks[taskId] = {
        ...taskState,
        worktree: null,
      };
    } catch (err) {
      deps.stderr(
        `[warn] Failed to remove worktree ${taskState.worktree}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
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
    Pick<CliDependencies, "globalConfigPath" | "gatesConfigPath" | "runsDir">,
): Promise<number> {
  const runId = args[0];
  if (!runId) {
    throw new Error("Usage: loom _daemon <run-id>");
  }

  const runsRoot = getRunsRoot({
    globalConfigPath: deps.globalConfigPath,
    runsDir: deps.runsDir,
  });
  const paths = ensureRunExists(runsRoot, runId);
  const log = (msg: string) => {
    deps.stdout(`[${new Date().toISOString()}] ${msg}\n`);
  };

  try {
    const state = readStateFile(paths.statePath);
    // Parse tasks.json strictly so corrupt task files surface as their own error and
    // multi-repo runs are rejected before touching the filesystem or git branches.
    const tasksFile = TasksFileSchema.parse(
      JSON.parse(readFileSync(paths.tasksPath, "utf-8")),
    );
    assertSingleRepoRunExecutable("start daemon for", runId, state, tasksFile);
    const repoRoot = await resolveRunRepoRoot(
      runId,
      state.repo_root ?? tasksFile.repo_root,
      deps.cwd,
    );
    const config = loadConfig({
      repoRoot,
      globalConfigPath: deps.globalConfigPath,
      gatesConfigPath: deps.gatesConfigPath,
      cliOverrides,
      warn: (msg) => deps.stderr(`[${new Date().toISOString()}] [warn] ${msg}\n`),
    });

    log(`Daemon started for run "${runId}" (pid ${process.pid})`);
    const result = await runOrchestrator({
      repoRoot,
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
  const cwd = overrides.cwd ?? process.cwd();
  const deps = {
    cwd,
    globalConfigPath: resolveConfigPath(
      overrides.globalConfigPath ?? process.env.LOOM_GLOBAL_CONFIG,
      cwd,
    ),
    gatesConfigPath: resolveConfigPath(
      overrides.gatesConfigPath ?? process.env.LOOM_GATES_CONFIG,
      cwd,
    ),
    runsDir: overrides.runsDir,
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
        return handleStatus(restArgs, parsed.flags, deps);
      case "resume":
        return await handleResume(restArgs, parsed.flags, parsed.cliOverrides, deps);
      case "retry":
        return await handleRetry(restArgs, parsed.flags, parsed.cliOverrides, deps);
      case "merge":
        return await handleMerge(restArgs, parsed.flags, deps);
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
