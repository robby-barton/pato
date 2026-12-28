import { describe, expect, test } from "bun:test";
import {
  E2eGatesStateSchema,
  E2eGateResultSchema,
  RepoE2eGatesStateSchema,
  StateFileSchema,
  type RepoE2eGatesState,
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
