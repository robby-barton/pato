import { describe, expect, test } from "bun:test";
import {
  buildPruneRequest,
  getAvailableRunActions,
  getErrorMessage,
  hasAvailableRunActions,
  type RunAvailableActions,
} from "./actions-utils.ts";
import { ApiError } from "./api.ts";
import type { UiDisplayStatus } from "./types.ts";

const flags = (
  approve: boolean,
  sync: boolean,
  merge: boolean,
  abort: boolean,
): RunAvailableActions => ({ approve, sync, merge, abort });

// A `Record` makes the typecheck fail when a new status is not covered here.
const EXPECTED: Record<UiDisplayStatus, RunAvailableActions> = {
  planning: flags(false, false, false, true),
  planning_failed: flags(false, false, false, false),
  awaiting_approval: flags(true, false, false, true),
  running: flags(false, false, false, true),
  completed: flags(false, true, true, false),
  partial_failure: flags(false, true, false, true),
  aborted: flags(false, false, false, false),
  merged: flags(false, false, false, false),
};

describe("actions-utils", () => {
  test("getAvailableRunActions enables the exact actions for every status", () => {
    for (const [status, expected] of Object.entries(EXPECTED)) {
      expect({ status, ...getAvailableRunActions(status as UiDisplayStatus) }).toEqual({
        status,
        ...expected,
      });
    }
  });

  test("hasAvailableRunActions is true when any single action is enabled", () => {
    expect(hasAvailableRunActions(flags(false, false, false, false))).toBe(false);
    for (const actions of [
      flags(true, false, false, false),
      flags(false, true, false, false),
      flags(false, false, true, false),
      flags(false, false, false, true),
    ]) {
      expect(hasAvailableRunActions(actions)).toBe(true);
    }
  });

  test("getErrorMessage reads Error messages and stringifies other values", () => {
    expect(getErrorMessage(new ApiError(409, "Run is locked"))).toBe("Run is locked");
    expect(getErrorMessage(new TypeError("Failed to fetch"))).toBe("Failed to fetch");
    expect(getErrorMessage("plain failure")).toBe("plain failure");
    expect(getErrorMessage(null)).toBe("null");
  });

  test("buildPruneRequest trims olderThan and omits it when blank", () => {
    expect(buildPruneRequest(true, false, "  ")).toStrictEqual({
      dryRun: true,
      includeFailed: false,
    });
    expect(buildPruneRequest(false, true, " 7d ")).toStrictEqual({
      dryRun: false,
      includeFailed: true,
      olderThan: "7d",
    });
  });
});
