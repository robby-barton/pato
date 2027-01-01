import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { StateFile, TaskState } from "../schemas.ts";
import type { ActualModelResult } from "./logs-format.ts";
import { formatLocalTimestamp } from "./time.ts";

// ============================================================================
// Types & constants
// ============================================================================

export const FILTERABLE_LOG_ROLES = [
  "planner",
  "builder",
  "investigator",
  "reviewer",
  "gate",
  "daemon",
] as const;

export type FilterableLogRole = (typeof FILTERABLE_LOG_ROLES)[number];
export type LogRole = FilterableLogRole | "other";
export type LogFormat = "jsonl" | "text";
export type E2eLogRole = "builder" | "reviewer" | "investigator" | "gate";

export interface LogFileEntry {
  /** Absolute path to the log file. */
  path: string;
  filename: string;
  role: LogRole;
  taskId?: string;
  attempt?: number;
  /** Set (with `repoKey`) only on final E2E gate and healing logs. */
  scope?: "e2e";
  repoKey?: string;
  format: LogFormat;
  size: number;
  mtime: Date;
  mtimeMs: number;
}

export interface FilterLogsOptions {
  role?: FilterableLogRole;
  taskId?: string;
}

export interface DiscoverRunLogsOptions {
  /** Preferred task order (e.g. from tasks.json). Tasks not listed sort after, naturally. */
  taskOrder?: string[];
}

export interface ParsedLogFilename {
  role: LogRole;
  taskId?: string;
  attempt?: number;
  scope?: "e2e";
  repoKey?: string;
  format: LogFormat;
}

const TASK_STAGE_ROLES = ["builder", "reviewer", "investigator", "gate", "planner"] as const;

/** Stage order used for task-scoped logs within the same attempt (builder → gate → investigator → reviewer → planner). */
const TASK_STAGE_RANK: Partial<Record<LogRole, number>> = {
  builder: 0,
  gate: 1,
  investigator: 2,
  reviewer: 3,
  planner: 4,
};

function stageRankOf(role: LogRole): number {
  return TASK_STAGE_RANK[role] ?? Number.POSITIVE_INFINITY;
}

/** Stage order within one E2E attempt number (the baseline gate run precedes healing). */
const E2E_STAGE_RANK: Partial<Record<LogRole, number>> = {
  gate: 0,
  builder: 1,
  investigator: 2,
  reviewer: 3,
};

const ACTIVE_TASK_STATUSES: ReadonlySet<TaskState["status"]> = new Set([
  "running",
  "verifying",
  "investigating",
  "reviewing",
]);

const STAGE_ROLE_FOR_TASK_STATUS: Partial<Record<TaskState["status"], FilterableLogRole>> = {
  running: "builder",
  verifying: "gate",
  investigating: "investigator",
  reviewing: "reviewer",
};

const ALLOWED_ROLES_TEXT = FILTERABLE_LOG_ROLES.join(", ");

// ============================================================================
// Role & format helpers
// ============================================================================

/**
 * Case-insensitively parses a user-supplied role (e.g. `--role`).
 * Throws with the list of allowed roles when the value is unknown.
 */
export function parseLogRole(raw: string): FilterableLogRole {
  const normalized = raw.trim().toLowerCase();
  for (const role of FILTERABLE_LOG_ROLES) {
    if (role === normalized) {
      return role;
    }
  }
  throw new Error(`Unknown log role "${raw}". Allowed roles: ${ALLOWED_ROLES_TEXT}.`);
}

/** Detects the log format from the file extension (`.jsonl` → jsonl, anything else → text). */
export function detectLogFormat(filePath: string): LogFormat {
  return extname(filePath).toLowerCase() === ".jsonl" ? "jsonl" : "text";
}

// ============================================================================
// Filename classification
// ============================================================================

interface SplitFilename {
  base: string;
  format: LogFormat;
}

function splitLogFilename(filename: string): SplitFilename | null {
  if (filename.startsWith(".")) {
    return null;
  }
  const lower = filename.toLowerCase();
  if (lower.endsWith(".jsonl")) {
    const base = filename.slice(0, -".jsonl".length);
    return base.length > 0 ? { base, format: "jsonl" } : null;
  }
  if (lower.endsWith(".log")) {
    const base = filename.slice(0, -".log".length);
    return base.length > 0 ? { base, format: "text" } : null;
  }
  return null;
}

