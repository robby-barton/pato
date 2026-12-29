/**
 * Real-time log streaming for `pato logs --follow`.
 *
 * Tracks each followed log file with a byte cursor, buffers any partially written trailing line
 * until its newline arrives, and formats complete lines incrementally. Streaming stops once the
 * target task/run reaches a finished state, or immediately when the abort signal fires (SIGINT).
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { type StateFile, StateFileSchema } from "../schemas.ts";
import {
  discoverRunLogs,
  type FilterableLogRole,
  filterRunLogs,
  formatLogHeader,
  type LogFileEntry,
  selectFollowLogs,
} from "./logs-discovery.ts";
import { createJsonlFormatter, type JsonlFormatter, styleLogHeader } from "./logs-format.ts";

const DEFAULT_POLL_INTERVAL_MS = 150;

/** Upper bound on bytes read per syscall, so large logs stream in bounded memory. */
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Error codes that describe a moment-in-time condition (file replaced, state mid-write, resource
 * briefly unavailable). They are retried on the next poll. Any other error (EACCES, EISDIR, EIO,
 * ...) is permanent and is surfaced to the caller.
 */
const TRANSIENT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EAGAIN",
  "EBUSY",
  "EINTR",
  "EMFILE",
  "ENFILE",
]);

/** Run statuses that never change again. */
const TERMINAL_RUN_STATUSES: ReadonlySet<StateFile["status"]> = new Set([
  "completed",
  "aborted",
  "planning_failed",
]);

export interface FollowTargetOptions {
  role?: FilterableLogRole;
  taskId?: string;
  isPidAlive: (pid: number | null) => boolean;
}

/**
 * Whether `pato logs --follow` has nothing more to stream for its target.
 *
 * - `taskId` set: the task is `merged` or `blocked`, or the whole run is finished.
 * - `role: "planner"`: planning is over (any status other than `planning`).
 * - otherwise: the whole run is finished.
 *
 * The run is finished when it is terminal, when a `partial_failure` run has no live process, or
 * when an `awaiting_approval` run has no live process (it is paused and will not progress).
 */
export function isFollowTargetFinished(state: StateFile, options: FollowTargetOptions): boolean {
  if (options.taskId !== undefined) {
    const taskStatus = state.tasks[options.taskId]?.status;
    if (taskStatus === "merged" || taskStatus === "blocked") {
      return true;
    }
    return isRunFinished(state, options.isPidAlive);
  }
  if (options.role === "planner") {
    return state.status !== "planning";
  }
  return isRunFinished(state, options.isPidAlive);
}

function isRunFinished(state: StateFile, isPidAlive: (pid: number | null) => boolean): boolean {
  if (TERMINAL_RUN_STATUSES.has(state.status)) {
    return true;
  }
  if (state.status === "partial_failure") {
    return !isPidAlive(state.pid);
  }
  if (state.status === "awaiting_approval") {
    return state.pid === null || !isPidAlive(state.pid);
  }
  return false;
}

export interface FollowLogsOptions {
  runDir: string;
  statePath: string;
  role?: FilterableLogRole;
  taskId?: string;
  /** Emit file contents unmodified: no headers, no pretty-printing, no ANSI. */
  raw?: boolean;
  verbose?: boolean;
  color?: boolean;
  /** Initially show only the last N entries (pretty JSONL) or lines (raw / plain text). */
  tail?: number;
  timeZone?: string;
  taskOrder?: string[];
  /**
   * Receives output text in order. Calls end with a newline, except that in raw mode a file's
   * final unterminated line is passed through exactly as it is written.
   */
  stdout: (text: string) => void;
  /** Aborting stops streaming immediately (used for SIGINT), after flushing buffered output. */
  signal?: AbortSignal;
  pollIntervalMs?: number;
  isPidAlive?: (pid: number | null) => boolean;
}

/** Byte cursor for one followed log file. */
interface FollowCursor {
  entry: LogFileEntry;
  /** Bytes of the file consumed so far. */
  byteOffset: number;
  /** Decoded text of the trailing line that has no `\n` yet. */
  pendingLine: string;
  /** Keeps multi-byte UTF-8 sequences split across reads intact. */
  decoder: TextDecoder;
  /** Pretty JSONL formatter; null for raw output and plain-text logs. */
  formatter: JsonlFormatter | null;
}

/**
 * Receives one output item. `complete` is false only for a raw file's unterminated final line,
 * which is written without a trailing newline.
 */
type ItemSink = (text: string, complete: boolean) => void;

interface OutputItem {
  text: string;
  complete: boolean;
}

