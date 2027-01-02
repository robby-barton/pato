import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry } from "../src/engine/adapters/index.ts";
import { createInitialPlanningState, runPlanner } from "../src/engine/planner.ts";
import { createInitialState, readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import {
  BaseRoleConfigSchema,
  E2eGateResultSchema,
  E2eGatesStateSchema,
  E2eHealingStateSchema,
  EngineConfigSchema,
  GlobalConfigInputSchema,
  PartialBaseRoleConfigSchema,
  type RepoE2eGatesState,
  RepoE2eGatesStateSchema,
  RepoGatesConfigSchema,
  ResolvedConfigSchema,
  ReviewAttemptRecordSchema,
  RunStateSchema,
  RunStatusSchema,
  StateFileSchema,
  SyncStateSchema,
  TaskSchema,
  TaskStateSchema,
  type TasksFile,
  TasksFileBaseSchema,
  TasksFileSchema,
  type ThinkingLevel,
  ThinkingLevelSchema,
} from "../src/schemas.ts";

const baseState = {
  run_id: "run-1",
  status: "completed",
  pid: null,
  started_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:01.000Z",
  tasks: {},
};

describe("E2eGateResultSchema", () => {
  test("accepts results without repo (legacy)", () => {
    const parsed = E2eGateResultSchema.parse({
      command: "bun test",
      exit_code: 0,
      output: "ok",
    });
    expect(parsed.repo).toBeUndefined();
  });

  test("accepts optional repo alias", () => {
    const parsed = E2eGateResultSchema.parse({
      repo: "api",
      command: "bun test",
      exit_code: 0,
      output: "ok",
    });
    expect(parsed.repo).toBe("api");
  });

  test("rejects empty repo alias", () => {
    expect(
      E2eGateResultSchema.safeParse({
        repo: "",
        command: "bun test",
        exit_code: 0,
        output: "ok",
      }).success,
    ).toBe(false);
  });
});

describe("RepoE2eGatesStateSchema", () => {
  test("parses status and results", () => {
    const value = RepoE2eGatesStateSchema.parse({
      status: "passed",
      results: [{ repo: "api", command: "bun test", exit_code: 0, output: "ok" }],
    });
    expect(value.status).toBe("passed");
    expect(value.results).toHaveLength(1);
  });

  test("exposes RepoE2eGatesState type", () => {
    const value: RepoE2eGatesState = { status: "pending", results: [] };
    expect(value.status).toBe("pending");
  });
});

describe("E2eGatesStateSchema", () => {
  test("accepts single-repo state without repos map", () => {
    const parsed = E2eGatesStateSchema.parse({
      status: "passed",
      results: [{ command: "bun test", exit_code: 0, output: "ok" }],
    });
    expect(parsed.repos).toBeUndefined();
  });

  test("accepts multi-repo state with repos map", () => {
    const parsed = E2eGatesStateSchema.parse({
      status: "failed",
      results: [],
      repos: {
        api: {
          status: "failed",
          results: [{ repo: "api", command: "bun test", exit_code: 1, output: "fail" }],
        },
        web: {
          status: "passed",
          results: [{ repo: "web", command: "bun test", exit_code: 0, output: "ok" }],
        },
      },
    });
    expect(parsed.repos?.api?.status).toBe("failed");
    expect(parsed.repos?.web?.status).toBe("passed");
  });

  test("rejects empty repo alias key in repos map", () => {
    expect(
      E2eGatesStateSchema.safeParse({
        status: "passed",
        results: [],
        repos: { "": { status: "passed", results: [] } },
      }).success,
    ).toBe(false);
  });
});

describe("StateFileSchema", () => {
  test("parses legacy single-repo state.json", () => {
    const parsed = StateFileSchema.parse({
      ...baseState,
      e2e_gates: {
        status: "passed",
        results: [{ command: "bun test", exit_code: 0, output: "ok" }],
      },
      merged_at: "2026-01-01T00:00:02.000Z",
      merge_commit: "abc123",
    });
    expect(parsed.merge_commit).toBe("abc123");
    expect(parsed.merge_commits).toBeUndefined();
    expect("merge_base" in parsed).toBe(false);
    expect("merge_bases" in parsed).toBe(false);
    expect(parsed.e2e_gates.repos).toBeUndefined();
    expect(parsed.e2e_gates.results[0]?.repo).toBeUndefined();
  });

  test("parses multi-repo state.json with per-repo e2e_gates and merge_commits", () => {
    const parsed = StateFileSchema.parse({
      ...baseState,
      e2e_gates: {
        status: "passed",
        results: [],
        repos: {
          api: {
            status: "passed",
            results: [{ repo: "api", command: "bun test", exit_code: 0, output: "ok" }],
          },
          web: {
            status: "passed",
            results: [{ repo: "web", command: "bun test", exit_code: 0, output: "ok" }],
          },
        },
      },
      merged_at: "2026-01-01T00:00:02.000Z",
      merge_commit: "abc123",
      merge_commits: { api: "abc123", web: "def456" },
    });
    expect(parsed.merge_commits).toEqual({ api: "abc123", web: "def456" });
    expect(parsed.e2e_gates.repos?.api?.status).toBe("passed");
    expect(parsed.e2e_gates.repos?.web?.results[0]?.repo).toBe("web");
  });

  test("parses optional merge_base and merge_bases", () => {
    const parsed = StateFileSchema.parse({
      ...baseState,
      merge_commit: "abc123",
      merge_commits: { api: "abc123", web: "def456" },
      merge_base: "111aaa",
      merge_bases: { api: "111aaa", web: "222bbb" },
    });
    expect(parsed.merge_base).toBe("111aaa");
    expect(parsed.merge_bases).toEqual({ api: "111aaa", web: "222bbb" });
    expect(StateFileSchema.parse({ ...baseState, merge_base: null }).merge_base).toBeNull();
  });

  test("rejects empty repo alias and empty SHA in merge_bases", () => {
    for (const merge_bases of [{ "": "abc123" }, { api: "" }]) {
      expect(StateFileSchema.safeParse({ ...baseState, merge_bases }).success).toBe(false);
    }
  });

  test("rejects empty repo alias in merge_commits", () => {
    expect(
      StateFileSchema.safeParse({
        ...baseState,
        merge_commits: { "": "abc123" },
      }).success,
    ).toBe(false);
  });

  test("rejects empty commit SHA in merge_commits", () => {
    expect(
      StateFileSchema.safeParse({
        ...baseState,
        merge_commits: { api: "" },
      }).success,
    ).toBe(false);
  });
});

describe("RunStatusSchema planning lifecycle", () => {
  test("accepts planning and planning_failed alongside existing statuses", () => {
    for (const status of [
      "planning",
      "planning_failed",
      "awaiting_approval",
      "running",
      "completed",
      "partial_failure",
      "aborted",
    ]) {
      expect(RunStatusSchema.safeParse(status).success).toBe(true);
    }
  });

  test("rejects unknown statuses", () => {
    expect(RunStatusSchema.safeParse("unknown").success).toBe(false);
  });
});

describe("StateFileSchema planning fields", () => {
  test("accepts planning status with planning_error and plan_log strings", () => {
    const parsed = RunStateSchema.parse({
      ...baseState,
      status: "planning_failed",
      planning_error: "planner failed to produce JSON",
      plan_log: "/tmp/runs/run-1/planner.log",
    });
    expect(parsed.status).toBe("planning_failed");
    expect(parsed.planning_error).toBe("planner failed to produce JSON");
    expect(parsed.plan_log).toBe("/tmp/runs/run-1/planner.log");
  });

  test("accepts planning status with null planning fields", () => {
    const parsed = RunStateSchema.parse({
      ...baseState,
      status: "planning",
      planning_error: null,
      plan_log: null,
    });
    expect(parsed.status).toBe("planning");
    expect(parsed.planning_error).toBeNull();
    expect(parsed.plan_log).toBeNull();
  });

  test("legacy state files without planning fields still parse", () => {
    const parsed = RunStateSchema.parse({ ...baseState });
    expect(parsed.status).toBe("completed");
    expect(parsed.planning_error).toBeUndefined();
    expect(parsed.plan_log).toBeUndefined();
  });
});

describe("createInitialState planning stage mapping", () => {
  const tasksFile: TasksFile = {
    run_id: "run-plan",
    base_branch: "main",
    feature_branch: "pato/run-plan",
    tasks: [
      {
        id: "t1",
        title: "Task 1",
        depends_on: [],
        files: [],
        instructions: "Do the thing",
        acceptance_criteria: [],
        repo: "default",
      },
    ],
  };

  test("maps planning to stage planning", () => {
    const state = createInitialState(tasksFile, "planning", 1234);
    expect(state.status).toBe("planning");
    expect(state.stage).toBe("planning");
    expect(state.pid).toBe(1234);
  });

  test("maps planning_failed to stage done", () => {
    const state = createInitialState(tasksFile, "planning_failed", null);
    expect(state.status).toBe("planning_failed");
    expect(state.stage).toBe("done");
  });

  test("preserves existing stage mapping", () => {
    expect(createInitialState(tasksFile, "awaiting_approval").stage).toBe("awaiting_approval");
    expect(createInitialState(tasksFile, "running").stage).toBe("executing");
    expect(createInitialState(tasksFile, "completed").stage).toBe("done");
    expect(createInitialState(tasksFile, "partial_failure").stage).toBe("done");
    expect(createInitialState(tasksFile, "aborted").stage).toBe("done");
  });
});

describe("ThinkingLevelSchema", () => {
  test("accepts the seven supported thinking levels", () => {
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(ThinkingLevelSchema.parse(level)).toBe(level as ThinkingLevel);
    }
  });

  test("rejects unknown strings", () => {
    expect(ThinkingLevelSchema.safeParse("extreme").success).toBe(false);
    expect(ThinkingLevelSchema.safeParse("").success).toBe(false);
    expect(ThinkingLevelSchema.safeParse("HIGH").success).toBe(false);
  });
});

