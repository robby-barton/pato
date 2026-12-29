import { describe, expect, test } from "bun:test";
import {
  calculateWaves,
  DagError,
  getDownstreamTaskIds,
  prepareDag,
  renderPlanMarkdown,
  serializeFileOverlaps,
  validateDag,
} from "../src/engine/dag.ts";
import type { Task, TasksFile } from "../src/schemas.ts";

function makeTask(id: string, opts: Partial<Omit<Task, "id">> = {}): Task {
  return {
    id,
    title: opts.title ?? `Task ${id}`,
    depends_on: opts.depends_on ?? [],
    files: opts.files ?? [],
    instructions: opts.instructions ?? `Implement ${id}`,
    acceptance_criteria: opts.acceptance_criteria ?? [`${id} works`],
    ...(opts.approach_and_constraints !== undefined
      ? { approach_and_constraints: opts.approach_and_constraints }
      : {}),
  };
}

describe("validateDag", () => {
  test("accepts a valid acyclic DAG", () => {
    const tasks = [
      makeTask("t1"),
      makeTask("t2"),
      makeTask("t3", { depends_on: ["t1", "t2"] }),
      makeTask("t4", { depends_on: ["t3"] }),
    ];
    expect(() => validateDag(tasks)).not.toThrow();
  });

  test("rejects duplicate task IDs", () => {
    const tasks = [makeTask("t1"), makeTask("t1")];
    expect(() => validateDag(tasks)).toThrow(DagError);
    try {
      validateDag(tasks);
    } catch (err) {
      expect(err).toBeInstanceOf(DagError);
      expect((err as DagError).code).toBe("DUPLICATE_TASK_ID");
    }
  });

  test("rejects missing dependency IDs", () => {
    const tasks = [makeTask("t1"), makeTask("t2", { depends_on: ["t99"] })];
    expect(() => validateDag(tasks)).toThrow(DagError);
    try {
      validateDag(tasks);
    } catch (err) {
      expect(err).toBeInstanceOf(DagError);
      expect((err as DagError).code).toBe("MISSING_DEPENDENCY");
      expect((err as Error).message).toContain("t99");
    }
  });

  test("detects self-dependency cycle", () => {
    const tasks = [makeTask("t1", { depends_on: ["t1"] })];
    expect(() => validateDag(tasks)).toThrow(DagError);
    try {
      validateDag(tasks);
    } catch (err) {
      expect((err as DagError).code).toBe("CYCLE_DETECTED");
    }
  });

  test("detects direct and multi-node cycles", () => {
    const twoNode = [
      makeTask("t1", { depends_on: ["t2"] }),
      makeTask("t2", { depends_on: ["t1"] }),
    ];
    expect(() => validateDag(twoNode)).toThrow(/Cycle detected/);

    const threeNode = [
      makeTask("t0"),
      makeTask("t1", { depends_on: ["t3"] }),
      makeTask("t2", { depends_on: ["t1"] }),
      makeTask("t3", { depends_on: ["t2"] }),
    ];
    try {
      validateDag(threeNode);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DagError);
      expect((err as DagError).code).toBe("CYCLE_DETECTED");
      expect((err as Error).message).toContain("t1");
      expect((err as Error).message).toContain("t2");
      expect((err as Error).message).toContain("t3");
    }
  });
});

describe("serializeFileOverlaps", () => {
  test("auto-serializes independent tasks that share files in array order", () => {
    const tasks = [
      makeTask("t1", { files: ["src/auth.ts", "src/utils.ts"] }),
      makeTask("t2", { files: ["src/db.ts"] }),
      makeTask("t3", { files: ["./src/auth.ts"] }),
    ];

    const { tasks: serialized, autoSerialized } = serializeFileOverlaps(tasks);

    // Input tasks should not be mutated
    expect(tasks[2]!.depends_on).toEqual([]);

    expect(serialized[0]!.depends_on).toEqual([]);
    expect(serialized[1]!.depends_on).toEqual([]);
    expect(serialized[2]!.depends_on).toEqual(["t1"]);
    expect(autoSerialized).toEqual([{ from: "t1", to: "t3", sharedFiles: ["src/auth.ts"] }]);
  });

  test("does not inject redundant edge when one task is already an ancestor", () => {
    const tasks = [
      makeTask("t1", { files: ["src/shared.ts"] }),
      makeTask("t2", { depends_on: ["t1"], files: ["src/mid.ts"] }),
      makeTask("t3", { depends_on: ["t2"], files: ["src/shared.ts"] }),
    ];

    const { tasks: serialized, autoSerialized } = serializeFileOverlaps(tasks);
    expect(autoSerialized).toEqual([]);
    expect(serialized[2]!.depends_on).toEqual(["t2"]);
  });

  test("does not create cycle when later task is already an ancestor of earlier task", () => {
    const tasks = [
      makeTask("t1", { depends_on: ["t2"], files: ["src/shared.ts"] }),
      makeTask("t2", { files: ["src/shared.ts"] }),
    ];

    const { tasks: serialized, autoSerialized } = serializeFileOverlaps(tasks);
    expect(autoSerialized).toEqual([]);
    expect(serialized[0]!.depends_on).toEqual(["t2"]);
    expect(serialized[1]!.depends_on).toEqual([]);
    expect(() => validateDag(serialized)).not.toThrow();
  });

  test("dynamically tracks reachability to avoid cycles across multi-pair overlaps", () => {
    // t1 depends on t3 (so t3 -> t1)
    // t1 and t2 share x.ts => t2 gets dependency on t1 (so t3 -> t1 -> t2)
    // t2 and t3 share y.ts => t3 is NOW an ancestor of t2, so no edge t2 -> t3 should be added!
    const tasks = [
      makeTask("t1", { depends_on: ["t3"], files: ["src/x.ts"] }),
      makeTask("t2", { files: ["src/x.ts", "src/y.ts"] }),
      makeTask("t3", { files: ["src/y.ts"] }),
    ];

    const { tasks: serialized, autoSerialized } = serializeFileOverlaps(tasks);
    expect(autoSerialized).toEqual([{ from: "t1", to: "t2", sharedFiles: ["src/x.ts"] }]);
    expect(() => validateDag(serialized)).not.toThrow();
  });

  test("serializes three tasks sharing the same file into sequential waves", () => {
    const tasks = [
      makeTask("t1", { files: ["src/index.ts"] }),
      makeTask("t2", { files: ["src/index.ts"] }),
      makeTask("t3", { files: ["src/index.ts"] }),
    ];

    const prepared = prepareDag(tasks);
    expect(prepared.waves.map((w) => w.map((t) => t.id))).toEqual([["t1"], ["t2"], ["t3"]]);
  });
});

