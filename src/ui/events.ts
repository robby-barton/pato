/**
 * Server-Sent Events for `pato ui`: watches the runs directory and tails `.jsonl` logs.
 * Only directories are watched, so atomic write-and-rename updates keep being reported.
 */
import {
  closeSync,
  type FSWatcher,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  watch,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseLogFilename } from "../engine/logs-discovery.ts";
import { createUiJsonlParser } from "./logs.ts";
import { assertSafeId, getUiRunSummary, resolveUiRun, UiApiError } from "./runs.ts";

export interface UiEventsOptions {
  heartbeatMs?: number;
  debounceMs?: number;
  /** Aborting ends the stream (used on server shutdown). */
  signal?: AbortSignal;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Byte cursor for one tailed `.jsonl` log. */
interface LogCursor {
  byteOffset: number;
  /** Decoded text of the trailing line that has no `\n` yet. */
  pendingLine: string;
  /** Keeps multi-byte UTF-8 sequences split across reads intact. */
  decoder: TextDecoder;
  parser: ReturnType<typeof createUiJsonlParser>;
  /** The file shrank and no entries have been sent since. */
  truncated: boolean;
}

function createCursor(truncated: boolean): LogCursor {
  return {
    byteOffset: 0,
    pendingLine: "",
    decoder: new TextDecoder(),
    parser: createUiJsonlParser(),
    truncated,
  };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Entry names of a directory; empty when it is missing or unreadable. */
function listDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function readBytes(path: string, start: number, end: number): Uint8Array {
  const buffer = new Uint8Array(end - start);
  const fd = openSync(path, "r");
  try {
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start));
  } finally {
    closeSync(fd);
  }
}

/** The run a `?runId=` stream follows; a run that does not exist yet is awaited by name. */
function resolveTarget(runsRoot: string, rawRunId: string): { runId: string; dirName: string } {
  assertSafeId(rawRunId, "run ID");
  if (!RUN_ID_PATTERN.test(rawRunId)) throw new UiApiError(400, "INVALID_ID", "Invalid run ID");
  try {
    return resolveUiRun(runsRoot, rawRunId);
  } catch (err) {
    if (!(err instanceof UiApiError) || err.status !== 404) throw err;
    return { runId: rawRunId, dirName: rawRunId };
  }
}

/**
 * Streams run updates. Without `rawRunId` every run's state is reported; with it, only that
 * run's state plus the entries appended to its `.jsonl` logs.
 */
