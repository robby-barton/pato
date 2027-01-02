/** Pure helpers for the run action bar and dialogs. */
import { formatTimestamp } from "./format.ts";
import type {
  CreateRunPrRequest,
  MergeRunPrRequest,
  PlanRunRequest,
  PrMergeMethod,
  PrMetadata,
  PruneRunsRequest,
  RunPrChecksResponse,
  StateFile,
  SyncState,
  ThinkingLevel,
  UiDisplayStatus,
  UiRunDetail,
  UiRunSummary,
} from "./types.ts";

export interface RunAvailableActions {
  approve: boolean;
  sync: boolean;
  merge: boolean;
  abort: boolean;
  createPr: boolean;
  mergePr: boolean;
}

const NO_ACTIONS: RunAvailableActions = {
  approve: false,
  sync: false,
  merge: false,
  abort: false,
  createPr: false,
  mergePr: false,
};

/** Mirrors the status preconditions of the backend mutation endpoints. */
export function getAvailableRunActions(
  displayStatus: UiDisplayStatus,
  pr: PrMetadata | null = null,
): RunAvailableActions {
  switch (displayStatus) {
    case "awaiting_approval":
      return { ...NO_ACTIONS, approve: true, abort: true };
    case "planning":
    case "running":
      return { ...NO_ACTIONS, abort: true };
    case "completed": {
      const activePr = pr?.state === "open" || pr?.state === "draft";
      return { ...NO_ACTIONS, sync: true, merge: true, createPr: !activePr, mergePr: activePr };
    }
    case "partial_failure":
      return { ...NO_ACTIONS, sync: true, abort: true };
    case "merged":
    case "aborted":
    case "planning_failed":
      return { ...NO_ACTIONS };
  }
}

export function hasAvailableRunActions(actions: RunAvailableActions): boolean {
  return Object.values(actions).some(Boolean);
}

/** The run's primary PR, from a list summary or a detail with its stored state. */
export function resolveRunPr(
  run: Pick<UiRunDetail, "pr" | "prs"> & { state?: Pick<StateFile, "pr" | "prs"> },
): PrMetadata | null {
  return run.pr ?? run.state?.pr ?? run.prs?.default ?? run.state?.prs?.default ?? null;
}

export interface PrMergeAvailability {
  mergeable: boolean;
  reason: string | null;
  badgeLabel: string | null;
  badgeTone: "pending" | "failing" | "passed" | "unavailable" | null;
}

/** Fails closed: a PR is mergeable only once the server has reported that it is. */
export function getPrMergeAvailability(
  prChecks: RunPrChecksResponse | null | undefined,
  loading = false,
): PrMergeAvailability {
  const blocked = (
    reason: string,
    badgeLabel: string | null,
    badgeTone: PrMergeAvailability["badgeTone"],
  ): PrMergeAvailability => ({ mergeable: false, reason, badgeLabel, badgeTone });

  if (loading) {
    return blocked("Checking required PR checks...", "Checking checks...", "pending");
  }
  if (!prChecks) {
    return blocked("Required PR checks have not been verified yet", null, null);
  }
  const { status, reason, repos } = prChecks;
  const counted = (label: string, key: "pending_checks" | "failing_checks") => {
    const count = repos.flatMap((repo) => repo[key]).length;
    return count > 0 ? `${label} (${count})` : label;
  };
  switch (status) {
    case "pending":
      return blocked(
        reason ?? "Required PR checks have not completed",
        counted("Checks pending", "pending_checks"),
        "pending",
      );
    case "failing":
      return blocked(
        reason ?? "Required PR checks failed",
        counted("Checks failing", "failing_checks"),
        "failing",
      );
    case "closed":
      return blocked(reason ?? "Pull request is closed", "PR closed", "unavailable");
    case "unavailable":
      return blocked(
        reason ?? "Required PR checks could not be verified",
        "Checks unavailable",
        "unavailable",
      );
    case "passed":
    case "merged": {
      if (!prChecks.mergeable) {
        return blocked(reason ?? "Pull request is not mergeable", null, null);
      }
      const passed = status === "passed";
      return {
        mergeable: true,
        reason: null,
        badgeLabel: passed ? "Checks passed" : null,
        badgeTone: passed ? "passed" : null,
      };
    }
  }
}

export const PR_MERGE_METHODS: readonly { value: PrMergeMethod; label: string }[] = [
  { value: "squash", label: "Squash" },
  { value: "merge", label: "Merge commit" },
  { value: "rebase", label: "Rebase" },
];

/** A blank `title` is left out, so that the server generates one. */
export function buildCreatePrRequest(draft: boolean, title: string): CreateRunPrRequest {
  const override = title.trim();
  return { draft, ...(override ? { title: override } : {}) };
}

export function buildMergePrRequest(
  method: PrMergeMethod,
  deleteBranch: boolean,
  admin = false,
): MergeRunPrRequest {
  return { method, deleteBranch, ...(admin ? { admin: true } : {}) };
}