describe("per-role thinking config", () => {
  const roleBase = {
    harness: "pi",
    model: "m",
    tools: [],
    max_turns: 1,
    idle_timeout_sec: 1,
  };
  const resolvedBase = {
    engine: {
      max_concurrent_agents: 1,
      max_concurrent_gates: 1,
      worktree_root: "/tmp/wt",
    },
    defaults: {
      harness: "pi",
      max_turns: 1,
      idle_timeout_sec: 1,
      context_files: [],
    },
    worktree_setup: [],
    gates: {},
    e2e_gates: [],
  };
  const resolvedRole = { ...roleBase, mcp_tools: [] };
  const roles = {
    planner: resolvedRole,
    builder: { ...resolvedRole, max_retries: 0 },
    investigator: { ...resolvedRole, max_steered_attempts: 0 },
    reviewer: resolvedRole,
  };

  test("BaseRoleConfigSchema accepts an optional thinking level and tolerates omission", () => {
    expect(BaseRoleConfigSchema.parse(roleBase).thinking).toBeUndefined();
    expect(BaseRoleConfigSchema.parse({ ...roleBase, thinking: "high" }).thinking).toBe("high");
    expect(BaseRoleConfigSchema.safeParse({ ...roleBase, thinking: "bogus" }).success).toBe(false);
  });

  test("PartialBaseRoleConfigSchema accepts and rejects thinking", () => {
    expect(PartialBaseRoleConfigSchema.parse({ thinking: "low" }).thinking).toBe("low");
    expect(PartialBaseRoleConfigSchema.safeParse({ thinking: "bogus" }).success).toBe(false);
  });

  test("GlobalConfigInputSchema accepts per-role thinking for all roles", () => {
    const parsed = GlobalConfigInputSchema.parse({
      roles: {
        planner: { thinking: "high" },
        builder: { thinking: "medium" },
        investigator: { thinking: "low" },
        reviewer: { thinking: "off" },
      },
    });
    expect(parsed.roles?.planner?.thinking).toBe("high");
    expect(parsed.roles?.builder?.thinking).toBe("medium");
    expect(parsed.roles?.investigator?.thinking).toBe("low");
    expect(parsed.roles?.reviewer?.thinking).toBe("off");
    expect(
      GlobalConfigInputSchema.safeParse({ roles: { builder: { thinking: "nope" } } }).success,
    ).toBe(false);
  });

  test("RepoGatesConfigSchema accepts per-role thinking and rejects invalid values", () => {
    expect(
      RepoGatesConfigSchema.parse({ roles: { reviewer: { thinking: "xhigh" } } }).roles?.reviewer
        ?.thinking,
    ).toBe("xhigh");
    expect(
      RepoGatesConfigSchema.safeParse({ roles: { planner: { thinking: "nope" } } }).success,
    ).toBe(false);
  });

  test("ResolvedConfigSchema accepts per-role thinking and omitted values stay undefined", () => {
    const withThinking = ResolvedConfigSchema.parse({
      ...resolvedBase,
      roles: {
        ...roles,
        planner: { ...roles.planner, thinking: "minimal" },
      },
    });
    expect(withThinking.roles.planner.thinking).toBe("minimal");
    expect(withThinking.roles.builder.thinking).toBeUndefined();

    expect(
      ResolvedConfigSchema.safeParse({
        ...resolvedBase,
        roles: { ...roles, builder: { ...roles.builder, thinking: "bogus" } },
      }).success,
    ).toBe(false);
  });
});

