/**
 * Read-only log listing and structured task log parsing for the `pato ui` HTTP API.
 * Absolute log paths stay internal: responses identify logs by filename only.
 */
import { readFileSync } from "node:fs";
import {
  discoverRunLogs,
  type FilterableLogRole,
  filterRunLogs,
  type LogFileEntry,
  type LogFormat,
  type LogRole,
  parseLogRole,
} from "../engine/logs-discovery.ts";
import {
  type ActualModelResult,
  createJsonlFormatter,
  extractActualModel,
} from "../engine/logs-format.ts";
import { assertSafeId, type ResolvedUiRun, resolveUiRun, UiApiError } from "./runs.ts";

export interface UiLogSummary {
  filename: string;
  task: string | null;
  role: LogRole;
  attempt: number | null;
  format: LogFormat;
  size: number;
  mtime: string;
  actual_model: string | null;
  model_status: ActualModelResult["status"];
  /** Set (with `repo_key`) only on final E2E gate and healing logs. */
  scope?: "e2e";
  repo_key?: string;
}

export interface UiLogEntry {
  index: number;
  type: string;
  timestamp: string | null;
  text: string;
}

export type UiTaskLogDetail = UiLogSummary & { task: string; entries: UiLogEntry[] };

export type UiE2eLogDetail = UiLogSummary & {
  task: null;
  scope: "e2e";
  repo_key: string;
  entries: UiLogEntry[];
};

export interface UiTaskLogsFilter {
  role?: string;
  attempt?: string;
}

function discoverUiLogs({ runDir, state, tasksFile }: ResolvedUiRun): LogFileEntry[] {
  const taskOrder = tasksFile?.tasks.map((t) => t.id) ?? Object.keys(state.tasks);
  return discoverRunLogs(runDir, { taskOrder });
}

/** Reads one discovered log; null when the file vanished after discovery. */
function readLog(entry: LogFileEntry): { summary: UiLogSummary; content: string } | null {
  let content: string;
  try {
    content = readFileSync(entry.path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const model = extractActualModel(content, entry.format);
  return {
    content,
    summary: {
      filename: entry.filename,
      task: entry.taskId ?? null,
      role: entry.role,
      attempt: entry.attempt ?? null,
      format: entry.format,
      size: entry.size,
      mtime: entry.mtime.toISOString(),
      actual_model: model.model,
      model_status: model.status,
      ...(entry.scope === "e2e" && { scope: entry.scope, repo_key: entry.repoKey }),
    },
  };
}

function toIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Event type and timestamp of one JSONL line; anything that is not an event is plain `text`. */
function describeLine(line: string): Pick<UiLogEntry, "type" | "timestamp"> {
  try {
    const event = JSON.parse(line);
    if (typeof event?.type === "string") {
      const timestamp = toIsoTimestamp(event.timestamp) ?? toIsoTimestamp(event.message?.timestamp);
      return { type: event.type, timestamp };
    }
  } catch {
    // Malformed or truncated JSON is shown by the formatter as plain text.
  }
  return { type: "text", timestamp: null };
}

/**
 * Stateful JSONL parser shared by full log reads and live tailing: feed complete lines in
 * order, then `flush()` once the log ends. Entry indexes count from the first line fed.
 */
export function createUiJsonlParser() {
  const formatter = createJsonlFormatter({ color: false });
  let index = 0;
  const toEntries = (type: string, timestamp: string | null, texts: string[]): UiLogEntry[] =>
    texts.map((text) => ({ index: index++, type, timestamp, text }));

  return {
    parseLine(line: string): UiLogEntry[] {
      const { type, timestamp } = describeLine(line);
      return toEntries(type, timestamp, formatter.formatLine(line));
    },
    flush: (): UiLogEntry[] => toEntries("partial", null, formatter.flush()),
  };
}

function parseEntries(content: string, format: LogFormat): UiLogEntry[] {
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();

  if (format === "text") {
    return lines.map((text, index) => ({ index, type: "text", timestamp: null, text }));
  }
  const parser = createUiJsonlParser();
  return [...lines.flatMap((line) => parser.parseLine(line)), ...parser.flush()];
}

export function listUiRunLogs(
  runsRoot: string,
  rawRunId: string,
): { run_id: string; logs: UiLogSummary[] } {
  const run = resolveUiRun(runsRoot, rawRunId);
  const logs = discoverUiLogs(run).flatMap((entry) => readLog(entry)?.summary ?? []);
  return { run_id: run.runId, logs };
}

/** One E2E log by filename; only names that discovery reports as E2E logs are ever opened. */
export function getUiE2eLog(
  runsRoot: string,
  rawRunId: string,
  rawFilename: string,
): { run_id: string; log: UiE2eLogDetail } {
  const run = resolveUiRun(runsRoot, rawRunId);
  const filename = assertSafeId(rawFilename, "log filename");
  const entry = discoverUiLogs(run).find((e) => e.scope === "e2e" && e.filename === filename);
  const log = entry && readLog(entry);
  if (!log) {
    throw new UiApiError(404, "LOG_NOT_FOUND", `E2E log "${filename}" not found in run`);
  }
  const entries = parseEntries(log.content, entry.format);
  return {
    run_id: run.runId,
    log: { ...log.summary, task: null, scope: "e2e", repo_key: entry.repoKey!, entries },
  };
}

function parseRoleFilter(raw: string): FilterableLogRole {
  try {
    return parseLogRole(raw);
  } catch (err) {
    throw new UiApiError(400, "INVALID_ROLE", (err as Error).message);
  }
}

export function getUiTaskLogs(
  runsRoot: string,
  rawRunId: string,
  rawTaskId: string,
  filter: UiTaskLogsFilter = {},
): { run_id: string; task: string; logs: UiTaskLogDetail[] } {
  const run = resolveUiRun(runsRoot, rawRunId);
  const taskId = assertSafeId(rawTaskId, "task ID");
  const known =
    Object.hasOwn(run.state.tasks, taskId) || run.tasksFile?.tasks.some((t) => t.id === taskId);
  if (!known) {
    throw new UiApiError(404, "TASK_NOT_FOUND", `Task "${taskId}" not found in run`);
  }
  const role = filter.role === undefined ? undefined : parseRoleFilter(filter.role);
  if (filter.attempt !== undefined && !/^[1-9]\d*$/.test(filter.attempt)) {
    throw new UiApiError(400, "INVALID_ATTEMPT", "Attempt must be a positive integer");
  }
  const attempt = filter.attempt === undefined ? undefined : Number(filter.attempt);

  const logs = filterRunLogs(discoverUiLogs(run), { taskId, role })
    .filter((entry) => attempt === undefined || entry.attempt === attempt)
    .flatMap((entry): UiTaskLogDetail | [] => {
      const log = readLog(entry);
      if (!log) return [];
      return { ...log.summary, task: taskId, entries: parseEntries(log.content, entry.format) };
    });
  return { run_id: run.runId, task: taskId, logs };
}
