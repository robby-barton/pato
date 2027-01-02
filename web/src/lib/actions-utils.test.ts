import { describe, expect, test } from "bun:test";
import {
  buildCreatePrRequest,
  buildMergePrRequest,
  buildPlanRequest,
  buildPruneRequest,
  extractRecentRepoPaths,
  getAvailableRunActions,
  getErrorMessage,
  getPrMergeAvailability,
  hasAvailableRunActions,
  PR_MERGE_METHODS,
  type RunAvailableActions,
  resolveRunPr,
  THINKING_LEVELS,
  validatePlanPrompt,
  validatePlanRepo,
} from "./actions-utils.ts";
import { ApiError } from "./api.ts";
import type {
  PrMergeMethod,
  PrMetadata,
  PrState,
  RepoPrChecksResult,
  RepoTarget,
  RunPrChecksResponse,
  ThinkingLevel,
  UiDisplayStatus,
} from "./types.ts";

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
  createPr = false,
  mergePr = false,
): RunAvailableActions => ({ approve, sync, merge, abort, createPr, mergePr });

const prAt = (number: number, state: PrState = "open"): PrMetadata => ({
  url: `https://github.com/acme/app/pull/${number}`,
  number,
  state,
});

// A `Record` makes the typecheck fail when a new status is not covered here.
const EXPECTED: Record<UiDisplayStatus, RunAvailableActions> = {
  planning: flags(false, false, false, true),
  planning_failed: flags(false, false, false, false),
  awaiting_approval: flags(true, false, false, true),
  running: flags(false, false, false, true),
  completed: flags(false, true, true, false, true, false),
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

  test("getAvailableRunActions offers mergePr instead of createPr for an open or draft PR", () => {
    for (const state of ["open", "draft"] as const) {
      expect(getAvailableRunActions("completed", prAt(12, state))).toEqual(
        flags(false, true, true, false, false, true),
      );
    }
    for (const pr of [null, undefined, prAt(12, "closed"), prAt(12, "merged")]) {
      expect(getAvailableRunActions("completed", pr)).toEqual(EXPECTED.completed);
    }
  });

  test("getAvailableRunActions ignores the PR for runs that are not completed", () => {
    for (const [status, expected] of Object.entries(EXPECTED)) {
      if (status === "completed") continue;
      for (const state of ["open", "draft", "merged"] as const) {
        expect(getAvailableRunActions(status as UiDisplayStatus, prAt(12, state))).toEqual(
          expected,
        );
      }
    }
  });

  test("resolveRunPr prefers the run's PR, then the stored state, then the default repo", () => {
    const state = { pr: prAt(2), prs: { default: prAt(4) } };
    expect(resolveRunPr({ pr: prAt(1), prs: { default: prAt(3) }, state })).toEqual(prAt(1));
    expect(resolveRunPr({ prs: { default: prAt(3) }, state })).toEqual(prAt(2));
    expect(resolveRunPr({ prs: { web: prAt(5), default: prAt(3) } })).toEqual(prAt(3));
    expect(resolveRunPr({ pr: null, state: { prs: { default: prAt(4) } } })).toEqual(prAt(4));
    expect(resolveRunPr({ pr: null, state: {} })).toBeNull();
    expect(resolveRunPr({})).toBeNull();
  });

  test("PR_MERGE_METHODS lists every merge method with its label, squash first", () => {
    expect(PR_MERGE_METHODS.map(({ value, label }) => [value, label])).toEqual([
      ["squash", "Squash"],
      ["merge", "Merge commit"],
      ["rebase", "Rebase"],
    ] satisfies [PrMergeMethod, string][]);
  });

  test("buildCreatePrRequest trims the title, omits it when blank, and keeps draft", () => {
    expect(buildCreatePrRequest(true, "  Add search \n")).toStrictEqual({
      draft: true,
      title: "Add search",
    });
    expect(buildCreatePrRequest(false, "Fix login")).toStrictEqual({
      draft: false,
      title: "Fix login",
    });
    for (const blank of ["", "   ", "\n\t "]) {
      expect(buildCreatePrRequest(true, blank)).toStrictEqual({ draft: true });
    }
  });

  test("buildMergePrRequest returns the method and the delete-branch choice", () => {
    expect(buildMergePrRequest("rebase", false)).toStrictEqual({
      method: "rebase",
      deleteBranch: false,
    });
    expect(buildMergePrRequest("merge", true)).toStrictEqual({
      method: "merge",
      deleteBranch: true,
    });
  });

  test("buildMergePrRequest includes admin only when it is true", () => {
    expect(buildMergePrRequest("squash", true, false)).toStrictEqual({
      method: "squash",
      deleteBranch: true,
    });
    expect(buildMergePrRequest("rebase", false, true)).toStrictEqual({
      method: "rebase",
      deleteBranch: false,
      admin: true,
    });
  });

  test("hasAvailableRunActions is true when any single action is enabled", () => {
    expect(hasAvailableRunActions(flags(false, false, false, false))).toBe(false);
    for (const actions of [
      flags(true, false, false, false),
      flags(false, true, false, false),
      flags(false, false, true, false),
      flags(false, false, false, true),
      flags(false, false, false, false, true, false),
      flags(false, false, false, false, false, true),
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

  test("validatePlanRepo rejects only blank repository paths", () => {
    for (const blank of ["", "   ", "\n\t "]) {
      expect(validatePlanRepo(blank)).toBe("Select or enter a repository path.");
    }
    expect(validatePlanRepo("  /work/app  ")).toBeNull();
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
      buildPlanRequest({ prompt: " Add search ", repo: " /work/app ", base: "  ", thinking: "" }),
    ).toStrictEqual({ prompt: "Add search", repo: "/work/app" });
    expect(
      buildPlanRequest({ prompt: "Add search", repo: "  ", base: "develop", thinking: "off" }),
    ).toStrictEqual({ prompt: "Add search", repo: "", base: "develop", thinking: "off" });
  });

  test("buildPlanRequest omits an undefined autoApprove and keeps explicit values", () => {
    const input = { prompt: "Add search", repo: "/work/app", base: "", thinking: "" } as const;

    expect(buildPlanRequest({ ...input, autoApprove: undefined })).toStrictEqual({
      prompt: "Add search",
      repo: "/work/app",
    });
    for (const autoApprove of [true, false]) {
      expect(buildPlanRequest({ ...input, autoApprove })).toStrictEqual({
        prompt: "Add search",
        repo: "/work/app",
        autoApprove,
      });
    }
  });

  test("buildPlanRequest omits an undefined autoPr and keeps explicit values", () => {
    const input = { prompt: "Add search", repo: "/work/app", base: "", thinking: "" } as const;

    expect(buildPlanRequest({ ...input, autoPr: undefined })).toStrictEqual({
      prompt: "Add search",
      repo: "/work/app",
    });
    for (const autoPr of [true, false]) {
      // The opposite autoApprove catches one flag being mapped onto the other.
      expect(buildPlanRequest({ ...input, autoApprove: !autoPr, autoPr })).toStrictEqual({
        prompt: "Add search",
        repo: "/work/app",
        autoApprove: !autoPr,
        autoPr,
      });
    }
  });

  test("buildPlanRequest includes a trimmed discussionId and omits a blank one", () => {
    const input = { prompt: "Add search", repo: "/work/app", base: "", thinking: "" } as const;

    expect(buildPlanRequest({ ...input, discussionId: " disc-7 \n" })).toStrictEqual({
      prompt: "Add search",
      repo: "/work/app",
      discussionId: "disc-7",
    });
    for (const discussionId of [undefined, "", "  "]) {
      expect(buildPlanRequest({ ...input, discussionId })).toStrictEqual({
        prompt: "Add search",
        repo: "/work/app",
      });
    }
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

describe("getPrMergeAvailability", () => {
  const check = (name: string) => ({ name, state: "IN_PROGRESS", bucket: "pending" as const });
  const repo = (pending: string[], failing: string[]): RepoPrChecksResult => ({
    alias: "default",
    pr: null,
    mergeable: false,
    status: "pending",
    checks: [],
    pending_checks: pending.map(check),
    failing_checks: failing.map(check),
    reason: null,
  });
  const response = (overrides: Partial<RunPrChecksResponse>): RunPrChecksResponse => ({
    run_id: "run-1",
    mergeable: false,
    status: "unavailable",
    reason: "server reason",
    repos: [],
    ...overrides,
  });
  // Two repos with distinct totals: 3 pending and 4 failing.
  const repos = [repo(["a", "b"], ["c"]), repo(["d"], ["e", "f", "g"])];

  test("fails closed while loading, even with a mergeable result", () => {
    const passed = response({ mergeable: true, status: "passed" });
    expect(getPrMergeAvailability(passed, true)).toEqual({
      mergeable: false,
      reason: "Checking required PR checks...",
      badgeLabel: "Checking checks...",
      badgeTone: "pending",
    });
  });

  test("fails closed without a result", () => {
    for (const missing of [null, undefined]) {
      expect(getPrMergeAvailability(missing)).toEqual({
        mergeable: false,
        reason: "Required PR checks have not been verified yet",
        badgeLabel: null,
        badgeTone: null,
      });
    }
  });

  test.each([
    ["pending", "Checks pending (3)", "pending"],
    ["failing", "Checks failing (4)", "failing"],
    ["closed", "PR closed", "unavailable"],
    ["unavailable", "Checks unavailable", "unavailable"],
  ] as const)("blocks a %s result with its badge and reason", (status, badgeLabel, badgeTone) => {
    expect(getPrMergeAvailability(response({ status, repos }))).toEqual({
      mergeable: false,
      reason: "server reason",
      badgeLabel,
      badgeTone,
    });
  });

  test("omits a zero count and falls back to a reason", () => {
    for (const [status, badgeLabel] of [
      ["pending", "Checks pending"],
      ["failing", "Checks failing"],
    ] as const) {
      const availability = getPrMergeAvailability(response({ status, reason: null }));
      expect(availability.badgeLabel).toBe(badgeLabel);
      expect(availability.reason).toContain("Required PR checks");
    }
  });

  test("allows a mergeable passed or merged result", () => {
    expect(getPrMergeAvailability(response({ mergeable: true, status: "passed" }))).toEqual({
      mergeable: true,
      reason: null,
      badgeLabel: "Checks passed",
      badgeTone: "passed",
    });
    expect(getPrMergeAvailability(response({ mergeable: true, status: "merged" }))).toEqual({
      mergeable: true,
      reason: null,
      badgeLabel: null,
      badgeTone: null,
    });
  });

  test("blocks a passed or merged status that is not mergeable", () => {
    for (const status of ["passed", "merged"] as const) {
      expect(getPrMergeAvailability(response({ status })).mergeable).toBe(false);
    }
  });
});