describe("StateFileSchema PR metadata fields", () => {
  test("legacy state without PR fields parses with PR fields undefined", () => {
    const parsed = RunStateSchema.parse({ ...baseState });
    expect(parsed.pr_url).toBeUndefined();
    expect(parsed.pr_urls).toBeUndefined();
    expect(parsed.pr_created_at).toBeUndefined();
  });

  test("single-repo state preserves pr_url and pr_created_at", () => {
    const parsed = RunStateSchema.parse({
      ...baseState,
      pr_url: "https://github.com/acme/api/pull/12",
      pr_created_at: "2026-01-01T00:00:03.000Z",
    });
    expect(parsed.pr_url).toBe("https://github.com/acme/api/pull/12");
    expect(parsed.pr_created_at).toBe("2026-01-01T00:00:03.000Z");
    expect(parsed.pr_urls).toBeUndefined();
  });

  test("multi-repo state preserves pr_urls", () => {
    const parsed = RunStateSchema.parse({
      ...baseState,
      pr_urls: {
        api: "https://github.com/acme/api/pull/12",
        web: "https://github.com/acme/web/pull/34",
      },
      pr_created_at: "2026-01-01T00:00:03.000Z",
    });
    expect(parsed.pr_urls).toEqual({
      api: "https://github.com/acme/api/pull/12",
      web: "https://github.com/acme/web/pull/34",
    });
    expect(parsed.pr_created_at).toBe("2026-01-01T00:00:03.000Z");
  });

  test("accepts explicit null for pr_url and pr_created_at", () => {
    const parsed = RunStateSchema.parse({
      ...baseState,
      pr_url: null,
      pr_created_at: null,
    });
    expect(parsed.pr_url).toBeNull();
    expect(parsed.pr_created_at).toBeNull();
  });

  test("rejects empty repo alias and empty URL in pr_urls", () => {
    expect(
      StateFileSchema.safeParse({
        ...baseState,
        pr_urls: { "": "https://github.com/acme/api/pull/12" },
      }).success,
    ).toBe(false);
    expect(
      StateFileSchema.safeParse({
        ...baseState,
        pr_urls: { api: "" },
      }).success,
    ).toBe(false);
  });
});

