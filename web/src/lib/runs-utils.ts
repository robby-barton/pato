/** Pure grouping and summary helpers for the Mission Control runs list. */
import type { UiDisplayStatus, UiRunSummary, UiTaskCounts } from "./types.ts";

export type RunGroupKey = "active" | "awaiting_approval" | "ready_to_merge" | "history";

export const RUN_GROUP_ORDER: readonly RunGroupKey[] = [
  "active",
  "awaiting_approval",
  "ready_to_merge",
  "history",
];

export const RUN_GROUP_LABELS: Record<RunGroupKey, string> = {
  active: "Active",
  awaiting_approval: "Awaiting Approval",
  ready_to_merge: "Ready to Merge",
  history: "History",
};

export function classifyRunGroup(displayStatus: UiDisplayStatus): RunGroupKey {
  switch (displayStatus) {
    case "planning":
    case "running":
      return "active";
    case "awaiting_approval":
      return "awaiting_approval";
    case "completed":
      // The API reports merged runs as `merged`, so `completed` is still unmerged.
      return "ready_to_merge";
    default:
      return "history";
  }
}

/** Buckets runs by group, keeping the API's newest-first order within each. */
export function groupRunsByStatus(runs: UiRunSummary[]): Record<RunGroupKey, UiRunSummary[]> {
  const groups: Record<RunGroupKey, UiRunSummary[]> = {
    active: [],
    awaiting_approval: [],
    ready_to_merge: [],
    history: [],
  };
  for (const run of runs) {
    groups[classifyRunGroup(run.display_status)].push(run);
  }
  return groups;
}

/** One badge per repo alias for multi-repo runs, otherwise the run's repo label if known. */
export function extractRepoBadges(run: Pick<UiRunSummary, "repos" | "repo_label">): string[] {
  const aliases = Object.keys(run.repos ?? {});
  if (aliases.length > 1) return aliases;
  return run.repo_label && run.repo_label !== "-" ? [run.repo_label] : [];
}

export function formatTaskProgress(counts: UiTaskCounts) {
  const { total, merged, running, verifying, investigating, reviewing, blocked } = counts;
  return {
    completed: merged,
    total,
    percent: total > 0 ? Math.round((merged / total) * 100) : 0,
    active: running + verifying + investigating + reviewing,
    blocked,
  };
}
