/**
 * JSON payloads of the read-only `pato ui` API. Mirrors `src/ui/runs.ts`, `src/ui/logs.ts`,
 * and `src/schemas.ts`; keep them in sync when the API contract changes.
 */
export type RunStatus =
  | "planning"
  | "planning_failed"
  | "awaiting_approval"
  | "running"
  | "completed"
  | "partial_failure"
  | "aborted";
export type UiDisplayStatus = RunStatus | "merged";
export type RunStage = "planning" | "awaiting_approval" | "executing" | "e2e_gates" | "done";
export type TaskStatus =
  "pending" | "running" | "verifying" | "investigating" | "reviewing" | "merged" | "blocked";
export type E2eGateStatus = "pending" | "running" | "passed" | "failed" | "skipped";
export type FilterableLogRole =
  "planner" | "builder" | "investigator" | "reviewer" | "gate" | "daemon";
export type LogRole = FilterableLogRole | "other";
export type LogFormat = "jsonl" | "text";
export type ModelStatus = "detected" | "no_model_response" | "not_applicable";

export interface RepoTarget {
  path: string;
  base_branch: string;
  feature_branch: string;
}

export type ReposMap = Record<string, RepoTarget>;
export type UiTaskCounts = Record<TaskStatus | "total", number>;

export interface UiRunSummary {
  id: string;
  short_id: string;
  goal: string;
  status: RunStatus;
  display_status: UiDisplayStatus;
  stage: RunStage;
  repos: ReposMap | null;
  repo_label: string;
  repo_root: string | null;
  wave_count: number;
  task_counts: UiTaskCounts;
  started_at: string;
  updated_at: string;
  merged_at: string | null;
}

export interface ReviewAttemptRecord {
  attempt: number;
  ref: string;
  snapshot_failed?: boolean;
  base_ref?: string;
  approved: boolean;
  issues: string[];
}

export interface TaskState {
  repo?: string;
  status: TaskStatus;
  attempts: number;
  investigated: boolean;
  worktree: string | null;
  commit_sha: string | null;
  last_error: string | null;
  skip_review: boolean;
  review_history?: ReviewAttemptRecord[];
}

export interface E2eGateResult {
  repo?: string;
  command: string;
  exit_code: number;
  output: string;
}

export interface RepoE2eGatesState {
  status: E2eGateStatus;
  results: E2eGateResult[];
}

export interface E2eGatesState extends RepoE2eGatesState {
  repos?: Record<string, RepoE2eGatesState>;
}

export interface StateFile {
  run_id: string;
  repo_root?: string;
  repos?: ReposMap;
  status: RunStatus;
  stage: RunStage;
  error: string | null;
  planning_error?: string | null;
  plan_log?: string | null;
  e2e_gates: E2eGatesState;
  pid: number | null;
  started_at: string;
  updated_at: string;
  merged_at: string | null;
  merge_commit: string | null;
  merge_commits?: Record<string, string>;
  pr_url?: string | null;
  pr_urls?: Record<string, string>;
  pr_created_at?: string | null;
  tasks: Record<string, TaskState>;
}

export interface UiTaskItem {
  id: string;
  title: string;
  depends_on: string[];
  files: string[];
  instructions: string;
  acceptance_criteria: string[];
  /** Absent on runs planned before the field existed. */
  approach_and_constraints?: string[];
  repo?: string;
  /** Zero-based wave index, or -1 when the tasks no longer form a valid DAG. */
  wave: number;
  state: TaskState | null;
}

export interface UiTasksFile {
  run_id: string;
  base_branch: string;
  feature_branch: string;
  repo_root?: string;
  repos?: ReposMap;
  waves: string[][];
  tasks: UiTaskItem[];
}

export interface UiRunDetail {
  id: string;
  short_id: string;
  goal: string;
  display_status: UiDisplayStatus;
  state: StateFile;
  tasks_file: UiTasksFile | null;
}

export interface UiLogSummary {
  filename: string;
  task: string | null;
  role: LogRole;
  attempt: number | null;
  format: LogFormat;
  size: number;
  mtime: string;
  actual_model: string | null;
  model_status: ModelStatus;
}

export interface UiLogEntry {
  index: number;
  type: string;
  timestamp: string | null;
  text: string;
}

export interface UiTaskLogDetail extends UiLogSummary {
  task: string;
  entries: UiLogEntry[];
}

export interface HealthResponse {
  ok: boolean;
}

export interface RunsListResponse {
  runs: UiRunSummary[];
}

export interface RunLogsResponse {
  run_id: string;
  logs: UiLogSummary[];
}

export interface TaskLogsResponse {
  run_id: string;
  task: string;
  logs: UiTaskLogDetail[];
}

export interface UiRepoDiff {
  repo: string;
  path: string;
  base_branch: string;
  feature_branch: string;
  available: boolean;
  diff: string;
  reason?: string;
}

export interface RunDiffResponse {
  run_id: string;
  diffs: UiRepoDiff[];
}

export type EventStreamStatus = "connecting" | "live" | "reconnecting";

/** Payloads of the `GET /api/events` server-sent events. */
export interface SseConnectedEvent {
  run_id: string | null;
  timestamp: string;
}

export interface SseRunsChangedEvent {
  run_id: string | null;
}

export interface SseRunUpdatedEvent {
  run_id: string;
  run: UiRunSummary;
}

export interface SseLogAppendedEvent {
  run_id: string;
  filename: string;
  task: string | null;
  role: LogRole;
  attempt: number | null;
  format: LogFormat;
  size: number;
  offset: number;
  mtime: string;
  truncated: boolean;
  entries: UiLogEntry[];
}

/** One received event, discriminated by its SSE event name. */
export type UiSseEvent =
  | { type: "connected"; data: SseConnectedEvent }
  | { type: "runs_changed"; data: SseRunsChangedEvent }
  | { type: "run_updated"; data: SseRunUpdatedEvent }
  | { type: "log_appended"; data: SseLogAppendedEvent };