describe("task approach_and_constraints", () => {
  const task = { id: "t1", title: "Task 1", instructions: "Do the thing" };
  const tasksFile = { run_id: "run-1", base_branch: "main", feature_branch: "pato/run-1" };
  const schemas = [
    {
      name: "TaskSchema",
      parse: (extra: object) => {
        const result = TaskSchema.safeParse({ ...task, ...extra });
        return { success: result.success, task: result.data };
      },
    },
    ...Object.entries({ TasksFileBaseSchema, TasksFileSchema }).map(([name, schema]) => ({
      name,
      parse: (extra: object) => {
        const result = schema.safeParse({ ...tasksFile, tasks: [{ ...task, ...extra }] });
        return { success: result.success, task: result.data?.tasks[0] };
      },
    })),
  ];

  for (const { name, parse } of schemas) {
    test(`${name} accepts valid arrays without altering them`, () => {
      for (const items of [
        [],
        ["  Reuse the existing helper  "],
        ["one", "two", "three", "four", "five", "six"],
        ["x".repeat(800)],
      ]) {
        const parsed = parse({ approach_and_constraints: items });
        expect(parsed.success).toBe(true);
        expect(parsed.task?.approach_and_constraints).toEqual(items);
      }
    });

    test(`${name} leaves the field undefined on legacy input`, () => {
      const parsed = parse({});
      expect(parsed.success).toBe(true);
      expect(parsed.task?.approach_and_constraints).toBeUndefined();
    });

    test(`${name} rejects invalid values`, () => {
      for (const invalid of [
        "not an array",
        null,
        [42],
        [""],
        ["   "],
        ["x".repeat(801)],
        ["one", "two", "three", "four", "five", "six", "seven"],
      ]) {
        expect(parse({ approach_and_constraints: invalid }).success).toBe(false);
      }
    });
  }
});

