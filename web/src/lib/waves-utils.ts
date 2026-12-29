/** Pure wave layout and per-task summary helpers for the Run Control Room. */
import type { TaskState, UiLogSummary, UiRunDetail, UiTaskItem } from "./types.ts";

export interface WaveColumn {
  waveIndex: number;
  label: string;
  tasks: UiTaskItem[];
}

export interface TaskReviewSummary {
  status: "approved" | "changes_requested" | "skipped" | "none";
  attempts: number;
  issueCount: number;
}

export type GateIndicator = "passed" | "failed" | "running" | "none";

/** Tasks whose dependencies can never be satisfied (e.g. cycles) share a final wave. */
function topologicalWaves(tasks: UiTaskItem[]): UiTaskItem[][] {
  const placed = new Set<string>();
  const waves: UiTaskItem[][] = [];
  let remaining = tasks;
  while (remaining.length > 0) {
    const ready = remaining.filter((task) => task.depends_on.every((id) => placed.has(id)));
    const wave = ready.length > 0 ? ready : remaining;
    waves.push(wave);
    for (const task of wave) placed.add(task.id);
    remaining = remaining.filter((task) => !placed.has(task.id));
  }
  return waves;
}

function groupTasks({ tasks_file, state }: UiRunDetail): UiTaskItem[][] {
  if (!tasks_file) {
    // Without tasks.json (planning or failed planning) only the recorded task states are known.
    const tasks = Object.entries(state.tasks).map(
      ([id, taskState]): UiTaskItem => ({
        id,
        title: id,
        depends_on: [],
        files: [],
        instructions: "",
        acceptance_criteria: [],
        repo: taskState.repo,
        wave: 0,
        state: taskState,
      }),
    );
    return [tasks];
  }
  if (tasks_file.waves.length === 0) return topologicalWaves(tasks_file.tasks);
  const byId = new Map(tasks_file.tasks.map((task) => [task.id, task]));
  return tasks_file.waves.map((ids) => ids.flatMap((id) => byId.get(id) ?? []));
}

export function buildWaveColumns(detail: UiRunDetail): WaveColumn[] {
  return groupTasks(detail)
    .filter((tasks) => tasks.length > 0)
    .map((tasks, waveIndex) => ({ waveIndex, label: `Wave ${waveIndex + 1}`, tasks }));
}

/** Builder logs win over other roles, then the highest attempt, then the newest file. */
function compareModelLogs(a: UiLogSummary, b: UiLogSummary): number {
  return (
    Number(a.role === "builder") - Number(b.role === "builder") ||
    (a.attempt ?? 0) - (b.attempt ?? 0) ||
    a.mtime.localeCompare(b.mtime)
  );
}

export function extractTaskModels(logs: UiLogSummary[]): Record<string, string> {
  const models: Record<string, string> = {};
  // Ascending order, so that the preferred log is assigned last.
  for (const log of [...logs].sort(compareModelLogs)) {
    if (log.task !== null && log.actual_model) models[log.task] = log.actual_model;
  }
  return models;
}

export function extractPlannerModel(logs: UiLogSummary[]): string | null {
  const latest = logs
    .filter((log) => log.role === "planner" && log.task === null && log.actual_model)
    .sort((a, b) => a.mtime.localeCompare(b.mtime))
    .at(-1);
  return latest?.actual_model ?? null;
}

export function summarizeTaskReview(state: TaskState | null): TaskReviewSummary {
  const history = state?.review_history ?? [];
  const latest = history.at(-1);
  let status: TaskReviewSummary["status"] = "none";
  if (state?.skip_review) status = "skipped";
  else if (latest) status = latest.approved ? "approved" : "changes_requested";
  return { status, attempts: history.length, issueCount: latest?.issues.length ?? 0 };
}

/** How the runner records a failed verification gate in `last_error`. */
const GATE_FAILURE = /^(Command: |Verification gates failed)/;

/**
 * Infers the task's latest gate outcome; the API has no per-task gate result.
 * `logs` must be this task's logs only.
 */
export function summarizeGateIndicator(
  state: TaskState | null,
  logs: UiLogSummary[],
): GateIndicator {
  if (!state) return "none";
  if (state.status === "verifying") return "running";
  if (state.status === "reviewing" || state.status === "merged") return "passed";
  if (GATE_FAILURE.test(state.last_error ?? "")) return "failed";
  // The reviewer only runs on a build whose gates passed.
  const latest = logs
    .filter((log) => log.role === "builder" || log.role === "reviewer")
    .sort((a, b) => a.mtime.localeCompare(b.mtime))
    .at(-1);
  return latest?.role === "reviewer" ? "passed" : "none";
}