const PLANNER_ATTEMPT_RE = /^planner\.(\d+)$/i;
const GATE_ATTEMPT_RE = /^gate\.(\d+)$/i;
const TASK_ROLE_ATTEMPT_RE = new RegExp(`^(.+)\\.(${TASK_STAGE_ROLES.join("|")})\\.(\\d+)$`, "i");
const TASK_ROLE_RE = new RegExp(`^(.+)\\.(${TASK_STAGE_ROLES.join("|")})$`, "i");

const PLANNER_NAMES: ReadonlySet<string> = new Set(["plan", "planner"]);
const GATE_NAMES: ReadonlySet<string> = new Set(["gate", "gates"]);
/** Run-level gate aliases recognized only for plain-text `.log` files. */
const TEXT_ONLY_GATE_NAMES: ReadonlySet<string> = new Set(["e2e-gates", "e2e_gates", "e2e.gate"]);

/** E2E logs: the `a<N>` segment keeps them distinct from `<taskId>.<role>.<N>` task logs. */
const E2E_AGENT_LOG_RE =
  /^e2e\.([a-z0-9_-]+)\.(builder|reviewer|investigator)\.a(\d+)(?:\.repair)?$/;
const E2E_GATE_LOG_RE = /^e2e\.([a-z0-9_-]+)\.(gate)\.a(\d+)$/;