describe("ReviewAttemptRecordSchema", () => {
  const record = { attempt: 1, ref: "abc123", approved: false, issues: ["bug"] };

  test("accepts records with and without base_ref", () => {
    expect(ReviewAttemptRecordSchema.parse(record)).toEqual(record);
    expect(ReviewAttemptRecordSchema.parse({ ...record, base_ref: "def" }).base_ref).toBe("def");
  });

  test("rejects non-positive attempts and empty refs", () => {
    for (const invalid of [{ attempt: 0 }, { attempt: -1 }, { ref: "" }, { base_ref: "" }]) {
      expect(ReviewAttemptRecordSchema.safeParse({ ...record, ...invalid }).success).toBe(false);
    }
  });

  test("TaskStateSchema accepts state with or without review_history", () => {
    const task = {
      status: "reviewing",
      attempts: 1,
      investigated: false,
      worktree: null,
      commit_sha: null,
      last_error: null,
    };
    expect(TaskStateSchema.parse(task).review_history).toBeUndefined();
    expect(TaskStateSchema.parse({ ...task, review_history: [record] }).review_history).toEqual([
      record,
    ]);
  });
});

describe("StateFileSchema PR metadata", () => {
  const legacy = {
    run_id: "run-1",
    status: "completed",
    pid: null,
    started_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    pr_url: "https://github.com/acme/api/pull/12",
    tasks: {},
  };
  const pr = { url: "https://github.com/acme/api/pull/12", number: 12, state: "open" };

  test("accepts legacy state without pr or prs", () => {
    const parsed = StateFileSchema.parse(legacy);
    expect(parsed.pr).toBeUndefined();
    expect(parsed.prs).toBeUndefined();
    expect(parsed.pr_url).toBe(legacy.pr_url);
  });

  test("accepts every PR state and a null pr", () => {
    for (const state of ["open", "draft", "merged", "closed"]) {
      const entry = { ...pr, state };
      const parsed = StateFileSchema.parse({ ...legacy, pr: entry, prs: { api: entry } });
      expect(parsed.pr).toEqual(entry as typeof parsed.pr);
      expect(parsed.prs).toEqual({ api: entry } as typeof parsed.prs);
    }
    expect(StateFileSchema.parse({ ...legacy, pr: null }).pr).toBeNull();
  });

  test("rejects invalid PR entries", () => {
    for (const invalid of [
      { number: 0 },
      { number: -1 },
      { number: 1.5 },
      { number: "12" },
      { state: "OPEN" },
      { url: "" },
    ]) {
      const entry = { ...pr, ...invalid };
      expect(StateFileSchema.safeParse({ ...legacy, pr: entry }).success).toBe(false);
      expect(StateFileSchema.safeParse({ ...legacy, prs: { api: entry } }).success).toBe(false);
    }
  });
});

describe("engine.auto_approve schemas", () => {
  test.each([
    ["GlobalConfigInputSchema", GlobalConfigInputSchema],
    ["RepoGatesConfigSchema", RepoGatesConfigSchema],
  ])("%s accepts booleans, leaves omission undefined, and rejects non-booleans", (_, schema) => {
    expect(schema.parse({ engine: { auto_approve: true } }).engine?.auto_approve).toBe(true);
    expect(schema.parse({ engine: { auto_approve: false } }).engine?.auto_approve).toBe(false);
    expect(schema.parse({ engine: {} }).engine?.auto_approve).toBeUndefined();
    expect(schema.safeParse({ engine: { auto_approve: "true" } }).success).toBe(false);
    expect(schema.safeParse({ engine: { auto_approve: 1 } }).success).toBe(false);
  });

  test("ResolvedConfigSchema defaults an omitted auto_approve to false", () => {
    const engine = ResolvedConfigSchema.shape.engine.parse({
      max_concurrent_agents: 2,
      max_concurrent_gates: 1,
      worktree_root: "/tmp/worktrees",
    });
    expect(engine.auto_approve).toBe(false);
  });
});

