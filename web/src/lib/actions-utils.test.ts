import { describe, expect, test } from "bun:test";
import {
  buildPlanRequest,
  buildPruneRequest,
  extractRecentRepoPaths,
  getAvailableRunActions,
  getErrorMessage,
  hasAvailableRunActions,
  type RunAvailableActions,
  THINKING_LEVELS,
  validatePlanPrompt,
} from "./actions-utils.ts";
import { ApiError } from "./api.ts";
import type { RepoTarget, ThinkingLevel, UiDisplayStatus } from "./types.ts";

const repoAt = (path: string): RepoTarget => ({
  path,
  base_branch: "main",
  feature_branch: "feat/x",
});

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

  test("THINKING_LEVELS lists every thinking level from lowest to highest", () => {
    // A `Record` makes the typecheck fail when a level is added to or removed from the type.
    const levels: Record<ThinkingLevel, true> = {
      off: true,
      minimal: true,
      low: true,
      medium: true,
      high: true,
      xhigh: true,
      max: true,
    };
    expect([...THINKING_LEVELS]).toEqual(Object.keys(levels) as ThinkingLevel[]);
  });

  test("validatePlanPrompt rejects only blank prompts", () => {
    for (const blank of ["", "   ", "\n\t "]) {
      expect(validatePlanPrompt(blank)).toBe("Enter a prompt describing what to plan.");
    }
    expect(validatePlanPrompt("  Add search  ")).toBeNull();
  });

  test("buildPlanRequest trims every string field", () => {
    expect(
      buildPlanRequest({
        prompt: "  Add search\n\nwith filters \n",
        repo: " /work/app ",
        base: "\tdevelop ",
        thinking: "high",
      }),
    ).toStrictEqual({
      prompt: "Add search\n\nwith filters",
      repo: "/work/app",
      base: "develop",
      thinking: "high",
    });
  });

  test("buildPlanRequest omits blank optional fields", () => {
    expect(
      buildPlanRequest({ prompt: "Add search", repo: "  ", base: "", thinking: "" }),
    ).toStrictEqual({ prompt: "Add search" });
    expect(
      buildPlanRequest({ prompt: "Add search", repo: "", base: "develop", thinking: "off" }),
    ).toStrictEqual({ prompt: "Add search", base: "develop", thinking: "off" });
  });

  test("extractRecentRepoPaths returns unique paths in run order", () => {
    expect(
      extractRecentRepoPaths([
        { repo_root: "/work/zeta", repos: null },
        { repo_root: null, repos: { web: repoAt("/work/web"), api: repoAt("/work/api") } },
        { repo_root: "/work/api", repos: null },
        { repo_root: "", repos: { docs: repoAt(""), app: repoAt("/work/zeta") } },
        { repo_root: null, repos: null },
        { repo_root: "/work/alpha", repos: { lib: repoAt("/work/lib") } },
      ]),
    ).toEqual(["/work/zeta", "/work/web", "/work/api", "/work/alpha", "/work/lib"]);
    expect(extractRecentRepoPaths([])).toEqual([]);
  });
});