export function createUiEventsResponse(
  runsRoot: string,
  rawRunId: string | undefined,
  options: UiEventsOptions = {},
): Response {
  const { heartbeatMs = 15_000, debounceMs = 50, signal } = options;
  const target = rawRunId === undefined ? null : resolveTarget(runsRoot, rawRunId);

  const watchers = new Map<string, FSWatcher>();
  /** Run directory name → last seen `state.json` content (`""` when unreadable). */
  const states = new Map<string, string>();
  /** Log filename → cursor; only used when following a single run. */
  const cursors = new Map<string, LogCursor>();
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const write = (frame: string): void => controller.enqueue(encoder.encode(frame));
  const send = (event: string, data: unknown): void =>
    write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const schedule = (): void => {
    if (closed || debounce !== undefined) return;
    debounce = setTimeout(() => {
      debounce = undefined;
      sync(false);
    }, debounceMs);
  };

  /** Watches `dir` if it exists, recording it in `active`. */
  const watchDir = (
    active: Set<string>,
    dir: string,
    isRelevant: (filename: string) => boolean,
  ): void => {
    if (!isDirectory(dir)) return;
    active.add(dir);
    if (watchers.has(dir)) return;
    try {
      const watcher = watch(dir, (_event, filename) => {
        if (!filename || isRelevant(filename)) schedule();
      });
      // The directory may be removed while watched; the parent's watcher reports that.
      watcher.on("error", () => {});
      watchers.set(dir, watcher);
    } catch {
      // Removed since the check above.
    }
  };

  const syncState = (dirName: string, seeding: boolean): void => {
    let content = "";
    try {
      content = readFileSync(join(runsRoot, dirName, "state.json"), "utf-8");
    } catch {
      // Not written yet, or vanished.
    }
    if (states.get(dirName) === content) return;
    states.set(dirName, content);
    if (seeding) return;
    try {
      const run = getUiRunSummary(runsRoot, dirName);
      send("run_updated", { run_id: run.id, run });
    } catch {
      // A missing or half-written state.json is reported once it parses.
    }
    if (!target) send("runs_changed", { run_id: dirName });
  };

  /** Sends the complete lines appended to a log; `seeding` only advances the cursor. */
  const tailLog = (logsDir: string, filename: string, seeding: boolean): void => {
    const log = parseLogFilename(filename);
    if (!target || log?.format !== "jsonl") return;
    const path = join(logsDir, filename);
    try {
      const { size, mtime } = statSync(path);
      let cursor = cursors.get(filename);
      if (!cursor || size < cursor.byteOffset) {
        cursor = createCursor(cursor !== undefined);
        cursors.set(filename, cursor);
      }
      if (size === cursor.byteOffset) return;
      const chunk = readBytes(path, cursor.byteOffset, size);
      cursor.byteOffset += chunk.length;
      const text = cursor.pendingLine + cursor.decoder.decode(chunk, { stream: true });
      const lines = text.split("\n");
      cursor.pendingLine = lines.pop()!;
      const { parser } = cursor;
      const entries = lines.flatMap((line) => parser.parseLine(line.replace(/\r$/, "")));
      if (seeding || entries.length === 0) return;
      send("log_appended", {
        run_id: target.runId,
        filename,
        task: log.taskId ?? null,
        role: log.role,
        attempt: log.attempt ?? null,
        format: log.format,
        size,
        offset: cursor.byteOffset,
        mtime: mtime.toISOString(),
        truncated: cursor.truncated,
        entries,
      });
      cursor.truncated = false;
    } catch {
      // Vanished or mid-write; the next event retries.
    }
  };

  /** Re-reads what is watched. Watchers attach before reading so no change is missed. */
  const sync = (seeding: boolean): void => {
    const active = new Set<string>();
    // Until the runs directory exists, watch its parent for it to appear.
    watchDir(active, isDirectory(runsRoot) ? runsRoot : dirname(runsRoot), () => true);

    const dirNames = (target ? [target.dirName] : listDir(runsRoot)).filter((name) =>
      isDirectory(join(runsRoot, name)),
    );
    for (const dirName of dirNames) {
      const runDir = join(runsRoot, dirName);
      watchDir(active, runDir, (name) => name === "state.json" || name === "logs");
      syncState(dirName, seeding);
      if (!target) continue;
      const logsDir = join(runDir, "logs");
      watchDir(active, logsDir, (name) => name.endsWith(".jsonl"));
      for (const filename of listDir(logsDir)) tailLog(logsDir, filename, seeding);
    }

    for (const dirName of states.keys()) {
      if (dirNames.includes(dirName)) continue;
      states.delete(dirName);
      cursors.clear();
      if (!target) send("runs_changed", { run_id: dirName });
    }
    for (const [dir, watcher] of watchers) {
      if (active.has(dir)) continue;
      watcher.close();
      watchers.delete(dir);
    }
  };

  const teardown = (): void => {
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(debounce);
    for (const watcher of watchers.values()) watcher.close();
    watchers.clear();
    signal?.removeEventListener("abort", abort);
  };
  const abort = (): void => {
    teardown();
    controller.close();
  };

  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort);
      sync(true);
      send("connected", { run_id: target?.runId ?? null, timestamp: new Date().toISOString() });
      heartbeat = setInterval(() => write(": ping\n\n"), heartbeatMs);
    },
    cancel: teardown,
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}