describe("engine.auto_pr schemas", () => {
  test.each([
    ["GlobalConfigInputSchema", GlobalConfigInputSchema],
    ["RepoGatesConfigSchema", RepoGatesConfigSchema],
  ])("%s accepts booleans, leaves omission undefined, and rejects non-booleans", (_, schema) => {
    expect(schema.parse({ engine: { auto_pr: true } }).engine?.auto_pr).toBe(true);
    expect(schema.parse({ engine: { auto_pr: false } }).engine?.auto_pr).toBe(false);
    expect(schema.parse({ engine: {} }).engine?.auto_pr).toBeUndefined();
    expect(schema.safeParse({ engine: { auto_pr: "true" } }).success).toBe(false);
    expect(schema.safeParse({ engine: { auto_pr: 1 } }).success).toBe(false);
  });

  test("EngineConfigSchema and ResolvedConfigSchema default an omitted auto_pr to false", () => {
    const engine = {
      max_concurrent_agents: 2,
      max_concurrent_gates: 1,
      worktree_root: "/tmp/worktrees",
    };
    expect(EngineConfigSchema.parse(engine).auto_pr).toBe(false);
    expect(ResolvedConfigSchema.shape.engine.parse(engine).auto_pr).toBe(false);
    expect(EngineConfigSchema.safeParse({ ...engine, auto_pr: "yes" }).success).toBe(false);
  });

  test("StateFileSchema accepts an optional boolean auto_pr", () => {
    expect(StateFileSchema.parse({ ...baseState, auto_pr: true }).auto_pr).toBe(true);
    expect(StateFileSchema.parse({ ...baseState, auto_pr: false }).auto_pr).toBe(false);
    expect("auto_pr" in StateFileSchema.parse(baseState)).toBe(false);
    expect(StateFileSchema.safeParse({ ...baseState, auto_pr: "true" }).success).toBe(false);
  });
});

describe("engine.e2e_auto_heal schemas", () => {
  test.each([
    ["GlobalConfigInputSchema", GlobalConfigInputSchema],
    ["RepoGatesConfigSchema", RepoGatesConfigSchema],
  ])("%s accepts booleans, leaves omission undefined, and rejects non-booleans", (_, schema) => {
    expect(schema.parse({ engine: { e2e_auto_heal: true } }).engine?.e2e_auto_heal).toBe(true);
    expect(schema.parse({ engine: { e2e_auto_heal: false } }).engine?.e2e_auto_heal).toBe(false);
    expect(schema.parse({ engine: {} }).engine?.e2e_auto_heal).toBeUndefined();
    expect(schema.safeParse({ engine: { e2e_auto_heal: "false" } }).success).toBe(false);
  });

  test("ResolvedConfigSchema defaults an omitted e2e_auto_heal to true", () => {
    const engine = ResolvedConfigSchema.shape.engine.parse({
      max_concurrent_agents: 2,
      max_concurrent_gates: 1,
      worktree_root: "/tmp/worktrees",
    });
    expect(engine.e2e_auto_heal).toBe(true);
  });
});