function defaultIsPidAlive(pid: number | null): boolean {
  if (pid === null || !Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** True for errors that describe a moment-in-time condition and should be retried. */
function isTransientFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && TRANSIENT_ERROR_CODES.has(code);
}

/**
 * Reads and validates state.json. Returns null when the file is missing or mid-write, so the
 * caller keeps its previous snapshot. Permanent read errors (e.g. EACCES) are thrown.
 */
function readStateSafely(statePath: string): StateFile | null {
  let text: string;
  try {
    text = readFileSync(statePath, "utf-8");
  } catch (error) {
    if (isTransientFsError(error)) {
      return null;
    }
    throw error;
  }
  try {
    return StateFileSchema.parse(JSON.parse(text));
  } catch {
    // Partially written or otherwise not yet a valid state document.
    return null;
  }
}

/** Which log files to follow. Without a filter, the run's current/failed logs are chosen. */
function selectTargets(
  entries: LogFileEntry[],
  state: StateFile | null,
  role: FilterableLogRole | undefined,
  taskId: string | undefined,
): LogFileEntry[] {
  if (role !== undefined || taskId !== undefined) {
    return filterRunLogs(entries, { role, taskId });
  }
  if (state !== null) {
    return selectFollowLogs(entries, state);
  }
  // State is unavailable (missing or mid-write): fall back to the most recently modified log.
  let newest: LogFileEntry | undefined;
  for (const entry of entries) {
    if (newest === undefined || entry.mtimeMs > newest.mtimeMs) {
      newest = entry;
    }
  }
  return newest === undefined ? [] : [newest];
}

/** Size of the file, or null when it is missing right now (removed or being replaced). */
function statSizeOrNull(path: string): number | null {
  try {
    return statSync(path).size;
  } catch (error) {
    if (isTransientFsError(error)) {
      return null;
    }
    throw error;
  }
}

/** Waits `ms`, or returns as soon as `signal` aborts. Leaves no timer or listener behind. */
function waitForPoll(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve();
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Keeps only the last `limit` output items, so a tail-limited pass stays bounded in memory. */
function createTailBuffer(limit: number): {
  push(text: string, complete: boolean): void;
  values(): OutputItem[];
} {
  let items: OutputItem[] = [];
  return {
    push(text, complete) {
      items.push({ text, complete });
      if (items.length > Math.max(limit, 1) * 2) {
        items = items.slice(items.length - limit);
      }
    },
    values() {
      return limit <= 0 ? [] : items.slice(Math.max(0, items.length - limit));
    },
  };
}

function normalizeTail(tail: number | undefined): number | undefined {
  return tail !== undefined && Number.isFinite(tail) ? Math.max(0, Math.floor(tail)) : undefined;
}

/**
 * Streams a run's logs (or a filtered subset) to `stdout` until the target finishes or `signal`
 * aborts.
 *
 * The first pass prints the existing contents (honouring `tail`) and returns immediately when the
 * target is already finished or the signal is already aborted. Afterwards, every `pollIntervalMs`
 * it picks up newly appended bytes, discovers newly created log files, and performs one final
 * drain once the target has finished. Aborting also performs that final drain before returning.
 *
 * Transient filesystem conditions (missing or mid-write files) are retried on the next poll.
 * Permanent errors (e.g. EACCES) reject the returned promise.
 */
export async function followRunLogs(options: FollowLogsOptions): Promise<void> {
  const { runDir, statePath, role, taskId, signal, stdout } = options;
  const raw = options.raw === true;
  const color = options.color === true;
  const pollIntervalMs = Math.max(0, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const tail = normalizeTail(options.tail);

  const cursors: FollowCursor[] = [];
  const followedPaths = new Set<string>();
  let state: StateFile | null = readStateSafely(statePath);
  let entries: LogFileEntry[] = [];
  let wroteOutput = false;
  /** The cursor whose output was written most recently; a header is printed when it changes. */
  let currentSource: FollowCursor | null = null;

  const createFormatter = (entry: LogFileEntry): JsonlFormatter | null =>
    !raw && entry.format === "jsonl"
      ? createJsonlFormatter({
          verbose: options.verbose === true,
          color,
          timeZone: options.timeZone,
        })
      : null;

  const isFinished = (): boolean =>
    state !== null && isFollowTargetFinished(state, { role, taskId, isPidAlive });

  const refreshEntries = (): void => {
    try {
      entries = discoverRunLogs(runDir, { taskOrder: options.taskOrder });
    } catch (error) {
      // Transient filesystem error: keep the previous listing and retry on the next poll.
      if (!isTransientFsError(error)) {
        throw error;
      }
    }
  };

  /** Starts following every target that is not yet tracked; returns the newly added cursors. */
  const openNewTargets = (): FollowCursor[] => {
    const added: FollowCursor[] = [];
    for (const entry of selectTargets(entries, state, role, taskId)) {
      if (followedPaths.has(entry.path)) {
        continue;
      }
      followedPaths.add(entry.path);
      const cursor: FollowCursor = {
        entry,
        byteOffset: 0,
        pendingLine: "",
        decoder: new TextDecoder("utf-8", { ignoreBOM: true }),
        formatter: createFormatter(entry),
      };
      cursors.push(cursor);
      added.push(cursor);
    }
    return added;
  };

  const writeText = (text: string): void => {
    stdout(text);
    wroteOutput = true;
  };

  /** Makes `cursor` the output source, printing its header when the source changes. */
  const activate = (cursor: FollowCursor): void => {
    if (currentSource === cursor) {
      return;
    }
    currentSource = cursor;
    if (!raw) {
      const header = styleLogHeader(formatLogHeader(cursor.entry, entries), color);
      writeText(`${wroteOutput ? "\n" : ""}${header}\n`);
    }
  };

  const emit = (cursor: FollowCursor, text: string, complete: boolean): void => {
    activate(cursor);
    writeText(raw && !complete ? text : `${text}\n`);
  };

  const sinkFor =
    (cursor: FollowCursor): ItemSink =>
    (text, complete) =>
      emit(cursor, text, complete);

  /** Renders one complete source line into zero or more output items. */
  const renderLine = (cursor: FollowCursor, line: string, sink: ItemSink): void => {
    if (cursor.formatter === null) {
      sink(line, true);
      return;
    }
    for (const entry of cursor.formatter.formatLine(line)) {
      sink(entry, true);
    }
  };

  /** Appends decoded text: complete lines are rendered, the trailing fragment stays buffered. */
  const consumeText = (cursor: FollowCursor, text: string, sink: ItemSink): void => {
    const segments = (cursor.pendingLine + text).split("\n");
    cursor.pendingLine = segments.pop() ?? "";
    for (const line of segments) {
      renderLine(cursor, line, sink);
    }
  };

  const resetCursor = (cursor: FollowCursor): void => {
    cursor.byteOffset = 0;
    cursor.pendingLine = "";
    cursor.decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    cursor.formatter = createFormatter(cursor.entry);
  };

  /** Reads bytes `[byteOffset, end)` in bounded chunks. A transient failure stops early and is retried. */
  const readAppended = (cursor: FollowCursor, end: number, sink: ItemSink): void => {
    let fd: number | null = null;
    try {
      fd = openSync(cursor.entry.path, "r");
      const buffer = Buffer.alloc(READ_CHUNK_BYTES);
      while (cursor.byteOffset < end) {
        const want = Math.min(READ_CHUNK_BYTES, end - cursor.byteOffset);
        const read = readSync(fd, buffer, 0, want, cursor.byteOffset);
        if (read === 0) {
          break;
        }
        cursor.byteOffset += read;
        consumeText(
          cursor,
          cursor.decoder.decode(buffer.subarray(0, read), { stream: true }),
          sink,
        );
      }
    } catch (error) {
      if (!isTransientFsError(error)) {
        throw error;
      }
    } finally {
      if (fd !== null) {
        closeSync(fd);
      }
    }
  };

  /**
   * Emits the output produced by bytes appended since the last call. When `finish` is true, the
   * buffered partial line and any formatter state are flushed as well.
   */
  const drainCursor = (cursor: FollowCursor, finish: boolean, sink: ItemSink): void => {
    const size = statSizeOrNull(cursor.entry.path);
    if (size !== null) {
      if (size < cursor.byteOffset) {
        // File was truncated or replaced: start over.
        resetCursor(cursor);
      }
      if (size > cursor.byteOffset) {
        readAppended(cursor, size, sink);
      }
    }

    if (!finish) {
      return;
    }
    consumeText(cursor, cursor.decoder.decode(), sink);
    if (cursor.pendingLine.length > 0) {
      const line = cursor.pendingLine;
      cursor.pendingLine = "";
      if (cursor.formatter === null) {
        // Raw or plain text: the line was never terminated, so it is emitted exactly as written.
        sink(line, false);
      } else {
        renderLine(cursor, line, sink);
      }
    }
    if (cursor.formatter !== null) {
      for (const entry of cursor.formatter.flush()) {
        sink(entry, true);
      }
    }
  };

  /** Flushes every tracked file, used when the follow ends because it was aborted. */
  const finalizeAll = (): void => {
    for (const cursor of cursors) {
      drainCursor(cursor, true, sinkFor(cursor));
    }
  };

  // ---- Initial pass -------------------------------------------------------
  refreshEntries();
  // An aborted signal stops right after this pass, so it must flush here too.
  const stopAfterInitialPass = isFinished() || signal?.aborted === true;
  for (const cursor of openNewTargets()) {
    activate(cursor);
    if (tail === undefined) {
      drainCursor(cursor, stopAfterInitialPass, sinkFor(cursor));
      continue;
    }
    const window = createTailBuffer(tail);
    drainCursor(cursor, stopAfterInitialPass, (text, complete) => window.push(text, complete));
    for (const item of window.values()) {
      emit(cursor, item.text, item.complete);
    }
  }
  if (stopAfterInitialPass) {
    return;
  }

  // ---- Polling loop -------------------------------------------------------
  for (;;) {
    await waitForPoll(pollIntervalMs, signal);
    if (signal?.aborted) {
      finalizeAll();
      return;
    }

    const fresh = readStateSafely(statePath);
    if (fresh !== null) {
      state = fresh;
    }
    refreshEntries();
    const finished = isFinished();

    for (const cursor of cursors.slice()) {
      drainCursor(cursor, finished, sinkFor(cursor));
    }
    for (const cursor of openNewTargets()) {
      activate(cursor);
      drainCursor(cursor, finished, sinkFor(cursor));
    }

    if (finished) {
      return;
    }
  }
}
