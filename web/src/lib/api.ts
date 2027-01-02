/** Typed wrappers for the `pato ui` API. */
import type {
  AbortDiscussionResponse,
  AbortRunResponse,
  ApproveRunResponse,
  CreateDiscussionRequest,
  CreateRunPrRequest,
  CreateRunPrResponse,
  DeleteDiscussionResponse,
  Discussion,
  DiscussionScope,
  DiscussionsListResponse,
  E2eLogResponse,
  FilterableLogRole,
  HealthResponse,
  MergeRunPrRequest,
  MergeRunPrResponse,
  MergeRunRequest,
  MergeRunResponse,
  PlanRunRequest,
  PlanRunResponse,
  PruneRunsRequest,
  PruneRunsResponse,
  PushPublicKeyResponse,
  PushSubscribeResponse,
  PushSubscriptionPayload,
  PushTestRequest,
  PushTestResponse,
  PushUnsubscribeResponse,
  ReposResponse,
  RunDiffResponse,
  RunLogsResponse,
  RunPrCapabilitiesResponse,
  RunPrChecksResponse,
  RunsListResponse,
  SendDiscussionMessageResponse,
  SyncRunRequest,
  SyncRunResponse,
  SynthesisPhase,
  SynthesisTarget,
  SynthesizeDiscussionResponse,
  TaskLogsResponse,
  UiConfigResponse,
  UiRunDetail,
} from "./types.ts";

export type { DiscoveredRepo, ReposResponse } from "./types.ts";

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

export interface StreamSynthesizeOptions {
  signal?: AbortSignal;
  onStatus?: (phase: SynthesisPhase) => void;
  onDelta?: (delta: string) => void;
}

export interface DiscussionsFilter {
  repoPath?: string;
  runId?: string;
  scope?: DiscussionScope;
}

export function extractApiErrorMessage(status: number, body: unknown): string {
  const error = (body as { error?: unknown } | null | undefined)?.error;
  return typeof error === "string" && error.trim() !== ""
    ? error
    : `Request failed with status ${status}`;
}

async function readJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    throw new ApiError(res.status, extractApiErrorMessage(res.status, body));
  }
  return (await res.json()) as T;
}

async function requestJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  return readJson(await fetch(path, { signal }));
}

/** The server rejects a `POST` without a JSON content type (415), so a body is always sent. */
async function postJson<T>(path: string, body: unknown = {}, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  return readJson(res);
}

async function patchJson<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  return readJson(res);
}

async function deleteJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    signal,
  });
  return readJson(res);
}

function runPath(runId: string): string {
  return `/api/runs/${encodeURIComponent(runId)}`;
}

export function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return requestJson("/api/health", signal);
}

export function fetchUiConfig(signal?: AbortSignal): Promise<UiConfigResponse> {
  return requestJson("/api/config", signal);
}