describe("E2E healing and verification state", () => {
  const healing = {
    phase: "reviewing",
    attempts: 3,
    investigated: true,
    skip_review: false,
    last_error: "reviewer rejected",
    fix_commit: "fix-sha",
    review_history: [{ attempt: 2, ref: "review-ref", approved: false, issues: ["missing test"] }],
    worktree: { path: "/tmp/heal", branch: "pato/run-1/e2e-heal-abc" },
  };
  const metadata = {
    verified_head: "head-sha",
    gate_fingerprint: "fingerprint",
    last_log: "e2e.abc.gate.a1.log",
    healing,
  };

  test("parses legacy state without verification or healing metadata", () => {
    const parsed = StateFileSchema.parse({
      ...baseState,
      e2e_gates: {
        status: "failed",
        results: [],
        repos: { api: { status: "failed", results: [] } },
      },
    });
    expect(parsed.e2e_gates).toEqual({
      status: "failed",
      results: [],
      repos: { api: { status: "failed", results: [] } },
    });
    expect(StateFileSchema.parse(baseState).e2e_gates).toEqual({ status: "pending", results: [] });
  });

  test("preserves single-repo healing metadata", () => {
    const e2eGates = { status: "failed", results: [], ...metadata };
    const parsed = StateFileSchema.parse({ ...baseState, e2e_gates: e2eGates });
    expect(parsed.e2e_gates).toEqual(e2eGates as typeof parsed.e2e_gates);
  });

  test("preserves per-repo healing metadata in multi-repo state", () => {
    const e2eGates = {
      status: "failed",
      results: [],
      repos: {
        api: { status: "failed", results: [], ...metadata },
        web: {
          status: "passed",
          results: [],
          verified_head: "web-sha",
          gate_fingerprint: "web-fingerprint",
          healing: { phase: "healed", attempts: 1, investigated: false },
        },
      },
    };
    const parsed = StateFileSchema.parse({ ...baseState, e2e_gates: e2eGates });
    expect(parsed.e2e_gates).toEqual(e2eGates as typeof parsed.e2e_gates);
  });

  test("rejects invalid healing values and empty metadata", () => {
    const valid = { phase: "building", attempts: 0, investigated: false };
    expect(E2eHealingStateSchema.safeParse(valid).success).toBe(true);
    for (const invalid of [
      { phase: "done" },
      { attempts: -1 },
      { attempts: 1.5 },
      { worktree: { path: "", branch: "b" } },
      { worktree: { path: "/tmp/heal", branch: "" } },
    ]) {
      expect(E2eHealingStateSchema.safeParse({ ...valid, ...invalid }).success).toBe(false);
    }
    for (const field of ["verified_head", "gate_fingerprint", "last_log"]) {
      expect(
        RepoE2eGatesStateSchema.safeParse({ status: "passed", results: [], [field]: "" }).success,
      ).toBe(false);
    }
  });
});

