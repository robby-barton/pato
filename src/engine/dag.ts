import type { Task, TasksFile } from "../schemas.ts";

export type DagErrorCode = "DUPLICATE_TASK_ID" | "MISSING_DEPENDENCY" | "CYCLE_DETECTED";

export class DagError extends Error {
  readonly code: DagErrorCode;

  constructor(code: DagErrorCode, message: string) {
    super(message);
    this.name = "DagError";
    this.code = code;
  }
}

export interface AutoSerializedEdge {
  /** Earlier task that must complete first */
  from: string;
  /** Later task that now depends on `from` */
  to: string;
  /** Normalized file paths shared by both tasks */
  sharedFiles: string[];
}

export interface PreparedDag {
  tasks: Task[];
  waves: Task[][];
  autoSerialized: AutoSerializedEdge[];
}

function normalizeFilePath(filePath: string): string {
  return filePath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .trim();
}

function cloneTasks(tasks: Task[]): Task[] {
  return tasks.map((task) => ({
    ...task,
    depends_on: [...new Set(task.depends_on)],
    files: [...task.files],
    acceptance_criteria: [...task.acceptance_criteria],
    ...(task.approach_and_constraints !== undefined
      ? { approach_and_constraints: [...task.approach_and_constraints] }
      : {}),
  }));
}

/**
 * Validates that task IDs are unique, all `depends_on` references exist,
 * and the dependency graph is acyclic. Throws `DagError` on violation.
 */
export function validateDag(tasks: Task[]): void {
  const taskMap = new Map<string, Task>();
  for (const task of tasks) {
    if (taskMap.has(task.id)) {
      throw new DagError("DUPLICATE_TASK_ID", `Duplicate task ID: "${task.id}"`);
    }
    taskMap.set(task.id, task);
  }

  for (const task of tasks) {
    for (const depId of task.depends_on) {
      if (!taskMap.has(depId)) {
        throw new DagError(
          "MISSING_DEPENDENCY",
          `Task "${task.id}" depends on unknown task "${depId}"`,
        );
      }
      if (depId === task.id) {
        throw new DagError("CYCLE_DETECTED", `Cycle detected: task "${task.id}" depends on itself`);
      }
    }
  }

  // Kahn's algorithm for cycle detection
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const task of tasks) {
    const uniqueDeps = new Set(task.depends_on);
    inDegree.set(task.id, uniqueDeps.size);
    if (!dependents.has(task.id)) {
      dependents.set(task.id, []);
    }
    for (const depId of uniqueDeps) {
      const list = dependents.get(depId) ?? [];
      list.push(task.id);
      dependents.set(depId, list);
    }
  }

  const queue: string[] = [];
  for (const task of tasks) {
    if (inDegree.get(task.id) === 0) {
      queue.push(task.id);
    }
  }

  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift()!;
    visited++;
    for (const next of dependents.get(current) ?? []) {
      const remaining = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) {
        queue.push(next);
      }
    }
  }

  if (visited !== tasks.length) {
    const cyclicIds = tasks.filter((t) => (inDegree.get(t.id) ?? 0) > 0).map((t) => t.id);
    throw new DagError(
      "CYCLE_DETECTED",
      `Cycle detected in task dependencies involving: ${cyclicIds.join(", ")}`,
    );
  }
}

/**
 * Checks whether `ancestorId` is a transitive dependency (ancestor) of `nodeId`.
 */
function isAncestor(
  ancestorId: string,
  nodeId: string,
  depsByTask: Map<string, Set<string>>,
): boolean {
  const visited = new Set<string>();
  const stack = [...(depsByTask.get(nodeId) ?? [])];

  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === ancestorId) {
      return true;
    }
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    for (const parent of depsByTask.get(current) ?? []) {
      if (!visited.has(parent)) {
        stack.push(parent);
      }
    }
  }

  return false;
}

/**
 * Validates the DAG and auto-serializes any pair of tasks that share paths in `files`
 * when neither task is already an ancestor of the other.
 * Injects `B.depends_on.push(A.id)` based on array order (`index(A) < index(B)`).
 */
export function serializeFileOverlaps(tasks: Task[]): {
  tasks: Task[];
  autoSerialized: AutoSerializedEdge[];
} {
  validateDag(tasks);

  const cloned = cloneTasks(tasks);
  const depsByTask = new Map<string, Set<string>>();
  const filesByTask = new Map<string, Set<string>>();

  for (const task of cloned) {
    depsByTask.set(task.id, new Set(task.depends_on));
    filesByTask.set(
      task.id,
      new Set(task.files.map(normalizeFilePath).filter((p) => p.length > 0)),
    );
  }

  const autoSerialized: AutoSerializedEdge[] = [];

  for (let i = 0; i < cloned.length; i++) {
    const taskA = cloned[i]!;
    const filesA = filesByTask.get(taskA.id)!;
    if (filesA.size === 0) {
      continue;
    }

    for (let j = i + 1; j < cloned.length; j++) {
      const taskB = cloned[j]!;
      const filesB = filesByTask.get(taskB.id)!;
      if (filesB.size === 0) {
        continue;
      }

      if ((taskA.repo ?? "default") !== (taskB.repo ?? "default")) {
        continue;
      }

      const sharedFiles: string[] = [];
      for (const file of filesA) {
        if (filesB.has(file)) {
          sharedFiles.push(file);
        }
      }

      if (sharedFiles.length === 0) {
        continue;
      }

      const aBeforeB = isAncestor(taskA.id, taskB.id, depsByTask);
      const bBeforeA = isAncestor(taskB.id, taskA.id, depsByTask);

      if (!aBeforeB && !bBeforeA) {
        taskB.depends_on.push(taskA.id);
        depsByTask.get(taskB.id)!.add(taskA.id);
        autoSerialized.push({
          from: taskA.id,
          to: taskB.id,
          sharedFiles: sharedFiles.sort(),
        });
      }
    }
  }

  return { tasks: cloned, autoSerialized };
}

