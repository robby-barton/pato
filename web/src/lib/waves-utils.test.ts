import { describe, expect, test } from "bun:test";
import type { TaskState, UiLogSummary, UiRunDetail, UiTaskItem } from "./types.ts";
import {
  buildWaveColumns,
  extractPlannerModel,
  extractTaskModels,
  summarizeGateIndicator,
  summarizeTaskReview,
} from "./waves-utils.ts";

function taskState(partial: Partial<TaskState> = {}): TaskState {
  return {
    status: "pending",
    attempts: 0,
    investigated: false,
    worktree: null,
    commit_sha: null,
    last_error: null,
    skip_review: false,
    ...partial,
  };
}

function task(id: string, depends_on: string[] = []): UiTaskItem {
  return {
    id,
    title: `Title ${id}`,
    depends_on,
    files: [],
    instructions: "",
    acceptance_criteria: [],
    wave: -1,
    state: null,
  };
}

function detail(
  tasks: UiTaskItem[] | null,
  waves: string[][] = [],
  states: Record<string, TaskState> = {},
): UiRunDetail {
  return {
    id: "run",
    short_id: "r",
    goal: "goal",
    display_status: "running",
    state: {
      run_id: "run",
      status: "running",
      stage: "executing",
      error: null,
      e2e_gates: { status: "pending", results: [] },
      pid: null,
      started_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      merged_at: null,
      merge_commit: null,
      tasks: states,
    },
    tasks_file: tasks && {
      run_id: "run",
      base_branch: "main",
      feature_branch: "pato/run",
      waves,
      tasks,
    },
  };
}

function columnIds(run: UiRunDetail): string[][] {
  return buildWaveColumns(run).map((column) => column.tasks.map((t) => t.id));
}

function log(partial: Partial<UiLogSummary>): UiLogSummary {
  return {
    filename: "x.jsonl",
    task: "t1",
    role: "builder",
    attempt: 1,
    format: "jsonl",
    size: 1,
    mtime: "2026-01-01T00:00:00.000Z",
    actual_model: null,
    model_status: "detected",
    ...partial,
  };
}

const at = (minute: number) => `2026-01-01T00:0${minute}:00.000Z`;

describe("buildWaveColumns", () => {
  test("follows tasks_file.waves order rather than task or dependency order", () => {
    const run = detail([task("a"), task("b"), task("c")], [["c", "a"], ["b"]]);
    expect(buildWaveColumns(run).map(({ waveIndex, label }) => [waveIndex, label])).toEqual([
      [0, "Wave 1"],
      [1, "Wave 2"],
    ]);
    expect(columnIds(run)).toEqual([["c", "a"], ["b"]]);
  });

  test("rebuilds empty waves from depends_on", () => {
    const run = detail([task("d", ["b", "c"]), task("b", ["a"]), task("a"), task("c", ["a"])]);
    expect(columnIds(run)).toEqual([["a"], ["b", "c"], ["d"]]);
  });

  test("puts cyclic tasks and their dependents in a final wave", () => {
    const run = detail([task("x", ["y"]), task("y", ["x"]), task("a"), task("z", ["x"])]);
    expect(columnIds(run)).toEqual([["a"], ["x", "y", "z"]]);
  });

  test("synthesizes one wave from task states when tasks_file is null", () => {
    const state = taskState({ status: "running", repo: "api" });
    const columns = buildWaveColumns(detail(null, [], { t9: state }));
    expect(columns).toHaveLength(1);
    expect(columns[0]?.label).toBe("Wave 1");
    expect(columns[0]?.tasks[0]).toMatchObject({
      id: "t9",
      title: "t9",
      repo: "api",
      acceptance_criteria: [],
      state,
    });
  });

  test("returns no columns without any tasks", () => {
    expect(buildWaveColumns(detail(null))).toEqual([]);
    expect(buildWaveColumns(detail([]))).toEqual([]);
  });
});

