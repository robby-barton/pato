/**
 * Read-only data layer for the `pato ui` HTTP API: run discovery, detail serialization, and
 * per-repo branch or merged-commit diffs. Nothing here writes to the runs directory or to a git
 * repository.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveRunsDir } from "../config.ts";
import { calculateWaves } from "../engine/dag.ts";
import { branchExists, runGit } from "../engine/git.ts";
import { resolveStoredPrMetadata } from "../engine/pr.ts";
import { formatShortIds, RunIdError, resolveRunId } from "../engine/run-id.ts";
import { readStateFile } from "../engine/runner.ts";
import {
  type PrMetadata,
  type ReposMap,
  type RepoTarget,
  type RunStage,
  type RunStatus,
  type StateFile,
  type SyncStatus,
  type Task,
  type TaskState,
  type TaskStatus,
  TaskStatusSchema,
  type TasksFile,
  TasksFileSchema,
} from "../schemas.ts";

export class UiApiError extends Error {
  readonly status: 400 | 404 | 409 | 415 | 500;
  readonly code: string;

  constructor(status: UiApiError["status"], code: string, message: string) {
    super(message);
    this.name = "UiApiError";
    this.status = status;
    this.code = code;
  }
}

export type UiDisplayStatus = RunStatus | "merged";
export type UiTaskCounts = Record<TaskStatus | "total", number>;

export interface UiRunSummary {
  id: string;
  short_id: string;
  goal: string;
  status: RunStatus;
  display_status: UiDisplayStatus;
  stage: RunStage;
  repos: ReposMap | null;
  repo_label: string;
  repo_root: string | null;
  wave_count: number;
  task_counts: UiTaskCounts;
  started_at: string;
  updated_at: string;
  merged_at: string | null;
  pr: PrMetadata | null;
  sync_status?: SyncStatus;
}

export interface UiTasksFile extends Omit<TasksFile, "tasks"> {
  waves: string[][];
  tasks: Array<Task & { wave: number; state: TaskState | null }>;
}

export interface UiRunDetail {
  id: string;
  short_id: string;
  goal: string;
  display_status: UiDisplayStatus;
  pr: PrMetadata | null;
  state: StateFile;
  tasks_file: UiTasksFile | null;
}

export interface ResolvedUiRun {
  runId: string;
  dirName: string;
  runDir: string;
  state: StateFile;
  shortId: string;
  tasksFile: TasksFile | null;
}

export interface UiRepoDiff {
  repo: string;
  path: string;
  base_branch: string;
  feature_branch: string;
  available: boolean;
  diff: string;
  reason?: string;
}

/** Rejects identifiers that could escape a directory or be read as a command-line option. */
export function assertSafeId(raw: string, label: string): string {
  if (raw.trim() === "" || raw === "." || raw.startsWith("-") || /\.\.|[/\\\p{Cc}]/u.test(raw)) {
    throw new UiApiError(400, "INVALID_ID", `Invalid ${label}`);
  }
  return raw;
}

export function resolveUiRunsRoot(
  options?: Readonly<{ runsDir?: string; globalConfigPath?: string }>,
): string {
  return (
    options?.runsDir ??
    resolveRunsDir({
      globalConfigPath: options?.globalConfigPath ?? process.env.PATO_GLOBAL_CONFIG,
    })
  );
}

