/** Pure helpers for the run action bar and dialogs. */
import type { PruneRunsRequest, UiDisplayStatus } from "./types.ts";

export interface RunAvailableActions {
  approve: boolean;
  sync: boolean;
  merge: boolean;
  abort: boolean;
}

const NO_ACTIONS: RunAvailableActions = {
  approve: false,
  sync: false,
  merge: false,
  abort: false,
};

/** Mirrors the status preconditions of the backend mutation endpoints. */
export function getAvailableRunActions(displayStatus: UiDisplayStatus): RunAvailableActions {
  switch (displayStatus) {
    case "awaiting_approval":
      return { ...NO_ACTIONS, approve: true, abort: true };
    case "planning":
    case "running":
      return { ...NO_ACTIONS, abort: true };
    case "completed":
      return { ...NO_ACTIONS, sync: true, merge: true };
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

export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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