export function fetchRepos(signal?: AbortSignal): Promise<ReposResponse> {
  return requestJson("/api/repos", signal);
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

export function fetchE2eLog(
  runId: string,
  filename: string,
  signal?: AbortSignal,
): Promise<E2eLogResponse> {
  return requestJson(`${runPath(runId)}/logs?${new URLSearchParams({ file: filename })}`, signal);
}

export function fetchRunPrChecks(
  runId: string,
  signal?: AbortSignal,
): Promise<RunPrChecksResponse> {
  return requestJson(`${runPath(runId)}/pr/checks`, signal);
}

export function fetchRunPrCapabilities(
  runId: string,
  signal?: AbortSignal,
): Promise<RunPrCapabilitiesResponse> {
  return requestJson(`${runPath(runId)}/pr/capabilities`, signal);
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

export function planRun(options: PlanRunRequest, signal?: AbortSignal): Promise<PlanRunResponse> {
  return postJson("/api/runs/plan", options, signal);
}

export function approveRun(runId: string, signal?: AbortSignal): Promise<ApproveRunResponse> {
  return postJson(`${runPath(runId)}/approve`, {}, signal);
}

export function syncRunAction(
  runId: string,
  options?: SyncRunRequest,
  signal?: AbortSignal,
): Promise<SyncRunResponse> {
  return postJson(`${runPath(runId)}/sync`, options, signal);
}

export function mergeRun(
  runId: string,
  options?: MergeRunRequest,
  signal?: AbortSignal,
): Promise<MergeRunResponse> {
  return postJson(`${runPath(runId)}/merge`, options, signal);
}

export function createRunPr(
  runId: string,
  options?: CreateRunPrRequest,
  signal?: AbortSignal,
): Promise<CreateRunPrResponse> {
  return postJson(`${runPath(runId)}/pr`, options, signal);
}

export function mergeRunPr(
  runId: string,
  options?: MergeRunPrRequest,
  signal?: AbortSignal,
): Promise<MergeRunPrResponse> {
  return postJson(`${runPath(runId)}/pr/merge`, options, signal);
}

export function abortRun(runId: string, signal?: AbortSignal): Promise<AbortRunResponse> {
  return postJson(`${runPath(runId)}/abort`, {}, signal);
}

export function pruneRuns(
  options?: PruneRunsRequest,
  signal?: AbortSignal,
): Promise<PruneRunsResponse> {
  return postJson("/api/runs/prune", options, signal);
}

export function getPushPublicKey(signal?: AbortSignal): Promise<PushPublicKeyResponse> {
  return requestJson("/api/push/public-key", signal);
}

export function subscribePush(
  subscription: PushSubscriptionPayload,
  signal?: AbortSignal,
): Promise<PushSubscribeResponse> {
  return postJson("/api/push/subscribe", subscription, signal);
}

export function unsubscribePush(
  endpoint: string,
  signal?: AbortSignal,
): Promise<PushUnsubscribeResponse> {
  return postJson("/api/push/unsubscribe", { endpoint }, signal);
}

export function sendTestPush(endpoint?: string, signal?: AbortSignal): Promise<PushTestResponse> {
  const body: PushTestRequest = { endpoint };
  return postJson("/api/push/test", body, signal);
}

function discussionPath(id: string): string {
  return `/api/discussions/${encodeURIComponent(id)}`;
}

export function fetchDiscussions(
  filter: DiscussionsFilter = {},
  signal?: AbortSignal,
): Promise<DiscussionsListResponse> {
  const query = new URLSearchParams();
  if (filter.repoPath !== undefined) query.set("repoPath", filter.repoPath);
  if (filter.runId !== undefined) query.set("runId", filter.runId);
  if (filter.scope !== undefined) query.set("scope", filter.scope);
  const suffix = query.size > 0 ? `?${query}` : "";
  return requestJson(`/api/discussions${suffix}`, signal);
}

export function fetchDiscussion(id: string, signal?: AbortSignal): Promise<Discussion> {
  return requestJson(discussionPath(id), signal);
}

export function createDiscussion(
  input: CreateDiscussionRequest,
  signal?: AbortSignal,
): Promise<Discussion> {
  return postJson("/api/discussions", input, signal);
}

export function renameDiscussion(
  id: string,
  title: string,
  signal?: AbortSignal,
): Promise<Discussion> {
  return patchJson(discussionPath(id), { title }, signal);
}

export function deleteDiscussion(
  id: string,
  signal?: AbortSignal,
): Promise<DeleteDiscussionResponse> {
  return deleteJson(discussionPath(id), signal);
}

export function sendDiscussionMessage(
  id: string,
  content: string,
  signal?: AbortSignal,
): Promise<SendDiscussionMessageResponse> {
  return postJson(`${discussionPath(id)}/messages`, { content }, signal);
}

export function abortDiscussion(
  id: string,
  signal?: AbortSignal,
): Promise<AbortDiscussionResponse> {
  return postJson(`${discussionPath(id)}/abort`, {}, signal);
}

export function synthesizeDiscussion(
  id: string,
  target: SynthesisTarget,
  signal?: AbortSignal,
): Promise<SynthesizeDiscussionResponse> {
  return postJson(`${discussionPath(id)}/synthesize`, { target }, signal);
}

function parseSseFrame(frame: string): { event: string; data: string } {
  let event = "";
  const data: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice("event:".length).trim();
    else if (line.startsWith("data:")) data.push(line.slice("data:".length).trimStart());
  }
  return { event, data: data.join("\n") };
}

/** `EventSource` cannot `POST`, so the server-sent events are read off the response body. */
export async function streamSynthesizeDiscussion(
  id: string,
  target: SynthesisTarget,
  options: StreamSynthesizeOptions = {},
): Promise<SynthesizeDiscussionResponse> {
  const res = await fetch(`${discussionPath(id)}/synthesize`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ target }),
    signal: options.signal,
  });
  if (!res.ok || res.headers.get("content-type")?.includes("application/json")) {
    return readJson(res);
  }
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const { event, data } = parseSseFrame(frame);
        if (event === "status") options.onStatus?.(JSON.parse(data).phase);
        else if (event === "delta") options.onDelta?.(JSON.parse(data).delta);
        else if (event === "done") return JSON.parse(data) as SynthesizeDiscussionResponse;
        else if (event === "error") {
          throw new ApiError(500, extractApiErrorMessage(500, JSON.parse(data)));
        }
      }
    }
    throw new ApiError(500, "Synthesis stream ended before completing");
  } finally {
    reader?.releaseLock();
  }
}