export function readTasksFileSafe(runDir: string): TasksFile | null {
  try {
    const raw = readFileSync(join(runDir, "tasks.json"), "utf-8");
    return TasksFileSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}

interface StoredRun {
  dirName: string;
  runDir: string;
  state: StateFile;
}

function readStoredRuns(runsRoot: string): { runs: StoredRun[]; shortIds: Map<string, string> } {
  const runs: StoredRun[] = [];
  for (const dirName of existsSync(runsRoot) ? readdirSync(runsRoot) : []) {
    const runDir = join(runsRoot, dirName);
    try {
      // `statSync` follows symlinked run directories.
      if (!statSync(runDir).isDirectory()) continue;
      runs.push({ dirName, runDir, state: readStateFile(join(runDir, "state.json")) });
    } catch {
      // Skip dangling links and missing or corrupt state.json files.
    }
  }
  return { runs, shortIds: formatShortIds(runs.map((run) => run.state.run_id)) };
}

function readGoal(runDir: string): string {
  try {
    for (const rawLine of readFileSync(join(runDir, "spec.md"), "utf-8").split("\n")) {
      const line = rawLine
        .trim()
        .replace(/^#+\s*/, "")
        .replace(/\s+/g, " ")
        .trim();
      if (line) return line;
    }
  } catch {
    // A missing or unreadable spec has no goal.
  }
  return "-";
}

/** Task IDs per wave; empty when a hand-edited tasks.json no longer forms a valid DAG. */
function computeWaves(tasks: Task[]): string[][] {
  try {
    return calculateWaves(tasks).map((wave) => wave.map((task) => task.id));
  } catch {
    return [];
  }
}

function displayStatus(state: StateFile): UiDisplayStatus {
  return state.status === "completed" && state.merged_at !== null ? "merged" : state.status;
}

/** The run's PR as persisted in state.json; never asks `gh`, so reads work offline. */
function storedPr(state: StateFile): PrMetadata | null {
  const { pr } = resolveStoredPrMetadata(state);
  // URL-only state predates PR metadata, so the run's merge is the only record of its state.
  const isLegacy = !state.pr && !state.prs;
  return pr && isLegacy && state.merged_at !== null ? { ...pr, state: "merged" } : pr;
}

/** Repo aliases for multi-repo or named-repo runs, otherwise the repo directory name. */
function repoLabel(repos: ReposMap | undefined, repoRoot: string | undefined): string {
  const aliases = Object.keys(repos ?? {});
  if (aliases.length > 1 || (aliases.length === 1 && aliases[0] !== "default")) {
    return aliases.join(",");
  }
  const path = repoRoot ?? repos?.default?.path;
  return path ? basename(path) : "-";
}

function countTasks(tasks: StateFile["tasks"]): UiTaskCounts {
  const keys = ["total", ...TaskStatusSchema.options];
  const counts = Object.fromEntries(keys.map((key) => [key, 0])) as UiTaskCounts;
  for (const task of Object.values(tasks)) {
    counts.total++;
    counts[task.status]++;
  }
  return counts;
}

function summarizeRun(
  runDir: string,
  state: StateFile,
  shortId: string,
  tasksFile: TasksFile | null,
): UiRunSummary {
  const repos = state.repos ?? tasksFile?.repos;
  const repoRoot = state.repo_root ?? tasksFile?.repo_root;
  return {
    id: state.run_id,
    short_id: shortId,
    goal: readGoal(runDir),
    status: state.status,
    display_status: displayStatus(state),
    stage: state.stage,
    repos: repos ?? null,
    repo_label: repoLabel(repos, repoRoot),
    repo_root: repoRoot ?? null,
    wave_count: tasksFile ? computeWaves(tasksFile.tasks).length : 0,
    task_counts: countTasks(state.tasks),
    started_at: state.started_at,
    updated_at: state.updated_at,
    merged_at: state.merged_at,
    pr: storedPr(state),
    ...(state.sync ? { sync_status: state.sync.status } : {}),
  };
}

export function listUiRuns(runsRoot: string): UiRunSummary[] {
  const { runs, shortIds } = readStoredRuns(runsRoot);
  return runs
    .map(({ runDir, state }) =>
      summarizeRun(runDir, state, shortIds.get(state.run_id)!, readTasksFileSafe(runDir)),
    )
    .sort((a, b) => b.started_at.localeCompare(a.started_at) || b.id.localeCompare(a.id));
}

export function getUiRunSummary(runsRoot: string, rawRunId: string): UiRunSummary {
  const { runDir, state, shortId, tasksFile } = resolveUiRun(runsRoot, rawRunId);
  return summarizeRun(runDir, state, shortId, tasksFile);
}

export function resolveUiRun(runsRoot: string, rawRunId: string): ResolvedUiRun {
  const input = assertSafeId(rawRunId, "run ID");
  const { runs, shortIds } = readStoredRuns(runsRoot);
  let run = runs.find((candidate) => candidate.dirName === input);
  if (!run) {
    try {
      const runId = resolveRunId(
        input,
        runs.map((candidate) => candidate.state.run_id),
      );
      run = runs.find((candidate) => candidate.state.run_id === runId)!;
    } catch (err) {
      if (!(err instanceof RunIdError)) throw err;
      throw new UiApiError(err.code === "NOT_FOUND" ? 404 : 400, err.code, err.message);
    }
  }
  const { dirName, runDir, state } = run;
  return {
    runId: state.run_id,
    dirName,
    runDir,
    state,
    shortId: shortIds.get(state.run_id)!,
    tasksFile: readTasksFileSafe(runDir),
  };
}

function serializeTasksFile(tasksFile: TasksFile, state: StateFile): UiTasksFile {
  const waves = computeWaves(tasksFile.tasks);
  return {
    ...tasksFile,
    waves,
    tasks: tasksFile.tasks.map((task) => ({
      ...task,
      wave: waves.findIndex((wave) => wave.includes(task.id)),
      state: state.tasks[task.id] ?? null,
    })),
  };
}

export function getUiRunDetail(runsRoot: string, rawRunId: string): UiRunDetail {
  const { runId, runDir, shortId, state, tasksFile } = resolveUiRun(runsRoot, rawRunId);
  return {
    id: runId,
    short_id: shortId,
    goal: readGoal(runDir),
    display_status: displayStatus(state),
    pr: storedPr(state),
    state,
    tasks_file: tasksFile ? serializeTasksFile(tasksFile, state) : null,
  };
}

function resolveDiffRepos({ state, tasksFile }: ResolvedUiRun): ReposMap {
  const recorded = tasksFile?.repos ?? state.repos;
  if (recorded && Object.keys(recorded).length > 0) return recorded;
  // Legacy single-repo runs record their branches only in tasks.json.
  if (!tasksFile) return {};
  return {
    default: {
      path: state.repo_root ?? tasksFile.repo_root ?? "",
      base_branch: tasksFile.base_branch,
      feature_branch: tasksFile.feature_branch,
    },
  };
}

/** Recorded SHAs come from a hand-editable file and end up on a git command line. */
const SHA_PATTERN = /^[0-9a-fA-F]{7,40}$/;

async function diffRepo(
  repo: string,
  target: RepoTarget,
  state: StateFile,
  isSingleRepo: boolean,
): Promise<UiRepoDiff> {
  const { path, base_branch, feature_branch } = target;
  const result = { repo, path, base_branch, feature_branch };
  const unavailable = (reason: string): UiRepoDiff => ({
    ...result,
    available: false,
    diff: "",
    reason,
  });

  if (!existsSync(path)) return unavailable(`Repository path "${path}" does not exist`);

  let range: string;
  const merged =
    state.merged_at !== null ||
    state.merge_commit !== null ||
    Object.keys(state.merge_commits ?? {}).length > 0;
  if (merged) {
    // The live branches have moved on or are gone, so diff what the merge recorded.
    const mergeCommit =
      state.merge_commits?.[repo] ?? (isSingleRepo ? state.merge_commit : undefined);
    const mergeBase = state.merge_bases?.[repo] ?? (isSingleRepo ? state.merge_base : undefined);
    if (!mergeCommit) return unavailable("No merge commit recorded for this repo");
    if ([mergeCommit, mergeBase].some((sha) => sha && !SHA_PATTERN.test(sha))) {
      return unavailable("Recorded merge commit SHA is invalid");
    }
    range = `${mergeBase || `${mergeCommit}^1`}..${mergeCommit}`;
  } else {
    for (const branch of [base_branch, feature_branch]) {
      if (!(await branchExists(path, branch))) return unavailable(`Branch "${branch}" not found`);
    }
    range = `refs/heads/${base_branch}...refs/heads/${feature_branch}`;
  }
  const res = await runGit(["--no-optional-locks", "diff", "--no-color", range], path);
  if (res.exitCode !== 0) return unavailable(`git diff failed: ${res.stderr.trim()}`);
  return { ...result, available: true, diff: res.stdout };
}

export async function getUiRunDiff(
  runsRoot: string,
  rawRunId: string,
  rawRepo?: string,
): Promise<{ run_id: string; diffs: UiRepoDiff[] }> {
  const repo = rawRepo === undefined ? undefined : assertSafeId(rawRepo, "repo");
  const run = resolveUiRun(runsRoot, rawRunId);
  const repos = resolveDiffRepos(run);
  if (repo !== undefined && !Object.hasOwn(repos, repo)) {
    throw new UiApiError(404, "NOT_FOUND", `Repo "${repo}" not found in run`);
  }
  const selected = Object.entries(repos).filter(([alias]) => repo === undefined || alias === repo);
  const isSingleRepo = Object.keys(repos).length === 1;
  return {
    run_id: run.runId,
    diffs: await Promise.all(
      selected.map(([alias, target]) => diffRepo(alias, target, run.state, isSingleRepo)),
    ),
  };
}
