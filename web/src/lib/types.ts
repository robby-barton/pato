/**
 * JSON payloads of the `pato ui` API. Mirrors `src/ui/runs.ts`, `src/ui/logs.ts`,
 * `src/ui/actions.ts`, `src/ui/push.ts`, `src/ui/discussions.ts`, `src/ui/events.ts`,
 * `src/discussions/store.ts`, and `src/schemas.ts`; keep them in sync when the API contract changes.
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
export type PrState = "open" | "draft" | "merged" | "closed";
export type PrMergeMethod = "squash" | "merge" | "rebase";
export type SyncStatus = "running" | "completed" | "failed";
export type SyncRepoStatus = "up_to_date" | "synced" | "resolved" | "conflict" | "failed";

export interface PrMetadata {
  url: string;
  number: number;
  state: PrState;
}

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
  pr?: PrMetadata | null;
  prs?: Record<string, PrMetadata>;
  sync_status?: SyncStatus;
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

export type E2eHealingPhase =
  "building" | "verifying" | "reviewing" | "investigating" | "merging" | "healed" | "exhausted";

export interface E2eHealingWorktree {
  path: string;
  branch: string;
}

export interface E2eHealingState {
  phase: E2eHealingPhase;
  attempts: number;
  investigated: boolean;
  skip_review?: boolean;
  last_error?: string;
  fix_commit?: string;
  review_history?: ReviewAttemptRecord[];
  worktree?: E2eHealingWorktree;
}

export interface RepoE2eGatesState {
  status: E2eGateStatus;
  results: E2eGateResult[];
  verified_head?: string;
  gate_fingerprint?: string;
  last_log?: string;
  healing?: E2eHealingState;
}

export interface E2eGatesState extends RepoE2eGatesState {
  repos?: Record<string, RepoE2eGatesState>;
}

export interface SyncRepoState {
  alias: string;
  status: SyncRepoStatus;
  base_branch: string;
  feature_branch: string;
  previous_sha: string | null;
  new_sha: string | null;
  conflicted_files: string[];
  resolved_files: string[];
  error?: string;
}

/** The latest `pato sync` of a run; earlier syncs are not kept. */
export interface SyncState {
  status: SyncStatus;
  strategy: SyncStrategy;
  started_at: string;
  finished_at: string | null;
  ok: boolean | null;
  repos: SyncRepoState[];
  sync_log?: string | null;
  error?: string | null;
  pid?: number | null;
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
  discussion_id?: string;
  auto_pr?: boolean;
  e2e_gates: E2eGatesState;
  pid: number | null;
  started_at: string;
  updated_at: string;
  merged_at: string | null;
  merge_commit: string | null;
  merge_commits?: Record<string, string>;
  merge_base?: string | null;
  merge_bases?: Record<string, string>;
  pr_url?: string | null;
  pr_urls?: Record<string, string>;
  pr_created_at?: string | null;
  pr?: PrMetadata | null;
  prs?: Record<string, PrMetadata>;
  sync?: SyncState | null;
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
  pr?: PrMetadata | null;
  prs?: Record<string, PrMetadata>;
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

export interface UiTaskLogDetail extends UiLogSummary {
  task: string;
  entries: UiLogEntry[];
}

export interface UiE2eLogDetail extends UiLogSummary {
  task: null;
  scope: "e2e";
  repo_key: string;
  entries: UiLogEntry[];
}

export interface E2eLogResponse {
  run_id: string;
  log: UiE2eLogDetail;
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

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface PlanRunRequest {
  prompt: string;
  repo: string;
  base?: string;
  thinking?: ThinkingLevel;
  autoApprove?: boolean;
  autoPr?: boolean;
  discussionId?: string;
}

export interface DiscoveredRepo {
  name: string;
  path: string;
  displayPath: string;
  isRecent: boolean;
  lastUsedAt?: string;
}

export interface ReposResponse {
  repos: DiscoveredRepo[];
}

export interface UiConfigResponse {
  auto_approve: boolean;
  auto_pr: boolean;
}

export interface PlanRunResponse {
  ok: true;
  status: "planning";
  run_id: string;
  repo: string;
  base_branch: string;
  feature_branch: string;
  discussion_id?: string;
}

export interface ApproveRunResponse {
  ok: true;
  status: "started";
  run_id: string;
}

export type SyncStrategy = "rebase" | "merge";

export interface SyncRunRequest {
  strategy?: SyncStrategy;
  repo?: string;
  resolve?: boolean;
  runGates?: boolean;
  dryRun?: boolean;
}

export interface SyncRunRepoResult {
  alias: string;
  path: string;
  base_branch: string;
  feature_branch: string;
  status: SyncRepoStatus;
  previous_sha: string | null;
  new_sha: string | null;
  conflicted_files: string[];
  resolved_files: string[];
  gates: {
    ran: boolean;
    skipped: boolean;
    passed: boolean;
    commands: Array<{
      command: string;
      exit_code: number;
      passed: boolean;
      duration_ms: number;
      timed_out: boolean;
    }>;
  };
  log_paths: string[];
  error?: string;
}

export interface SyncRunResponse {
  ok: boolean;
  run_id: string;
  strategy: SyncStrategy;
  dry_run: boolean;
  repos: SyncRunRepoResult[];
  sync_log: string | null;
}

export interface MergeRunRequest {
  squash?: boolean;
  resolve?: boolean;
}

export interface MergeRunRepoResult {
  alias: string;
  path: string;
  base_branch: string;
  feature_branch: string;
  merge_base: string;
  merge_commit: string;
  branch_deleted: boolean;
  already_integrated?: boolean;
}

export interface MergeRunResponse {
  ok: true;
  run_id: string;
  merged_at: string;
  merge_commit: string;
  merge_commits?: Record<string, string>;
  merge_base?: string;
  merge_bases?: Record<string, string>;
  squash: boolean;
  repos: MergeRunRepoResult[];
  warnings: string[];
}

export interface CreateRunPrRequest {
  draft?: boolean;
  title?: string;
  remote?: string;
}

export interface CreateRunPrOutcome {
  alias: string;
  status: "created" | "reused" | "failed";
  url: string | null;
  pushed: boolean;
  error: string | null;
  crossLinked: boolean;
  crossLinkError: string | null;
}

export interface CreateRunPrResponse {
  ok: true;
  run_id: string;
  pr: PrMetadata | null;
  prs: Record<string, PrMetadata>;
  pr_url: string | null;
  pr_urls: Record<string, string>;
  pr_created_at: string | null;
  outcomes: CreateRunPrOutcome[];
}

export interface MergeRunPrRequest {
  method?: PrMergeMethod;
  deleteBranch?: boolean;
  remote?: string;
  admin?: boolean;
}

export interface MergeRunPrResponse {
  ok: true;
  run_id: string;
  pr: PrMetadata;
  prs: Record<string, PrMetadata>;
  pr_url: string;
  pr_urls: Record<string, string>;
  merged_at: string;
  merge_commit: string;
  merge_commits: Record<string, string>;
  /** Null when the merge commit could not be fetched. */
  merge_base: string | null;
  merge_bases: Record<string, string>;
  method: PrMergeMethod;
  /** True when every PR was already merged on GitHub. */
  reconciled: boolean;
  cleaned_worktrees: number;
  warnings: string[];
}

export type PrCheckBucket = "pass" | "fail" | "pending" | "skipping" | "cancel" | "unknown";

export interface PrRequiredCheck {
  name: string;
  state: string;
  bucket: PrCheckBucket;
}

export type PrChecksStatus = "passed" | "pending" | "failing" | "merged" | "closed" | "unavailable";

export interface RepoPrChecksResult {
  alias: string;
  /** Null when no PR could be read. */
  pr: { url: string; number: number } | null;
  mergeable: boolean;
  status: PrChecksStatus;
  checks: PrRequiredCheck[];
  pending_checks: PrRequiredCheck[];
  failing_checks: PrRequiredCheck[];
  reason: string | null;
}

export interface RunPrChecksResponse {
  run_id: string;
  mergeable: boolean;
  status: PrChecksStatus;
  reason: string | null;
  repos: RepoPrChecksResult[];
}

export interface RunPrCapabilitiesResponse {
  canAdmin: boolean;
}

export interface AbortRunResponse {
  ok: true;
  run_id: string;
  status: "aborted";
  stage: "done";
  cleaned_worktrees: number;
  warnings: string[];
}

export interface PruneRunsRequest {
  dryRun?: boolean;
  includeFailed?: boolean;
  includeAll?: boolean;
  olderThan?: string;
  keep?: number;
  keepBranches?: boolean;
  force?: boolean;
}

export interface PruneRunItem {
  run_id: string;
  short_id: string;
  status: UiDisplayStatus;
  category: "merged" | "aborted" | "failed";
  run_dir: string;
  bytes: number;
}

export interface PruneRunsResponse {
  ok: true;
  dry_run: boolean;
  nothing_to_prune: boolean;
  runs: PruneRunItem[];
  worktrees_count: number;
  branches_count: number;
  warnings: string[];
  summary: {
    runs_pruned: number;
    orphan_dirs_removed: number;
    worktrees_removed: number;
    branches_deleted: number;
    bytes_reclaimed: number;
    reclaimed_human: string;
  };
}

export interface PushPublicKeyResponse {
  enabled: boolean;
  publicKey: string;
}

export interface PushSubscriptionPayload {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
}

export interface PushSubscribeResponse {
  ok: boolean;
  subscribed: boolean;
}

export interface PushUnsubscribeResponse {
  ok: boolean;
  removed: boolean;
}

export interface PushTestRequest {
  /** Omitted to notify every stored subscription. */
  endpoint?: string;
}

export interface PushTestResponse {
  sent: number;
  failed: number;
  pruned: number;
}

export type DiscussionScope = "general" | "repo" | "run";
export type DiscussionStatus = "idle" | "running" | "error";
export type DiscussionToolCallStatus = "running" | "done" | "error";

export interface DiscussionToolCall {
  name: string;
  summary: string;
  status: DiscussionToolCallStatus;
}

export interface DiscussionMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  toolCalls?: DiscussionToolCall[];
  createdAt: string;
}

export interface Discussion {
  id: string;
  title: string;
  scope: DiscussionScope;
  repoPath?: string;
  /** Always set when `scope` is `run`. */
  runId?: string;
  piSessionPath: string;
  status: DiscussionStatus;
  lastError?: string;
  messages: DiscussionMessage[];
  spawnedRunIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface DiscussionsListResponse {
  discussions: Discussion[];
}

/** `repoPath` and `runId` are omitted when `scope` is `general`. */
export interface CreateDiscussionRequest {
  scope: DiscussionScope;
  /** Required when `scope` is `repo`. */
  repoPath?: string;
  /** Required when `scope` is `run`. */
  runId?: string;
  title?: string;
  /** Starts the first turn. */
  initialMessage?: string;
}

export interface SendDiscussionMessageResponse {
  ok: true;
  discussion_id: string;
  status: DiscussionStatus;
  message: DiscussionMessage;
}

export interface AbortDiscussionResponse {
  ok: true;
  /** False when no turn was running. */
  aborted: boolean;
}

export interface DeleteDiscussionResponse {
  ok: true;
}

export type SynthesisTarget = "plan" | "revise";

export type SynthesisPhase = "starting" | "thinking" | "writing";

export interface SynthesizeDiscussionResponse {
  prompt: string;
  title?: string;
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

export interface SseDiscussionUpdatedEvent {
  discussionId: string;
  runId?: string;
  discussion: Discussion;
}

export interface SseDiscussionDeltaEvent {
  discussionId: string;
  runId?: string;
  delta: string;
}

export interface SseDiscussionToolEvent {
  discussionId: string;
  runId?: string;
  toolCallId: string;
  tool: DiscussionToolCall;
}

export interface SseDiscussionDoneEvent {
  discussionId: string;
  runId?: string;
  aborted: boolean;
}

export interface SseDiscussionErrorEvent {
  discussionId: string;
  runId?: string;
  error: string;
}

/** One received event, discriminated by its SSE event name. */
export type UiSseEvent =
  | { type: "connected"; data: SseConnectedEvent }
  | { type: "runs_changed"; data: SseRunsChangedEvent }
  | { type: "run_updated"; data: SseRunUpdatedEvent }
  | { type: "log_appended"; data: SseLogAppendedEvent }
  | { type: "discussion.updated"; data: SseDiscussionUpdatedEvent }
  | { type: "discussion.delta"; data: SseDiscussionDeltaEvent }
  | { type: "discussion.tool"; data: SseDiscussionToolEvent }
  | { type: "discussion.done"; data: SseDiscussionDoneEvent }
  | { type: "discussion.error"; data: SseDiscussionErrorEvent };
