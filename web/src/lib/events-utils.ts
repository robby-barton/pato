/** Pure helpers that merge `GET /api/events` payloads into already fetched UI state. */
import type { SseLogAppendedEvent, UiLogEntry, UiRunSummary, UiTaskLogDetail } from "./types.ts";

/** Always relative, so the stream follows whatever host or proxy served the page. */
export function buildEventsUrl(runId?: string, discussionId?: string): string {
  const query = Object.entries({ runId, discussionId })
    .flatMap(([name, id]) => (id === undefined ? [] : [`${name}=${encodeURIComponent(id)}`]))
    .join("&");
  return query === "" ? "/api/events" : `/api/events?${query}`;
}

/** Null for a malformed frame. */
export function parseSseEventData<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Upserts a run by ID, keeping the API's newest-first order. */
export function mergeRunSummary(runs: UiRunSummary[], updated: UiRunSummary): UiRunSummary[] {
  return [...runs.filter((run) => run.id !== updated.id), updated].sort(
    (a, b) => b.started_at.localeCompare(a.started_at) || b.id.localeCompare(a.id),
  );
}

function reindex(entries: UiLogEntry[], start: number): UiLogEntry[] {
  return entries.map((entry, i) => ({ ...entry, index: start + i }));
}

/**
 * Appends live entries to a task's logs. A fetch may already cover some or all of an event:
 * the server numbers entries from the start of the file, so an entry with a known index and
 * text is a repeat.
 */
export function mergeLogAppended(
  logs: UiTaskLogDetail[],
  taskId: string,
  event: SseLogAppendedEvent,
): UiTaskLogDetail[] {
  if (event.task !== taskId) return logs;
  const { filename, role, attempt, format, size, mtime, truncated } = event;
  const existing = logs.find((log) => log.filename === filename);

  if (!existing) {
    const added: UiTaskLogDetail = {
      filename,
      task: taskId,
      role,
      attempt,
      format,
      size,
      mtime,
      actual_model: null,
      model_status: "no_model_response",
      entries: reindex(event.entries, 0),
    };
    return [...logs, added];
  }
  if (!truncated && size <= existing.size) return logs;

  // `partial` entries are a fetch's provisional rendering of unfinished output.
  const kept = truncated ? [] : existing.entries.filter((entry) => entry.type !== "partial");
  const known = new Set(kept.map((entry) => `${entry.index}:${entry.text}`));
  const fresh = event.entries.filter((entry) => !known.has(`${entry.index}:${entry.text}`));
  const entries = [...kept, ...reindex(fresh, (kept.at(-1)?.index ?? -1) + 1)];
  return logs.map((log) => (log === existing ? { ...log, size, mtime, entries } : log));
}