/** Parses a positive integer attempt; returns undefined for 0 or non-numeric input. */
function parseAttempt(raw: string): number | undefined {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

/**
 * Classifies a log filename according to pato's log naming conventions.
 * Returns `null` for anything that is not a `.jsonl` / `.log` file (dotfiles, `.tmp`, etc.).
 */
export function parseLogFilename(filename: string): ParsedLogFilename | null {
  const split = splitLogFilename(filename);
  if (split === null) {
    return null;
  }
  const { base, format } = split;
  const lowerBase = base.toLowerCase();

  // Run-level daemon log.
  if (lowerBase === "daemon") {
    return { role: "daemon", format };
  }

  // Run-level planner logs.
  if (PLANNER_NAMES.has(lowerBase)) {
    return { role: "planner", format };
  }
  const plannerAttempt = PLANNER_ATTEMPT_RE.exec(base);
  if (plannerAttempt) {
    const attempt = parseAttempt(plannerAttempt[1] ?? "");
    if (attempt !== undefined) {
      return { role: "planner", attempt, format };
    }
  }

  // Run-level gate logs. (`e2e.gate.jsonl` is a task-scoped gate log for task `e2e`.)
  if (GATE_NAMES.has(lowerBase) || (format === "text" && TEXT_ONLY_GATE_NAMES.has(lowerBase))) {
    return { role: "gate", format };
  }
  const gateAttempt = GATE_ATTEMPT_RE.exec(base);
  if (gateAttempt) {
    const attempt = parseAttempt(gateAttempt[1] ?? "");
    if (attempt !== undefined) {
      return { role: "gate", attempt, format };
    }
  }

  // E2E-scoped logs: e2e.<repoKey>.<role>.a<attempt> (agents write .jsonl, gates write .log).
  const e2e = (format === "jsonl" ? E2E_AGENT_LOG_RE : E2E_GATE_LOG_RE).exec(base);
  if (e2e) {
    const repoKey = e2e[1] ?? "";
    const role = e2e[2] as E2eLogRole;
    const attempt = parseAttempt(e2e[3] ?? "");
    if (attempt !== undefined) {
      return { role, attempt, format, scope: "e2e", repoKey };
    }
  }

  // Task-scoped logs: <taskId>.<role>.<attempt>
  const taskAttempt = TASK_ROLE_ATTEMPT_RE.exec(base);
  if (taskAttempt) {
    const taskId = taskAttempt[1] ?? "";
    const role = (taskAttempt[2] ?? "").toLowerCase() as FilterableLogRole;
    const attempt = parseAttempt(taskAttempt[3] ?? "");
    if (taskId.length > 0 && attempt !== undefined) {
      return { role, taskId, attempt, format };
    }
  }

  // Task-scoped logs: <taskId>.<role>
  const task = TASK_ROLE_RE.exec(base);
  if (task) {
    const taskId = task[1] ?? "";
    const role = (task[2] ?? "").toLowerCase() as FilterableLogRole;
    if (taskId.length > 0) {
      return { role, taskId, format };
    }
  }

  return { role: "other", format };
}

// ============================================================================
// E2E log naming
// ============================================================================

/** Filename-safe key for a repo alias; hashed so similar aliases cannot collide. */
export function getE2eRepoKey(alias: string): string {
  return createHash("sha256").update(alias).digest("hex").slice(0, 12);
}

/** Basename of an E2E log; `repair` applies to agent roles only. */
export function formatE2eLogFilename(
  repoKey: string,
  role: E2eLogRole,
  attempt: number,
  options?: { repair?: boolean },
): string {
  const stem = `e2e.${repoKey}.${role}.a${attempt}`;
  if (role === "gate") {
    return `${stem}.log`;
  }
  return `${stem}${options?.repair ? ".repair" : ""}.jsonl`;
}

/** Next unused attempt number for `(repoKey, role)`, so retries never overwrite earlier logs. */
export function allocateE2eLogAttempt(logsDir: string, repoKey: string, role: E2eLogRole): number {
  let filenames: string[];
  try {
    filenames = readdirSync(logsDir);
  } catch (error) {
    if (isMissingPathError(error)) {
      return 1;
    }
    throw error;
  }

  let maxAttempt = 0;
  for (const filename of filenames) {
    const parsed = parseLogFilename(filename);
    if (parsed?.scope === "e2e" && parsed.repoKey === repoKey && parsed.role === role) {
      maxAttempt = Math.max(maxAttempt, parsed.attempt ?? 0);
    }
  }
  return maxAttempt + 1;
}

// ============================================================================
// Discovery & ordering
// ============================================================================

const naturalCollator = new Intl.Collator("en", { numeric: true });

function naturalCompare(a: string, b: string): number {
  const result = naturalCollator.compare(a, b);
  if (result !== 0) {
    return result;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function attemptOf(entry: LogFileEntry): number {
  return entry.attempt ?? 0;
}

/** Ordering group: run-level planner → task-scoped → run-level gate & E2E → daemon → other. */
function groupRank(entry: LogFileEntry): number {
  if (entry.taskId === undefined && entry.role === "planner") {
    return 0;
  }
  if (entry.taskId !== undefined) {
    return 1;
  }
  if (entry.scope === "e2e" || entry.role === "gate") {
    return 2;
  }
  if (entry.role === "daemon") {
    return 3;
  }
  return 4;
}

/** Tie-breakers shared by every group: attempt, mtime, then filename. */
function compareAttemptMtimeFilename(a: LogFileEntry, b: LogFileEntry): number {
  return (
    attemptOf(a) - attemptOf(b) || a.mtimeMs - b.mtimeMs || compareStrings(a.filename, b.filename)
  );
}

/** Run-level gate logs first, then E2E logs: repo → attempt → stage → mtime → filename. */
function compareE2eGroup(a: LogFileEntry, b: LogFileEntry): number {
  if (a.scope !== "e2e" || b.scope !== "e2e") {
    return (
      Number(a.scope === "e2e") - Number(b.scope === "e2e") || compareAttemptMtimeFilename(a, b)
    );
  }
  return (
    compareStrings(a.repoKey ?? "", b.repoKey ?? "") ||
    attemptOf(a) - attemptOf(b) ||
    (E2E_STAGE_RANK[a.role] ?? 0) - (E2E_STAGE_RANK[b.role] ?? 0) ||
    a.mtimeMs - b.mtimeMs ||
    compareStrings(a.filename, b.filename)
  );
}

function compareLogEntries(
  a: LogFileEntry,
  b: LogFileEntry,
  taskOrder: readonly string[] | undefined,
): number {
  const groupDiff = groupRank(a) - groupRank(b);
  if (groupDiff !== 0) {
    return groupDiff;
  }

  if (groupRank(a) === 2) {
    return compareE2eGroup(a, b);
  }
  if (groupRank(a) !== 1) {
    return compareAttemptMtimeFilename(a, b);
  }

  // Task-scoped: task order → attempt → stage → mtime → filename.
  const taskA = a.taskId ?? "";
  const taskB = b.taskId ?? "";
  if (taskA !== taskB) {
    const indexA = taskOrder?.indexOf(taskA) ?? -1;
    const indexB = taskOrder?.indexOf(taskB) ?? -1;
    const rankA = indexA === -1 ? Number.POSITIVE_INFINITY : indexA;
    const rankB = indexB === -1 ? Number.POSITIVE_INFINITY : indexB;
    if (rankA !== rankB) {
      return rankA < rankB ? -1 : 1;
    }
    const naturalDiff = naturalCompare(taskA, taskB);
    if (naturalDiff !== 0) {
      return naturalDiff;
    }
  }

  return (
    attemptOf(a) - attemptOf(b) ||
    stageRankOf(a.role) - stageRankOf(b.role) ||
    a.mtimeMs - b.mtimeMs ||
    compareStrings(a.filename, b.filename)
  );
}

function sortLogEntries(
  entries: LogFileEntry[],
  taskOrder: readonly string[] | undefined,
): LogFileEntry[] {
  return [...entries].sort((a, b) => compareLogEntries(a, b, taskOrder));
}

/** True when the error means the path does not exist (or a parent is not a directory). */
function isMissingPathError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

/**
 * Lists and classifies the log files in `<runDir>/logs/`, in chronological stage order:
 * planner → task logs (task order, attempt, stage) → run-level gate & E2E → daemon → other.
 *
 * Returns `[]` when the logs directory is missing or is not a directory. Other filesystem
 * errors (e.g. permission denied) are surfaced to the caller rather than hidden as an empty list.
 */
export function discoverRunLogs(
  runDir: string,
  options: DiscoverRunLogsOptions = {},
): LogFileEntry[] {
  const logsDir = resolve(runDir, "logs");

  let logsStats: ReturnType<typeof statSync>;
  try {
    logsStats = statSync(logsDir);
  } catch (error) {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  }
  if (!logsStats.isDirectory()) {
    return [];
  }

  let filenames: string[];
  try {
    filenames = readdirSync(logsDir);
  } catch (error) {
    if (isMissingPathError(error)) {
      return [];
    }
    throw error;
  }

  const entries: LogFileEntry[] = [];
  for (const filename of filenames) {
    const parsed = parseLogFilename(filename);
    if (parsed === null) {
      continue;
    }

    const path = join(logsDir, filename);
    let stats: ReturnType<typeof statSync>;
    try {
      stats = statSync(path);
    } catch (error) {
      if (isMissingPathError(error)) {
        // Entry disappeared mid-scan.
        continue;
      }
      throw error;
    }
    if (!stats.isFile()) {
      continue;
    }

    const entry: LogFileEntry = {
      path,
      filename,
      role: parsed.role,
      format: parsed.format,
      size: stats.size,
      mtime: stats.mtime,
      mtimeMs: stats.mtimeMs,
    };
    if (parsed.taskId !== undefined) {
      entry.taskId = parsed.taskId;
    }
    if (parsed.attempt !== undefined) {
      entry.attempt = parsed.attempt;
    }
    if (parsed.scope !== undefined) {
      entry.scope = parsed.scope;
      entry.repoKey = parsed.repoKey;
    }
    entries.push(entry);
  }

  return sortLogEntries(entries, options.taskOrder);
}

// ============================================================================
// Filtering
// ============================================================================

/** Filters entries by exact role and/or exact task ID. Preserves input order. */
export function filterRunLogs(entries: LogFileEntry[], options: FilterLogsOptions): LogFileEntry[] {
  return entries.filter((entry) => {
    if (options.role !== undefined && entry.role !== options.role) {
      return false;
    }
    if (options.taskId !== undefined && entry.taskId !== options.taskId) {
      return false;
    }
    return true;
  });
}

// ============================================================================
// --follow selection
// ============================================================================

/** Most recently modified entry; ties prefer `daemon.log`, then higher attempt, then filename. */
function mostRecent(entries: readonly LogFileEntry[]): LogFileEntry | undefined {
  let best: LogFileEntry | undefined;
  for (const entry of entries) {
    if (best === undefined || compareForMostRecent(entry, best) < 0) {
      best = entry;
    }
  }
  return best;
}

function compareForMostRecent(a: LogFileEntry, b: LogFileEntry): number {
  if (a.mtimeMs !== b.mtimeMs) {
    return b.mtimeMs - a.mtimeMs;
  }
  const daemonLogA = a.filename === "daemon.log" ? 0 : 1;
  const daemonLogB = b.filename === "daemon.log" ? 0 : 1;
  if (daemonLogA !== daemonLogB) {
    return daemonLogA - daemonLogB;
  }
  return attemptOf(b) - attemptOf(a) || compareStrings(a.filename, b.filename);
}

/**
 * Latest run-level planner log. When a `planner.jsonl` exists, the legacy `plan.log` is excluded
 * from consideration (the structured log wins over the plain-text duplicate). Excluding it before
 * picking the most recent entry keeps newer `planner.N.*` attempts from being overridden.
 */
function selectLatestPlannerLog(planners: readonly LogFileEntry[]): LogFileEntry | undefined {
  const hasCanonicalPlannerJsonl = planners.some((entry) => entry.filename === "planner.jsonl");
  const candidates = hasCanonicalPlannerJsonl
    ? planners.filter((entry) => entry.filename !== "plan.log")
    : planners;
  return mostRecent(candidates);
}

function findDaemonLog(entries: readonly LogFileEntry[]): LogFileEntry | undefined {
  return (
    entries.find((entry) => entry.filename === "daemon.log") ??
    entries.find((entry) => entry.role === "daemon")
  );
}

/**
 * Logs of the running (else failed) E2E repos: each repo's `last_log`, or its newest E2E log.
 * Single-repo runs (no `repos` map) use the top-level `last_log`.
 */
function selectE2eRepoLogs(
  entries: readonly LogFileEntry[],
  e2eGates: StateFile["e2e_gates"],
): (LogFileEntry | undefined)[] {
  const findLog = (filename: string | undefined): LogFileEntry | undefined =>
    entries.find((entry) => entry.filename === filename);
  if (e2eGates.repos === undefined) {
    return [findLog(e2eGates.last_log)];
  }

  const repos = Object.entries(e2eGates.repos);
  const running = repos.filter(([, repo]) => repo.status === "running");
  const selected = running.length > 0 ? running : repos.filter(([, r]) => r.status === "failed");
  return selected.map(([alias, repo]) => {
    const repoKey = getE2eRepoKey(alias);
    return (
      findLog(repo.last_log) ?? mostRecent(entries.filter((entry) => entry.repoKey === repoKey))
    );
  });
}

/**
 * Picks the log(s) that `--follow` should stream when neither `--role` nor `--task` is given.
 *
 * - planning / planning_failed → latest planner log (planner.jsonl preferred over plan.log)
 * - any active task → each active task's latest log for its current stage (or its latest log, or daemon.log)
 * - any blocked task → each blocked task's latest log (or daemon.log)
 * - `e2e_gates` stage or failed E2E gates → running/failed repos' E2E logs, else the latest E2E or
 *   run-level gate log (or daemon.log)
 * - partial_failure → daemon.log
 * - otherwise → most recently modified log overall (daemon.log wins ties)
 */
export function selectFollowLogs(entries: LogFileEntry[], state: StateFile): LogFileEntry[] {
  if (entries.length === 0) {
    return [];
  }

  const taskOrder = Object.keys(state.tasks);
  const picked: LogFileEntry[] = [];
  const add = (entry: LogFileEntry | undefined): void => {
    if (entry !== undefined && !picked.some((existing) => existing.path === entry.path)) {
      picked.push(entry);
    }
  };
  const finish = (): LogFileEntry[] => sortLogEntries(picked, taskOrder);

  if (state.status === "planning" || state.status === "planning_failed") {
    const planners = entries.filter(
      (entry) => entry.role === "planner" && entry.taskId === undefined,
    );
    const planner = selectLatestPlannerLog(planners);
    if (planner !== undefined) {
      return [planner];
    }
    add(findDaemonLog(entries) ?? mostRecent(entries));
    return finish();
  }

  const activeTasks = Object.entries(state.tasks).filter(([, task]) =>
    ACTIVE_TASK_STATUSES.has(task.status),
  );
  if (activeTasks.length > 0) {
    for (const [taskId, task] of activeTasks) {
      const taskLogs = entries.filter((entry) => entry.taskId === taskId);
      const stageRole = STAGE_ROLE_FOR_TASK_STATUS[task.status];
      const stageLog =
        stageRole === undefined
          ? undefined
          : mostRecent(taskLogs.filter((entry) => entry.role === stageRole));
      if (stageLog !== undefined) {
        add(stageLog);
        continue;
      }
      add(mostRecent(taskLogs) ?? findDaemonLog(entries));
    }
    return finish();
  }

  const blockedTasks = Object.entries(state.tasks).filter(([, task]) => task.status === "blocked");
  if (blockedTasks.length > 0) {
    for (const [taskId] of blockedTasks) {
      const taskLogs = entries.filter((entry) => entry.taskId === taskId);
      add(mostRecent(taskLogs) ?? findDaemonLog(entries));
    }
    return finish();
  }

  if (state.stage === "e2e_gates" || state.e2e_gates.status === "failed") {
    for (const entry of selectE2eRepoLogs(entries, state.e2e_gates)) {
      add(entry);
    }
    if (picked.length === 0) {
      const e2eLogs = entries.filter(
        (entry) => entry.scope === "e2e" || (entry.role === "gate" && entry.taskId === undefined),
      );
      add(mostRecent(e2eLogs) ?? findDaemonLog(entries) ?? mostRecent(entries));
    }
    return finish();
  }

  if (state.status === "partial_failure") {
    add(findDaemonLog(entries) ?? mostRecent(entries));
    return finish();
  }

  add(mostRecent(entries));
  return finish();
}

// ============================================================================
// Formatting
// ============================================================================

function disambiguationSuffix(entry: LogFileEntry, allEntries: readonly LogFileEntry[]): string {
  const group = allEntries.filter(
    (other) => other.role === entry.role && other.taskId === entry.taskId,
  );
  if (!group.some((other) => other.path === entry.path)) {
    group.push(entry);
  }
  if (group.length <= 1) {
    return "";
  }

  const attempts = group.map((other) => other.attempt);
  const distinctAttempts =
    attempts.every((attempt) => attempt !== undefined) &&
    new Set(attempts).size === attempts.length;
  if (distinctAttempts && entry.attempt !== undefined) {
    return ` (attempt ${entry.attempt})`;
  }
  return ` (${entry.filename})`;
}

export interface FormatLogHeaderOptions {
  /** Model detected in the log's content; omit to render no model badge. */
  modelResult?: ActualModelResult;
  /** Configured model for this log's role, used to flag a mismatch. */
  requestedModel?: string;
}

function modelBadge(entry: LogFileEntry, options: FormatLogHeaderOptions | undefined): string {
  const result = options?.modelResult;
  if (entry.format !== "jsonl" || result === undefined || result.status === "not_applicable") {
    return "";
  }
  if (result.status === "no_model_response") {
    return " [no model response]";
  }
  const requested = options?.requestedModel?.trim();
  if (requested && requested !== result.model) {
    return ` [actual: ${result.model} != requested: ${requested}]`;
  }
  return ` [${result.model}]`;
}

/**
 * Header line printed above a log's contents, e.g. `=== builder: t1 ===`.
 * When `allEntries` contains other logs with the same (role, taskId), the header is
 * disambiguated with ` (attempt N)` (distinct attempts) or ` (<filename>)` otherwise.
 * `options.modelResult` adds a model badge to JSONL log headers.
 */
export function formatLogHeader(
  entry: LogFileEntry,
  allEntries?: LogFileEntry[],
  options?: FormatLogHeaderOptions,
): string {
  const label = entry.taskId !== undefined ? `${entry.role}: ${entry.taskId}` : entry.role;
  const suffix = allEntries !== undefined ? disambiguationSuffix(entry, allEntries) : "";
  return `=== ${label}${suffix}${modelBadge(entry, options)} ===`;
}

const SIZE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

/** Human-readable byte size: `0 B`, `512 B`, `1.2 KB`, `3.4 MB`. */
export function formatFileSize(bytes: number): string {
  let value = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  let unitIndex = 0;
  while (unitIndex < SIZE_UNITS.length - 1 && Number(value.toFixed(1)) >= 1024) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) {
    return `${Math.round(value)} B`;
  }
  return `${value.toFixed(1)} ${SIZE_UNITS[unitIndex]}`;
}

/** Column-aligned table of log files: ROLE, TASK, FORMAT, SIZE, MODIFIED, PATH. */
export function formatLogListTable(
  entries: LogFileEntry[],
  options: { timeZone?: string } = {},
): string {
  if (entries.length === 0) {
    return "No log files found.\n";
  }

  const header = ["ROLE", "TASK", "FORMAT", "SIZE", "MODIFIED", "PATH"];
  const rows = entries.map((entry) => [
    entry.role,
    entry.taskId ?? "-",
    entry.format,
    formatFileSize(entry.size),
    formatLocalTimestamp(entry.mtime.toISOString(), options.timeZone),
    entry.path,
  ]);
  const all = [header, ...rows];

  const lastColumn = header.length - 1;
  const widths = header.map((_, column) =>
    Math.max(...all.map((row) => (row[column] ?? "").length)),
  );

  const renderRow = (row: string[]): string =>
    row
      .map((cell, column) => (column === lastColumn ? cell : cell.padEnd(widths[column] ?? 0)))
      .join("  ")
      .trimEnd();

  return `${all.map(renderRow).join("\n")}\n`;
}

/** Absolute log paths, one per line (each terminated with `\n`); `""` when empty. */
export function formatLogPaths(entries: LogFileEntry[]): string {
  return entries.map((entry) => `${entry.path}\n`).join("");
}
