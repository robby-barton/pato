import { describe, expect, test } from "bun:test";
import { discussionsRouteHash, parseHashRoute, runRouteHash } from "./router.ts";
import {
  classifyRunGroup,
  extractRepoBadges,
  formatTaskProgress,
  groupRunsByStatus,
  RUN_GROUP_LABELS,
  RUN_GROUP_ORDER,
  type RunGroupKey,
} from "./runs-utils.ts";
import type { RepoTarget, UiDisplayStatus, UiRunSummary, UiTaskCounts } from "./types.ts";

const EXPECTED_GROUPS: Record<UiDisplayStatus, RunGroupKey> = {
  planning: "active",
  running: "active",
  awaiting_approval: "awaiting_approval",
  completed: "ready_to_merge",
  merged: "history",
  partial_failure: "history",
  planning_failed: "history",
  aborted: "history",
};

const target: RepoTarget = { path: "/src/x", base_branch: "main", feature_branch: "pato/x" };

function counts(partial: Partial<UiTaskCounts>): UiTaskCounts {
  return {
    total: 0,
    pending: 0,
    running: 0,
    verifying: 0,
    investigating: 0,
    reviewing: 0,
    merged: 0,
    blocked: 0,
    ...partial,
  };
}

describe("hash router", () => {
  test("parses the runs list, including empty and unknown hashes", () => {
    for (const hash of ["", "#", "#/", "#/runs", "#/runs/", "#/nope", "#/runs/a/b", "#runs/a"]) {
      expect(parseHashRoute(hash)).toEqual({ view: "runs" });
    }
  });

  test("parses and decodes run routes", () => {
    expect(parseHashRoute("#/runs/20260101-abc")).toEqual({ view: "run", runId: "20260101-abc" });
    expect(parseHashRoute("#/runs/a%20b%2Fc%23d/")).toEqual({ view: "run", runId: "a b/c#d" });
  });

  test("falls back to the runs list on malformed percent-encoding", () => {
    expect(parseHashRoute("#/runs/%E0%A4%A")).toEqual({ view: "runs" });
  });

  test("runRouteHash encodes IDs and round-trips through parseHashRoute", () => {
    expect(runRouteHash("a b/c?d")).toBe("#/runs/a%20b%2Fc%3Fd");
    expect(parseHashRoute(runRouteHash("x%y #1/2"))).toEqual({ view: "run", runId: "x%y #1/2" });
  });

  test.each(["chats", "discussions"])("parses the list and a thread route under #/%s", (prefix) => {
    for (const hash of [`#/${prefix}`, `#/${prefix}/`]) {
      expect(parseHashRoute(hash)).toEqual({ view: "discussions" });
    }
    for (const hash of [`#/${prefix}/abc%201%2Fd`, `#/${prefix}/abc%201%2Fd/`]) {
      expect(parseHashRoute(hash)).toEqual({ view: "discussions", discussionId: "abc 1/d" });
    }
  });

  test.each(["chats", "discussions"])(
    "falls back to the runs list on malformed or nested routes under #/%s",
    (prefix) => {
      for (const hash of [`#/${prefix}/%E0%A4%A`, `#/${prefix}/a/b`, `#/${prefix}x`]) {
        expect(parseHashRoute(hash)).toEqual({ view: "runs" });
      }
    },
  );

  test("discussionsRouteHash encodes IDs and round-trips through parseHashRoute", () => {
    expect(discussionsRouteHash()).toBe("#/chats");
    expect(discussionsRouteHash("a b/c")).toBe("#/chats/a%20b%2Fc");
    expect(parseHashRoute(discussionsRouteHash("x%y #1"))).toEqual({
      view: "discussions",
      discussionId: "x%y #1",
    });
  });
});

describe("run grouping", () => {
  test("classifies every display status and sends unknown ones to history", () => {
    for (const [status, group] of Object.entries(EXPECTED_GROUPS)) {
      expect([status, classifyRunGroup(status as UiDisplayStatus)]).toEqual([status, group]);
    }
    expect(classifyRunGroup("paused" as UiDisplayStatus)).toBe("history");
  });

  test("lists the groups in display order with labels", () => {
    expect(RUN_GROUP_ORDER.map((key) => RUN_GROUP_LABELS[key])).toEqual([
      "Active",
      "Awaiting Approval",
      "Ready to Merge",
      "History",
    ]);
  });

  test("groups by display status, not engine status, preserving input order", () => {
    const run = (id: string, display_status: UiDisplayStatus) =>
      ({ id, status: "completed", display_status }) as UiRunSummary;
    const groups = groupRunsByStatus([
      run("z", "merged"),
      run("b", "running"),
      run("y", "completed"),
      run("a", "planning"),
      run("c", "aborted"),
    ]);

    const ids = RUN_GROUP_ORDER.map((key) => groups[key].map((r) => r.id));
    expect(ids).toEqual([["b", "a"], [], ["y"], ["z", "c"]]);
  });
});

describe("extractRepoBadges", () => {
  test("splits multi-repo runs into one badge per alias", () => {
    const repos = { web: target, api: target };
    expect(extractRepoBadges({ repos, repo_label: "web,api" })).toEqual(["web", "api"]);
  });

  test("uses the repo label for single-repo and legacy runs", () => {
    expect(extractRepoBadges({ repos: { default: target }, repo_label: "pato" })).toEqual(["pato"]);
    expect(extractRepoBadges({ repos: { docs: target }, repo_label: "docs" })).toEqual(["docs"]);
    expect(extractRepoBadges({ repos: null, repo_label: "legacy" })).toEqual(["legacy"]);
  });

  test("shows nothing when the repo is unknown", () => {
    expect(extractRepoBadges({ repos: null, repo_label: "-" })).toEqual([]);
  });
});

describe("formatTaskProgress", () => {
  test("counts merged tasks as complete and every in-flight status as active", () => {
    const progress = formatTaskProgress(
      counts({
        total: 48,
        merged: 16,
        running: 1,
        verifying: 2,
        investigating: 4,
        reviewing: 8,
        blocked: 3,
        pending: 14,
      }),
    );
    expect(progress).toEqual({ completed: 16, total: 48, percent: 33, active: 15, blocked: 3 });
  });

  test("reports zero percent for a run without tasks", () => {
    expect(formatTaskProgress(counts({}))).toEqual({
      completed: 0,
      total: 0,
      percent: 0,
      active: 0,
      blocked: 0,
    });
  });
});