/**
 * Groups tasks into topological execution waves.
 * Wave 0 contains tasks with no dependencies; Wave k contains tasks whose
 * deepest dependency is in Wave k - 1.
 */
export function calculateWaves(tasks: Task[]): Task[][] {
  validateDag(tasks);

  const taskMap = new Map<string, Task>(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, number>();

  const getWaveIndex = (taskId: string): number => {
    const cached = memo.get(taskId);
    if (cached !== undefined) {
      return cached;
    }
    const task = taskMap.get(taskId)!;
    let wave = 0;
    for (const depId of task.depends_on) {
      wave = Math.max(wave, getWaveIndex(depId) + 1);
    }
    memo.set(taskId, wave);
    return wave;
  };

  const waves: Task[][] = [];
  for (const task of tasks) {
    const waveIdx = getWaveIndex(task.id);
    while (waves.length <= waveIdx) {
      waves.push([]);
    }
    waves[waveIdx]!.push(task);
  }

  return waves;
}

/**
 * Runs full DAG preparation: validation, file-overlap auto-serialization, and wave calculation.
 */
export function prepareDag(tasks: Task[]): PreparedDag {
  const { tasks: serializedTasks, autoSerialized } = serializeFileOverlaps(tasks);
  const waves = calculateWaves(serializedTasks);
  return {
    tasks: serializedTasks,
    waves,
    autoSerialized,
  };
}

/**
 * Returns all transitive downstream task IDs that depend (directly or indirectly) on `taskId`.
 */
export function getDownstreamTaskIds(tasks: Task[], taskId: string): string[] {
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    for (const depId of task.depends_on) {
      const list = dependents.get(depId) ?? [];
      list.push(task.id);
      dependents.set(depId, list);
    }
  }

  const visited = new Set<string>();
  const queue = [...(dependents.get(taskId) ?? [])];
  const result: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) {
      continue;
    }
    visited.add(current);
    result.push(current);
    for (const next of dependents.get(current) ?? []) {
      if (!visited.has(next)) {
        queue.push(next);
      }
    }
  }

  return result;
}

/**
 * Renders a human-readable `plan.md` summary from a validated `TasksFile` and prepared DAG.
 */
export function renderPlanMarkdown(tasksFile: TasksFile, prepared: PreparedDag): string {
  const repoEntries = Object.entries(tasksFile.repos ?? {});
  const isMultiRepo = repoEntries.length > 1;
  const lines: string[] = [
    `# Pato Plan: ${tasksFile.run_id}`,
    "",
    `- **Base Branch:** \`${tasksFile.base_branch}\``,
    `- **Feature Branch:** \`${tasksFile.feature_branch}\``,
  ];
  if (isMultiRepo) {
    lines.push("- **Target Repositories:**");
    for (const [alias, repo] of repoEntries) {
      lines.push(
        `  - \`${alias}\`: \`${repo.path}\` (base: \`${repo.base_branch}\`, feature: \`${repo.feature_branch}\`)`,
      );
    }
  }
  lines.push(
    `- **Total Tasks:** ${prepared.tasks.length}`,
    `- **Execution Waves:** ${prepared.waves.length}`,
    "",
  );

  if (prepared.autoSerialized.length > 0) {
    lines.push("## Auto-Serialized File Overlaps", "");
    for (const edge of prepared.autoSerialized) {
      lines.push(
        `- \`${edge.to}\` now depends on \`${edge.from}\` (shared files: ${edge.sharedFiles
          .map((f) => `\`${f}\``)
          .join(", ")})`,
      );
    }
    lines.push("");
  }

  for (let i = 0; i < prepared.waves.length; i++) {
    const wave = prepared.waves[i]!;
    lines.push(`## Wave ${i + 1}`, "");
    for (const task of wave) {
      const deps =
        task.depends_on.length > 0 ? task.depends_on.map((d) => `\`${d}\``).join(", ") : "none";
      const files = task.files.length > 0 ? task.files.map((f) => `\`${f}\``).join(", ") : "none";
      lines.push(`### ${task.id}: ${task.title}`);
      lines.push(`- **Depends on:** ${deps}`);
      if (isMultiRepo) {
        lines.push(`- **Repo:** \`${task.repo ?? "default"}\``);
      }
      lines.push(`- **Files:** ${files}`);
      if (task.approach_and_constraints?.length) {
        lines.push("- **Approach & Constraints:**");
        for (const item of task.approach_and_constraints) {
          lines.push(`  - ${item}`);
        }
      }
      if (task.acceptance_criteria.length > 0) {
        lines.push("- **Acceptance Criteria:**");
        for (const criterion of task.acceptance_criteria) {
          lines.push(`  - ${criterion}`);
        }
      }
      lines.push("");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