describe("per-plan state preserved by the planner", () => {
  const repos = {
    default: { path: "/tmp/repo", base_branch: "main", feature_branch: "feat/run-1" },
  };

  test("StateFileSchema accepts an optional non-empty discussion_id", () => {
    expect(StateFileSchema.parse({ ...baseState, discussion_id: "disc-1" }).discussion_id).toBe(
      "disc-1",
    );
    expect("discussion_id" in StateFileSchema.parse(baseState)).toBe(false);
    expect(StateFileSchema.safeParse({ ...baseState, discussion_id: "" }).success).toBe(false);
  });

  test("createInitialPlanningState sets discussion_id only when provided", () => {
    const options = { runId: "run-1", repos };
    expect(createInitialPlanningState({ ...options, discussionId: "disc-1" }).discussion_id).toBe(
      "disc-1",
    );
    expect(createInitialPlanningState({ ...options, discussion_id: "disc-2" }).discussion_id).toBe(
      "disc-2",
    );
    expect("discussion_id" in createInitialPlanningState(options)).toBe(false);
  });

  test("createInitialPlanningState sets auto_pr only when provided", () => {
    const options = { runId: "run-1", repos };
    expect(createInitialPlanningState({ ...options, autoPr: true }).auto_pr).toBe(true);
    expect(createInitialPlanningState({ ...options, auto_pr: false }).auto_pr).toBe(false);
    expect("auto_pr" in createInitialPlanningState(options)).toBe(false);
  });

  test.each([
    ["awaiting_approval", 0, true],
    ["awaiting_approval", 0, false],
    ["awaiting_approval", 0, undefined],
    ["planning_failed", 1, true],
  ] as const)(
    "runPlanner preserves per-plan fields on %s (exit %i, auto_pr %p)",
    async (status, exitCode, autoPr) => {
      const dir = mkdtempSync(join(tmpdir(), "pato-discussion-id-"));
      try {
        const statePath = join(dir, "state.json");
        const runRepos = { default: { ...repos.default, path: dir } };
        writeStateAtomic(
          statePath,
          createInitialPlanningState({
            runId: "run-1",
            repos: runRepos,
            discussionId: "disc-1",
            autoPr,
          }),
        );
        const rawOutput = JSON.stringify({
          run_id: "run-1",
          base_branch: "main",
          feature_branch: "feat/run-1",
          tasks: [{ id: "t1", title: "Task 1", instructions: "Do the thing" }],
        });
        const planning = runPlanner({
          runDir: dir,
          runId: "run-1",
          spec: "Do the thing",
          repos: runRepos,
          isSingleRepo: true,
          globalConfigPath: join(dir, "config.yaml"),
          gatesConfigPath: join(dir, "gates.yaml"),
          adapters: new AdapterRegistry([
            { name: "pi", run: async () => ({ exitCode, rawOutput, timedOut: false }) },
          ]),
        });

        if (exitCode === 0) await planning;
        else await expect(planning).rejects.toThrow("Planner failed");

        const state = readStateFile(statePath);
        expect(state.status).toBe(status);
        expect(state.discussion_id).toBe("disc-1");
        expect(state.auto_pr).toBe(autoPr);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("StateFileSchema sync state", () => {
  const syncRepo = {
    alias: "api",
    status: "synced" as const,
    base_branch: "main",
    feature_branch: "feat/run-1",
  };
  const sync = { status: "running", strategy: "rebase", started_at: "2026-01-02T00:00:00.000Z" };

  test("leaves sync absent on legacy state and accepts null", () => {
    expect("sync" in StateFileSchema.parse(baseState)).toBe(false);
    expect(StateFileSchema.parse({ ...baseState, sync: null }).sync).toBeNull();
  });

  test.each(["running", "completed", "failed"])("defaults the fields of a %s sync", (status) => {
    const parsed = StateFileSchema.parse({
      ...baseState,
      sync: { ...sync, status, repos: [syncRepo] },
    });

    expect(parsed.sync).toEqual({
      status,
      strategy: "rebase",
      started_at: "2026-01-02T00:00:00.000Z",
      finished_at: null,
      ok: null,
      repos: [
        {
          ...syncRepo,
          previous_sha: null,
          new_sha: null,
          conflicted_files: [],
          resolved_files: [],
        },
      ],
    });
    expect(SyncStateSchema.parse(sync).repos).toEqual([]);
  });

  test("preserves every populated field", () => {
    const full = {
      status: "failed",
      strategy: "merge",
      started_at: "2026-01-02T00:00:00.000Z",
      finished_at: "2026-01-02T00:05:00.000Z",
      ok: false,
      repos: [
        {
          ...syncRepo,
          status: "conflict",
          previous_sha: "aaaaaaa",
          new_sha: "bbbbbbb",
          conflicted_files: ["conflicted.ts"],
          resolved_files: ["resolved.ts"],
          error: "repo failed",
        },
      ],
      sync_log: "/tmp/sync.log",
      error: "sync failed",
      pid: 4242,
    };

    expect<unknown>(StateFileSchema.parse({ ...baseState, sync: full }).sync).toEqual(full);
    const nulls = { ...sync, sync_log: null, error: null, pid: null };
    expect(SyncStateSchema.parse(nulls)).toMatchObject(nulls);
  });

  test.each<[string, Record<string, unknown>]>([
    ["status", { status: "pending" }],
    ["strategy", { strategy: "squash" }],
    ["zero pid", { pid: 0 }],
    ["negative pid", { pid: -1 }],
    ["fractional pid", { pid: 1.5 }],
    ["repo status", { repos: [{ ...syncRepo, status: "running" }] }],
    ["repo alias", { repos: [{ ...syncRepo, alias: "" }] }],
    ["repo base_branch", { repos: [{ ...syncRepo, base_branch: "" }] }],
    ["repo feature_branch", { repos: [{ ...syncRepo, feature_branch: "" }] }],
    ["missing repo fields", { repos: [{ alias: "api" }] }],
  ])("rejects an invalid %s", (_name, invalid) => {
    const result = StateFileSchema.safeParse({ ...baseState, sync: { ...sync, ...invalid } });
    expect(result.success).toBe(false);
  });
});
