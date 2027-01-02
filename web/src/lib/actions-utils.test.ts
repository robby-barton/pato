import { describe, expect, test } from "bun:test";
import {
  buildCreatePrRequest,
  buildMergePrRequest,
  buildPlanRequest,
  buildPruneRequest,
  extractRecentRepoPaths,
  formatSyncStateFeedback,
  getAvailableRunActions,
  getErrorMessage,
  getPrMergeAvailability,
  getSyncStateKey,
  hasAvailableRunActions,
  isRunSyncing,
  type LocalActionFeedback,
  PR_MERGE_METHODS,
  type RunAvailableActions,
  resolveActionBarFeedback,
  resolveRunPr,
  THINKING_LEVELS,
  validatePlanPrompt,
  validatePlanRepo,
} from "./actions-utils.ts";
import { ApiError } from "./api.ts";
import { formatTimestamp } from "./format.ts";
import type {
  PrMergeMethod,
  PrMetadata,
  PrState,
  RepoPrChecksResult,
  RepoTarget,
  RunPrChecksResponse,
  StateFile,
  SyncRepoState,
  SyncState,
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

describe("sync feedback", () => {
  const STARTED = "2026-01-02T03:04:05Z";
  const FINISHED = "2026-01-02T06:07:08Z";

  const syncRepo = (overrides: Partial<SyncRepoState>): SyncRepoState => ({
    alias: "default",
    status: "synced",
    base_branch: "main",
    feature_branch: "feat/x",
    previous_sha: null,
    new_sha: null,
    conflicted_files: [],
    resolved_files: [],
    ...overrides,
  });
  const syncState = (overrides: Partial<SyncState> = {}): SyncState => ({
    status: "completed",
    strategy: "rebase",
    started_at: STARTED,
    finished_at: FINISHED,
    ok: true,
    repos: [],
    ...overrides,
  });
  const running = syncState({ status: "running", finished_at: null, ok: null });

  const detail = (
    sync: SyncState | null | undefined,
    display_status: UiDisplayStatus = "completed",
  ) => ({ display_status, state: { sync } as StateFile });

  const resolve = (overrides: Partial<Parameters<typeof resolveActionBarFeedback>[0]>) =>
    resolveActionBarFeedback({
      detail: detail(null),
      inFlightAction: null,
      localFeedback: null,
      dismissedSyncKey: null,
      ...overrides,
    });

  const localError: LocalActionFeedback = { variant: "error", message: "Request timed out" };

  test("isRunSyncing is true only for a running sync", () => {
    expect(isRunSyncing(detail(running))).toBe(true);
    for (const sync of [undefined, null, syncState(), syncState({ status: "failed", ok: false })]) {
      expect(isRunSyncing(detail(sync))).toBe(false);
    }
  });

  test("getSyncStateKey joins the status and both timestamps", () => {
    expect(getSyncStateKey(running)).toBe(`running:${STARTED}:`);
    expect(getSyncStateKey(syncState())).toBe(`completed:${STARTED}:${FINISHED}`);
    expect(getSyncStateKey(null)).toBeNull();
    expect(getSyncStateKey(undefined)).toBeNull();
  });

  test("formats a running sync as a non-dismissible info banner", () => {
    expect(formatSyncStateFeedback({ ...running, strategy: "merge" })).toEqual({
      variant: "info",
      message: `Sync in progress (merge) — started ${formatTimestamp(STARTED)}`,
      dismissible: false,
    });
  });

  test("formats a completed sync as success with one line per repo", () => {
    const repos = [
      syncRepo({ alias: "web", status: "up_to_date" }),
      syncRepo({ alias: "api", status: "resolved" }),
    ];
    expect(formatSyncStateFeedback(syncState({ repos }))).toEqual({
      variant: "success",
      message: `Sync finished · ${formatTimestamp(FINISHED)}\nweb: up_to_date\napi: resolved`,
      dismissible: true,
    });
    expect(formatSyncStateFeedback(syncState({ finished_at: null })).message).toBe("Sync finished");
  });

  test("formats a failed sync with repo errors, conflicted files and the sync error", () => {
    const repos = [
      syncRepo({ alias: "web", status: "conflict", conflicted_files: ["a.ts", "b.ts"] }),
      syncRepo({
        alias: "api",
        status: "failed",
        error: "gates failed",
        conflicted_files: ["c.ts"],
      }),
    ];
    const sync = syncState({ status: "failed", ok: false, repos, error: "2 repos need work" });
    expect(formatSyncStateFeedback(sync)).toEqual({
      variant: "error",
      message: [
        `Sync finished with conflicts or failures · ${formatTimestamp(FINISHED)}`,
        "web: conflict (a.ts, b.ts)",
        "api: failed (gates failed — c.ts)",
        "2 repos need work",
      ].join("\n"),
      dismissible: true,
    });
  });

  test("titles a failed sync without repo results as failed", () => {
    const sync = syncState({
      status: "failed",
      ok: false,
      finished_at: null,
      error: "Run is locked",
    });
    expect(formatSyncStateFeedback(sync).message).toBe("Sync failed\nRun is locked");
  });

  test("a persisted running sync wins over local feedback and a dismissal", () => {
    expect(
      resolve({
        detail: detail(running),
        inFlightAction: "sync",
        localFeedback: localError,
        dismissedSyncKey: getSyncStateKey(running),
      }),
    ).toEqual(formatSyncStateFeedback(running));
  });

  test("shows progress for an in-flight sync before the state reports it", () => {
    expect(
      resolve({
        detail: detail(syncState()),
        inFlightAction: "sync",
        localFeedback: localError,
      }),
    ).toEqual({ variant: "info", message: "Sync in progress…", dismissible: false });
    expect(resolve({ inFlightAction: "merge" })).toBeNull();
  });

  test("shows local feedback over an older finished sync", () => {
    const shown = { variant: "error", message: "Request timed out", dismissible: true } as const;
    expect(resolve({ detail: detail(syncState()), localFeedback: localError })).toEqual(shown);
    for (const sync of [null, syncState()]) {
      const localFeedback = { ...localError, syncKeyAtSubmit: getSyncStateKey(sync) };
      expect(resolve({ detail: detail(sync), localFeedback })).toEqual(shown);
    }
  });

  test("drops local sync feedback once the persisted sync advances", () => {
    const finished = syncState({ status: "failed", ok: false, error: "push rejected" });
    for (const syncKeyAtSubmit of [null, getSyncStateKey(running)]) {
      const localFeedback = { ...localError, syncKeyAtSubmit };
      expect(resolve({ detail: detail(finished), localFeedback })).toEqual(
        formatSyncStateFeedback(finished),
      );
    }
  });

  test("keeps a dismissed sync banner hidden until a new sync finishes", () => {
    const dismissedSyncKey = getSyncStateKey(syncState());
    expect(resolve({ detail: detail(syncState()), dismissedSyncKey })).toBeNull();
    const next = syncState({
      started_at: "2026-01-03T00:00:00Z",
      finished_at: "2026-01-03T00:01:00Z",
    });
    expect(resolve({ detail: detail(next), dismissedSyncKey })).toEqual(
      formatSyncStateFeedback(next),
    );
  });

  test("hides a finished sync on a merged run", () => {
    for (const sync of [syncState(), syncState({ status: "failed", ok: false })]) {
      expect(resolve({ detail: detail(sync, "merged") })).toBeNull();
      expect(resolve({ detail: detail(sync, "partial_failure") })).toEqual(
        formatSyncStateFeedback(sync),
      );
    }
  });

  test("returns null without a sync or local feedback", () => {
    expect(resolve({ detail: detail(undefined) })).toBeNull();
    expect(resolve({ detail: detail(null) })).toBeNull();
  });
});