describe("model extraction", () => {
  test("prefers the builder role, then the highest attempt, regardless of input order", () => {
    const logs = [
      log({ attempt: 2, actual_model: "builder-2" }),
      log({ role: "reviewer", attempt: 9, mtime: at(9), actual_model: "reviewer-9" }),
      log({ attempt: 1, mtime: at(8), actual_model: "builder-1" }),
      log({ attempt: 3, actual_model: null }),
      log({ task: "t2", role: "reviewer", attempt: 1, actual_model: "reviewer-1" }),
      log({ task: "t2", role: "reviewer", attempt: 2, actual_model: "reviewer-2" }),
      log({ task: null, role: "planner", actual_model: "planner-x" }),
    ];
    const expected = { t1: "builder-2", t2: "reviewer-2" };
    expect(extractTaskModels(logs)).toEqual(expected);
    expect(extractTaskModels([...logs].reverse())).toEqual(expected);
  });

  test("picks the newest run-level planner model", () => {
    const planner = { task: null, role: "planner" } as const;
    const logs = [
      log({ ...planner, mtime: at(2), actual_model: "new" }),
      log({ ...planner, mtime: at(1), actual_model: "old" }),
      log({ ...planner, mtime: at(3), actual_model: null }),
      log({ role: "planner", mtime: at(4), actual_model: "task-scoped" }),
    ];
    expect(extractPlannerModel(logs)).toBe("new");
    expect(extractPlannerModel([])).toBeNull();
  });
});

describe("summarizeTaskReview", () => {
  const rejected = { attempt: 1, ref: "a", approved: false, issues: ["one", "two"] };
  const approved = { attempt: 2, ref: "b", approved: true, issues: [] };

  test("reports the latest verdict", () => {
    expect(summarizeTaskReview(taskState({ review_history: [rejected] }))).toEqual({
      status: "changes_requested",
      attempts: 1,
      issueCount: 2,
    });
    expect(summarizeTaskReview(taskState({ review_history: [rejected, approved] }))).toEqual({
      status: "approved",
      attempts: 2,
      issueCount: 0,
    });
  });

  test("lets skip_review override the history", () => {
    const state = taskState({ skip_review: true, review_history: [rejected] });
    expect(summarizeTaskReview(state).status).toBe("skipped");
  });

  test("handles missing and legacy states", () => {
    const none = { status: "none", attempts: 0, issueCount: 0 } as const;
    expect(summarizeTaskReview(null)).toEqual(none);
    expect(summarizeTaskReview(taskState({ status: "merged" }))).toEqual(none);
  });
});

describe("summarizeGateIndicator", () => {
  const indicator = (partial: Partial<TaskState>, logs: UiLogSummary[] = []) =>
    summarizeGateIndicator(taskState(partial), logs);

  test("follows the task status", () => {
    expect(summarizeGateIndicator(null, [])).toBe("none");
    expect(indicator({})).toBe("none");
    expect(indicator({ status: "verifying", last_error: "Command: x" })).toBe("running");
    expect(indicator({ status: "reviewing" })).toBe("passed");
    expect(indicator({ status: "merged" })).toBe("passed");
  });

  test("detects gate failures recorded by the runner", () => {
    const last_error = "Command: bun test\nExit Code: 1";
    expect(indicator({ status: "blocked", last_error })).toBe("failed");
    expect(indicator({ status: "running", last_error: "Verification gates failed" })).toBe(
      "failed",
    );
  });

  test("treats a review newer than the last build as passed gates", () => {
    const build = log({ mtime: at(1) });
    const review = log({ role: "reviewer", mtime: at(2) });
    const state = { status: "blocked", last_error: "Merge conflict" } as const;
    expect(indicator(state, [review, build])).toBe("passed");
    expect(indicator(state, [review, build, log({ mtime: at(3) })])).toBe("none");
    expect(indicator(state)).toBe("none");
  });
});
