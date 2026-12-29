/** Typed `GET` wrappers for the read-only `pato ui` API. */
import type {
  FilterableLogRole,
  HealthResponse,
  RunDiffResponse,
  RunLogsResponse,
  RunsListResponse,
  TaskLogsResponse,
  UiRunDetail,
} from "./types.ts";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export interface TaskLogsFilter {
  role?: FilterableLogRole;
  attempt?: number;
}

async function requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { signal });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    const message =
      typeof body?.error === "string" ? body.error : `Request failed with status ${res.status}`;
    throw new ApiError(res.status, message);
  }
  return (await res.json()) as T;
}

function runPath(runId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}`;
}

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return requestJson("/api/health", signal);
}

export function fetchRuns(signal?: AbortSignal): Promise<RunsListResponse> {
  return requestJson("/api/runs", signal);
}

export function fetchRunDetail(runId: string, signal?: AbortSignal): Promise<UiRunDetail> {
  return requestJson(runPath(runId), signal);
}

export function fetchRunDiff(
  runId: string,
  repo?: string,
  signal?: AbortSignal,
): Promise<RunDiffResponse> {
  const suffix = repo === undefined ? "" : `?${new URLSearchParams({ repo })}`;
  return requestJson(`${runPath(runId)}/diff${suffix}`, signal);
}

export function fetchRunLogs(runId: string, signal?: AbortSignal): Promise<RunLogsResponse> {
  return requestJson(`${runPath(runId)}/logs`, signal);
}

export function fetchTaskLogs(
  runId: string,
  taskId: string,
  filter: TaskLogsFilter = {},
  signal?: AbortSignal,
): Promise<TaskLogsResponse> {
  const query = new URLSearchParams();
  if (filter.role !== undefined) query.set("role", filter.role);
  if (filter.attempt !== undefined) query.set("attempt", String(filter.attempt));
  const suffix = query.size > 0 ? `?${query}` : "";
  return requestJson(`${runPath(runId)}/logs/${encodeURIComponent(taskId)}${suffix}`, signal);
}
