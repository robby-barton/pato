/**
 * Server-Sent Events for `pato ui`: watches the runs directory and tails `.jsonl` logs.
 * Only directories are watched, so atomic write-and-rename updates keep being reported.
 * The same watching drives the push notifications sent on run state transitions.
 * Streams also forward the discussion events emitted on an in-memory hub.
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
import type { PushNotificationPayload } from "./push.ts";
import {
  assertSafeId,
  getUiRunSummary,
  listUiRuns,
  resolveUiRun,
  UiApiError,
  type UiDisplayStatus,
  type UiRunSummary,
} from "./runs.ts";

export type DiscussionSseEventName =
  | "discussion.updated"
  | "discussion.delta"
  | "discussion.tool"
  | "discussion.done"
  | "discussion.error";

export interface DiscussionSsePayload {
  discussionId: string;
  /** Set for run-scoped discussions, so that `?runId=` streams receive them. */
  runId?: string;
  [key: string]: unknown;
}

type DiscussionListener = (event: DiscussionSseEventName, data: DiscussionSsePayload) => void;

export interface UiEventHub {
  emit: DiscussionListener;
  /** Returns a function that removes the listener. */
  subscribe(listener: DiscussionListener): () => void;
}

/** Fans discussion events out to the connected streams; nothing is buffered or replayed. */
export function createUiEventHub(): UiEventHub {
  const listeners = new Set<DiscussionListener>();
  return {
    emit(event, data) {
      for (const listener of listeners) {
        try {
          listener(event, data);
        } catch {
          // A closing stream must not keep the other clients from receiving the event.
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface UiEventsOptions {
  heartbeatMs?: number;
  debounceMs?: number;
  /** Aborting ends the stream (used on server shutdown). */
  signal?: AbortSignal;
  /** Source of discussion events. */
  hub?: UiEventHub;
  /** Limits the forwarded discussion events to this discussion. */
  discussionId?: string;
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

/** A run's `state.json` content; `""` when it is not written yet, unreadable, or gone. */
function readState(runsRoot: string, dirName: string): string {
  try {
    return readFileSync(join(runsRoot, dirName, "state.json"), "utf-8");
  } catch {
    return "";
  }
}

/** Directory watchers whose events are debounced into a single `onChange`. */
function createDirWatchers(debounceMs: number, onChange: () => void) {
  const watchers = new Map<string, FSWatcher>();
  let debounce: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const schedule = (): void => {
    if (closed || debounce !== undefined) return;
    debounce = setTimeout(() => {
      debounce = undefined;
      onChange();
    }, debounceMs);
  };

  return {
    /** Watches `dir` if it exists, recording it in `active`. */
    watchDir(active: Set<string>, dir: string, isRelevant: (filename: string) => boolean): void {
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
    },
    /** Closes the watchers of directories not in `active`. */
    retain(active: Set<string>): void {
      for (const [dir, watcher] of watchers) {
        if (active.has(dir)) continue;
        watcher.close();
        watchers.delete(dir);
      }
    },
    close(): void {
      closed = true;
      clearTimeout(debounce);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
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
 * run's state plus the entries appended to its `.jsonl` logs. Discussion events are limited to
 * `options.discussionId` when set, else to the followed run's, else all are forwarded.
 */
export function createUiEventsResponse(
  runsRoot: string,
  rawRunId: string | undefined,
  options: UiEventsOptions = {},
): Response {
  const { heartbeatMs = 15_000, debounceMs = 50, signal, hub, discussionId } = options;
  const target = rawRunId === undefined ? null : resolveTarget(runsRoot, rawRunId);
  if (discussionId !== undefined) assertSafeId(discussionId, "discussion ID");

  const watchers = createDirWatchers(debounceMs, () => sync(false));
  /** Run directory name → last seen `state.json` content (`""` when unreadable). */
  const states = new Map<string, string>();
  /** Log filename → cursor; only used when following a single run. */
  const cursors = new Map<string, LogCursor>();
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;

  const write = (frame: string): void => controller.enqueue(encoder.encode(frame));
  const send = (event: string, data: unknown): void =>
    write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  const forward = (event: DiscussionSseEventName, data: DiscussionSsePayload): void => {
    if (discussionId !== undefined) {
      if (data.discussionId !== discussionId) return;
    } else if (target && data.runId !== target.runId) return;
    send(event, data);
  };

  const syncState = (dirName: string, seeding: boolean): void => {
    const content = readState(runsRoot, dirName);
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
    watchers.watchDir(active, isDirectory(runsRoot) ? runsRoot : dirname(runsRoot), () => true);

    const dirNames = (target ? [target.dirName] : listDir(runsRoot)).filter((name) =>
      isDirectory(join(runsRoot, name)),
    );
    for (const dirName of dirNames) {
      const runDir = join(runsRoot, dirName);
      watchers.watchDir(active, runDir, (name) => name === "state.json" || name === "logs");
      syncState(dirName, seeding);
      if (!target) continue;
      const logsDir = join(runDir, "logs");
      watchers.watchDir(active, logsDir, (name) => name.endsWith(".jsonl"));
      for (const filename of listDir(logsDir)) tailLog(logsDir, filename, seeding);
    }

    for (const dirName of states.keys()) {
      if (dirNames.includes(dirName)) continue;
      states.delete(dirName);
      cursors.clear();
      if (!target) send("runs_changed", { run_id: dirName });
    }
    watchers.retain(active);
  };

  const teardown = (): void => {
    clearInterval(heartbeat);
    unsubscribe?.();
    watchers.close();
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
      unsubscribe = hub?.subscribe(forward);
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

export type PushAttentionStatus = "awaiting_approval" | "ready_to_merge" | "failed";

const ATTENTION_TITLES: Record<PushAttentionStatus, string> = {
  awaiting_approval: "Plan ready for review",
  ready_to_merge: "Run ready to merge",
  failed: "Run failed",
};

/** Keeps a long one-line spec from exceeding the push services' payload limit. */
const MAX_GOAL_LENGTH = 140;

/** The kind of attention a run in this status needs, or `null` when it needs none. */
export function classifyAttentionStatus(
  displayStatus: UiDisplayStatus,
): PushAttentionStatus | null {
  switch (displayStatus) {
    case "awaiting_approval":
      return "awaiting_approval";
    // A merged run has the display status `merged`, so `completed` is still unmerged.
    case "completed":
      return "ready_to_merge";
    case "planning_failed":
    case "partial_failure":
      return "failed";
    default:
      return null;
  }
}

export function buildRunNotificationPayload(
  run: UiRunSummary,
  attention: PushAttentionStatus,
): PushNotificationPayload {
  let goal = run.goal && run.goal !== "-" ? run.goal : run.short_id || run.id;
  if (goal.length > MAX_GOAL_LENGTH) goal = `${goal.slice(0, MAX_GOAL_LENGTH - 1)}…`;
  return {
    title: ATTENTION_TITLES[attention],
    body: run.repo_label === "-" ? goal : `${run.repo_label}: ${goal}`,
    tag: `pato-run-${run.id}-${attention}`,
    url: `/#/runs/${encodeURIComponent(run.id)}`,
  };
}

/** Remembers each run's status so that only transitions produce a notification. */
export function createRunTransitionTracker() {
  const statuses = new Map<string, UiDisplayStatus>();
  return {
    seed(runs: UiRunSummary[]): void {
      for (const run of runs) statuses.set(run.id, run.display_status);
    },
    observe(run: UiRunSummary): PushNotificationPayload | null {
      const previous = statuses.get(run.id);
      statuses.set(run.id, run.display_status);
      const attention = classifyAttentionStatus(run.display_status);
      if (!attention || (previous && classifyAttentionStatus(previous) === attention)) return null;
      return buildRunNotificationPayload(run, attention);
    },
    remove(runId: string): void {
      statuses.delete(runId);
    },
  };
}

/**
 * Calls `onNotify` when a run transitions into needing attention. Runs already on disk are
 * recorded without notifying. Returns a function that stops watching.
 */
export function startUiRunNotificationWatcher(
  runsRoot: string,
  onNotify: (payload: PushNotificationPayload) => unknown,
  options: { debounceMs?: number; signal?: AbortSignal } = {},
): () => void {
  const { debounceMs = 50, signal } = options;
  if (signal?.aborted) return () => {};
  const tracker = createRunTransitionTracker();
  /** Run directory name → last seen `state.json` content. */
  const states = new Map<string, string>();
  const watchers = createDirWatchers(debounceMs, () => sync(false));

  const syncState = (dirName: string, seeding: boolean): void => {
    const content = readState(runsRoot, dirName);
    if (states.get(dirName) === content) return;
    states.set(dirName, content);
    if (seeding) return;
    try {
      const payload = tracker.observe(getUiRunSummary(runsRoot, dirName));
      if (!payload) return;
      void Promise.resolve(payload)
        .then(onNotify)
        .catch((err) => console.error(`Run notification failed: ${err}`));
    } catch {
      // A missing or half-written state.json is observed once it parses.
    }
  };

  const sync = (seeding: boolean): void => {
    const active = new Set<string>();
    watchers.watchDir(active, isDirectory(runsRoot) ? runsRoot : dirname(runsRoot), () => true);
    const dirNames = listDir(runsRoot).filter((name) => isDirectory(join(runsRoot, name)));
    for (const dirName of dirNames) {
      watchers.watchDir(active, join(runsRoot, dirName), (name) => name === "state.json");
      syncState(dirName, seeding);
    }
    for (const dirName of states.keys()) {
      if (dirNames.includes(dirName)) continue;
      states.delete(dirName);
      tracker.remove(dirName);
    }
    watchers.retain(active);
  };

  const stop = (): void => {
    signal?.removeEventListener("abort", stop);
    watchers.close();
  };
  signal?.addEventListener("abort", stop);
  sync(true);
  try {
    tracker.seed(listUiRuns(runsRoot));
  } catch {
    // An unreadable runs directory has nothing to seed.
  }
  return stop;
}