export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface ActionBarFeedback {
  variant: "info" | "success" | "error";
  message: string;
  dismissible: boolean;
}

export interface LocalActionFeedback {
  variant: "success" | "error";
  message: string;
  /** Set for sync feedback only: the persisted sync key when the sync was submitted. */
  syncKeyAtSubmit?: string | null;
}

export function isRunSyncing(detail: Pick<UiRunDetail, "state">): boolean {
  return detail.state.sync?.status === "running";
}

/** Changes whenever a new sync starts or the current one finishes. */
export function getSyncStateKey(sync: SyncState | null | undefined): string | null {
  return sync ? `${sync.status}:${sync.started_at}:${sync.finished_at ?? ""}` : null;
}

export function formatSyncStateFeedback(sync: SyncState): ActionBarFeedback {
  if (sync.status === "running") {
    const started = formatTimestamp(sync.started_at);
    return {
      variant: "info",
      message: `Sync in progress (${sync.strategy}) — started ${started}`,
      dismissible: false,
    };
  }
  const completed = sync.status === "completed";
  let title = "Sync finished";
  if (!completed) {
    title = sync.repos.length > 0 ? "Sync finished with conflicts or failures" : "Sync failed";
  }
  if (sync.finished_at) title += ` · ${formatTimestamp(sync.finished_at)}`;
  const lines = sync.repos.map((repo) => {
    const details = [repo.error, repo.conflicted_files.join(", ")].filter(Boolean).join(" — ");
    return `${repo.alias}: ${repo.status}${details && ` (${details})`}`;
  });
  return {
    variant: completed ? "success" : "error",
    message: [title, ...lines, ...(sync.error ? [sync.error] : [])].join("\n"),
    dismissible: true,
  };
}

/** The one banner to show: a running sync, then local feedback, then the last finished sync. */
export function resolveActionBarFeedback({
  detail,
  inFlightAction,
  localFeedback,
  dismissedSyncKey,
}: {
  detail: Pick<UiRunDetail, "display_status" | "state">;
  inFlightAction: string | null;
  localFeedback: LocalActionFeedback | null;
  dismissedSyncKey: string | null;
}): ActionBarFeedback | null {
  const { sync } = detail.state;
  if (sync?.status === "running") return formatSyncStateFeedback(sync);
  if (inFlightAction === "sync") {
    return { variant: "info", message: "Sync in progress…", dismissible: false };
  }
  const syncKey = getSyncStateKey(sync);
  if (localFeedback) {
    const { variant, message, syncKeyAtSubmit } = localFeedback;
    const superseded = syncKeyAtSubmit !== undefined && syncKey !== syncKeyAtSubmit;
    if (!superseded) return { variant, message, dismissible: true };
  }
  if (sync && detail.display_status !== "merged" && syncKey !== dismissedSyncKey) {
    return formatSyncStateFeedback(sync);
  }
  return null;
}

/** A blank `olderThan` is left out, so that no age filter applies. */
export function buildPruneRequest(
  dryRun: boolean,
  includeFailed: boolean,
  olderThan: string,
): PruneRunsRequest {
  const age = olderThan.trim();
  return { dryRun, includeFailed, ...(age ? { olderThan: age } : {}) };
}

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function validatePlanPrompt(prompt: string): string | null {
  return prompt.trim() ? null : "Enter a prompt describing what to plan.";
}

export function validatePlanRepo(repo: string): string | null {
  return repo.trim() ? null : "Select or enter a repository path.";
}

/** Blank optional fields are left out, so that the server applies its defaults. */
export function buildPlanRequest(input: {
  prompt: string;
  repo: string;
  base: string;
  thinking: ThinkingLevel | "";
  autoApprove?: boolean;
  autoPr?: boolean;
  discussionId?: string;
}): PlanRunRequest {
  const base = input.base.trim();
  const discussionId = input.discussionId?.trim();
  return {
    prompt: input.prompt.trim(),
    repo: input.repo.trim(),
    ...(base ? { base } : {}),
    ...(input.thinking ? { thinking: input.thinking } : {}),
    ...(input.autoApprove !== undefined ? { autoApprove: input.autoApprove } : {}),
    ...(input.autoPr !== undefined ? { autoPr: input.autoPr } : {}),
    ...(discussionId ? { discussionId } : {}),
  };
}

/** Unique repo paths in the order of `runs`, which the API lists newest first. */
export function extractRecentRepoPaths(
  runs: readonly Pick<UiRunSummary, "repo_root" | "repos">[],
): string[] {
  const paths = runs.flatMap((run) => [
    run.repo_root,
    ...Object.values(run.repos ?? {}).map((repo) => repo.path),
  ]);
  return [...new Set(paths.filter((path): path is string => Boolean(path)))];
}