describe("calculateWaves & prepareDag", () => {
  test("computes topological waves for a diamond DAG", () => {
    const tasks = [
      makeTask("t1", { files: ["a.ts"] }),
      makeTask("t2", { depends_on: ["t1"], files: ["b.ts"] }),
      makeTask("t3", { depends_on: ["t1"], files: ["c.ts"] }),
      makeTask("t4", { depends_on: ["t2", "t3"], files: ["d.ts"] }),
      makeTask("t5", { files: ["e.ts"] }),
    ];

    const waves = calculateWaves(tasks);
    expect(waves.map((w) => w.map((t) => t.id))).toEqual([["t1", "t5"], ["t2", "t3"], ["t4"]]);
  });

  test("getDownstreamTaskIds finds all transitive dependents", () => {
    const tasks = [
      makeTask("t1"),
      makeTask("t2", { depends_on: ["t1"] }),
      makeTask("t3", { depends_on: ["t2"] }),
      makeTask("t4", { depends_on: ["t1"] }),
      makeTask("t5"),
    ];

    const downstream = getDownstreamTaskIds(tasks, "t1").sort();
    expect(downstream).toEqual(["t2", "t3", "t4"]);
    expect(getDownstreamTaskIds(tasks, "t5")).toEqual([]);
  });

  test("prepareDag clones approach_and_constraints and leaves it absent on legacy tasks", () => {
    const items = ["Reuse cloneTasks", "Keep it under 25 LOC"];
    const tasks = [makeTask("t1", { approach_and_constraints: items }), makeTask("t2")];

    const prepared = prepareDag(tasks);

    expect(prepared.tasks[0]!.approach_and_constraints).toEqual(items);
    expect(prepared.tasks[0]!.approach_and_constraints).not.toBe(items);
    expect(prepared.tasks[1]!.approach_and_constraints).toBeUndefined();
    expect(Object.hasOwn(prepared.tasks[1]!, "approach_and_constraints")).toBe(false);
  });

  test("renderPlanMarkdown places Approach & Constraints directly above Acceptance Criteria", () => {
    const prepared = prepareDag([
      makeTask("t1", {
        approach_and_constraints: ["Reuse the renderer", "No new frameworks"],
        acceptance_criteria: ["Plan shows bullets"],
      }),
    ]);
    const tasksFile: TasksFile = {
      run_id: "approach-run",
      base_branch: "main",
      feature_branch: "feat/approach-run",
      tasks: prepared.tasks,
    };

    expect(renderPlanMarkdown(tasksFile, prepared)).toContain(
      [
        "- **Files:** none",
        "- **Approach & Constraints:**",
        "  - Reuse the renderer",
        "  - No new frameworks",
        "- **Acceptance Criteria:**",
        "  - Plan shows bullets",
      ].join("\n"),
    );
  });

  test("renderPlanMarkdown omits Approach & Constraints when absent or empty", () => {
    const prepared = prepareDag([makeTask("t1"), makeTask("t2", { approach_and_constraints: [] })]);
    const tasksFile: TasksFile = {
      run_id: "no-approach-run",
      base_branch: "main",
      feature_branch: "feat/no-approach-run",
      tasks: prepared.tasks,
    };

    const md = renderPlanMarkdown(tasksFile, prepared);
    expect(md).not.toContain("Approach & Constraints");
    expect(md).toContain("- **Files:** none\n- **Acceptance Criteria:**\n  - t1 works");
    expect(md).toContain("- **Files:** none\n- **Acceptance Criteria:**\n  - t2 works");
  });

  test("renderPlanMarkdown renders waves and auto-serialization notes", () => {
    const tasks = [
      makeTask("t1", { title: "First", files: ["src/shared.ts"] }),
      makeTask("t2", { title: "Second", files: ["src/shared.ts"] }),
    ];
    const prepared = prepareDag(tasks);
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      tasks: prepared.tasks,
    };

    const md = renderPlanMarkdown(tasksFile, prepared);
    expect(md).toContain("# Pato Plan: 20261227-120000-test");
    expect(md).toContain("## Auto-Serialized File Overlaps");
    expect(md).toContain("`t2` now depends on `t1`");
    expect(md).toContain("## Wave 1");
    expect(md).toContain("## Wave 2");
  });
});
