/**
 * Builds the working directory and system prompt for a read-only discussion turn: general (no
 * repository), for a repository (pre-plan), or for an existing run. Run context is size-bounded
 * and points at log files by path instead of inlining them.
 */
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { getCurrentBranch, listGitWorktrees } from "../engine/git.ts";
import { discoverRunLogs } from "../engine/logs-discovery.ts";
import { resolveStoredPrMetadata } from "../engine/pr.ts";
import { truncatePromptContext } from "../prompts.ts";
import type { StateFile, TaskStatus, TasksFile } from "../schemas.ts";
import { type ResolvedUiRun, resolveUiRun, UiApiError } from "../ui/runs.ts";
import { canonicalizePath, type Discussion } from "./store.ts";

export interface DiscussionExecutionContext {
  cwd: string;
  systemPrompt: string;
  usedWorktree: boolean;
}

export interface BuildDiscussionContextOptions {
  runsRoot: string;
  /** Upper bound on the run-scoped system prompt length. */
  maxContextChars?: number;
  /** `"synthesize"` is for a tool-free turn: no exploration instructions or log paths. */
  mode?: "chat" | "synthesize";
}

const DEFAULT_MAX_CONTEXT_CHARS = 16_000;
const MAX_FAILURE_ITEM_CHARS = 1_200;

const INSTRUCTIONS = `You are a read-only architecture and scoping partner.

- Explore the code before answering, and cite the files you relied on.
- Discuss tradeoffs and recommend an approach.
- You are strictly read-only: never attempt to edit, create, or delete files, and never run commands that mutate the repository or system.`;

const GENERAL_INSTRUCTIONS = `You are an architecture and brainstorming partner.

- This discussion is not attached to a repository: you have no codebase or file access.
- Brainstorm, discuss tradeoffs, and recommend an approach.
- Never fabricate file paths or claim to have inspected local code.`;

const SYNTHESIS_INSTRUCTIONS = `You are writing a handoff document from a discussion.

- You have no tool or file access.
- Produce a self-contained handoff document solely from the provided context and transcript.
- Never fabricate file paths.`;

const ACTIVE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "running",
  "verifying",
  "investigating",
  "reviewing",
]);

/**
 * The run's most relevant existing worktree for `repoPath`: E2E healing, then task worktrees
 * (active first), then a checkout of the feature branch. Falls back to `repoPath`.
 */
export async function resolveRunWorktreeCwd(
  repoPath: string,
  state: StateFile,
  tasksFile: TasksFile | null,
): Promise<{ cwd: string; usedWorktree: boolean }> {
  const repos = tasksFile?.repos ?? state.repos ?? {};
  const target = canonicalizePath(repoPath);
  const tasks = Object.values(state.tasks).sort(
    (a, b) => Number(ACTIVE_STATUSES.has(b.status)) - Number(ACTIVE_STATUSES.has(a.status)),
  );
  const candidates: Array<{ repo?: string; path?: string | null }> = [
    { path: state.e2e_gates.healing?.worktree?.path },
    ...Object.entries(state.e2e_gates.repos ?? {}).map(([repo, { healing }]) => ({
      repo,
      path: healing?.worktree?.path,
    })),
    ...tasks.map((task) => ({ repo: task.repo ?? "default", path: task.worktree })),
  ];
  for (const { repo, path } of candidates) {
    const candidateRepo = repo === undefined ? undefined : repos[repo]?.path;
    // A multi-repo run's worktrees for other repositories are not this discussion's code.
    if (!path || (candidateRepo && canonicalizePath(candidateRepo) !== target)) continue;
    const cwd = resolve(repoPath, path);
    if (existsSync(join(cwd, ".git"))) return { cwd, usedWorktree: true };
  }

  const featureBranch = featureBranchFor(repoPath, state, tasksFile);
  if (featureBranch) {
    try {
      // The first entry is the primary checkout.
      const worktree = (await listGitWorktrees(repoPath))
        .slice(1)
        .find((entry) => entry.branch === `refs/heads/${featureBranch}` && existsSync(entry.path));
      if (worktree) return { cwd: worktree.path, usedWorktree: true };
    } catch {
      // `repoPath` is gone or no longer a git repository.
    }
  }
  return { cwd: repoPath, usedWorktree: false };
}

function featureBranchFor(
  repoPath: string,
  state: StateFile,
  tasksFile: TasksFile | null,
): string | undefined {
  const target = canonicalizePath(repoPath);
  const repo = Object.values(tasksFile?.repos ?? state.repos ?? {}).find(
    (entry) => canonicalizePath(entry.path) === target,
  );
  return repo?.feature_branch ?? tasksFile?.feature_branch;
}

async function repoSection(repoPath: string): Promise<string> {
  const branch = await getCurrentBranch(repoPath);
  return `## Repository

- Name: ${basename(repoPath)}
- Path: ${repoPath}
- Checked-out branch: ${branch ?? "unknown (detached HEAD)"}`;
}

function bounded(text: string, maxChars: number, label: string, path?: string): string {
  return truncatePromptContext(text, maxChars, { label, path }).text;
}

function readSpec(specPath: string): string {
  try {
    return readFileSync(specPath, "utf-8").trim() || "(spec.md is empty)";
  } catch {
    return "(spec.md not found)";
  }
}

function tasksOverview(state: StateFile, tasksFile: TasksFile | null): string {
  const planned = tasksFile?.tasks ?? Object.keys(state.tasks).map((id) => ({ id, title: "" }));
  const lines = planned.map(({ id, title }) => {
    const task = state.tasks[id];
    const repo = task?.repo && task.repo !== "default" ? ` (repo: ${task.repo})` : "";
    return `- ${id} [${task?.status ?? "pending"}] ${title}${repo}`.trimEnd();
  });
  return lines.join("\n") || "No tasks planned yet.";
}

/** Run errors, failed E2E gates, rejected latest reviews, and unmerged task errors. */
function failureSummaries(state: StateFile): string[] {
  const failures: Array<[string, string]> = [];
  if (state.error) failures.push(["Run error", state.error]);
  if (state.planning_error) failures.push(["Planning error", state.planning_error]);
  // Multi-repo runs aggregate every repo's results at the top level.
  for (const { repo, command, exit_code, output } of state.e2e_gates.results) {
    if (exit_code === 0) continue;
    const where = repo ? ` in ${repo}` : "";
    failures.push([`E2E gate \`${command}\`${where} (exit ${exit_code})`, output]);
  }
  const reviewed = [
    ...Object.entries(state.tasks).map(
      ([id, task]) => [`Task ${id}`, task.review_history] as const,
    ),
    ["E2E healing", state.e2e_gates.healing?.review_history] as const,
    ...Object.entries(state.e2e_gates.repos ?? {}).map(
      ([repo, { healing }]) => [`E2E healing (${repo})`, healing?.review_history] as const,
    ),
  ];
  for (const [label, history] of reviewed) {
    const review = history?.at(-1);
    if (!review || review.approved) continue;
    const issues = review.issues.map((issue) => `- ${issue}`).join("\n");
    failures.push([`${label} review rejected (attempt ${review.attempt})`, issues]);
  }
  for (const [id, task] of Object.entries(state.tasks)) {
    if (task.status !== "merged" && task.last_error) {
      failures.push([`Task ${id} last error`, task.last_error]);
    }
  }
  return failures.map(
    ([label, text]) =>
      `### ${label}\n\n${bounded(text.trim(), MAX_FAILURE_ITEM_CHARS, "failure output")}`,
  );
}

function prLines(state: StateFile): string {
  const { pr, prs } = resolveStoredPrMetadata(state);
  const entries = Object.keys(prs).length > 0 ? Object.entries(prs) : pr ? [["default", pr]] : [];
  // URL-only state predates PR metadata, so the run's merge is the only record of its state.
  const legacyMerged = !state.pr && !state.prs && state.merged_at !== null;
  return (entries as Array<[string, NonNullable<typeof pr>]>)
    .map(([repo, { url, state: prState }]) => {
      const label = repo === "default" ? "" : `${repo}: `;
      return `- ${label}${url} (${legacyMerged ? "merged" : prState})`;
    })
    .join("\n");
}

function runPrompt(
  repository: string,
  repoPath: string,
  run: ResolvedUiRun,
  worktree: { cwd: string; usedWorktree: boolean },
  maxChars: number,
  mode: NonNullable<BuildDiscussionContextOptions["mode"]>,
): string {
  const { runId, runDir, state, tasksFile } = run;
  const budget = (share: number) => Math.floor(maxChars * share);
  const location = worktree.usedWorktree
    ? `a run worktree: ${worktree.cwd}`
    : "the primary checkout (no run worktree exists), which may not contain the run's changes";
  const specPath = join(runDir, "spec.md");
  const pr = prLines(state);
  const failures = failureSummaries(state).join("\n\n");
  // Without tools there is nothing to read the logs with.
  const logs =
    mode === "chat" &&
    discoverRunLogs(runDir)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map((log) => `- ${log.path}`)
      .join("\n");

  const sections = [
    mode === "synthesize" ? SYNTHESIS_INSTRUCTIONS : INSTRUCTIONS,
    repository,
    `## Run

- Run ID: ${runId}
- Status: ${state.status}
- Stage: ${state.stage}
- Feature branch: ${featureBranchFor(repoPath, state, tasksFile) ?? "not yet planned"}
- Working directory: ${location}`,
    pr && `## Pull requests\n\n${bounded(pr, budget(0.05), "PR list")}`,
    `## Goal (spec.md)\n\n${bounded(readSpec(specPath), budget(0.18), "spec", specPath)}`,
    `## Tasks\n\n${bounded(tasksOverview(state, tasksFile), budget(0.18), "task list", join(runDir, "tasks.json"))}`,
    failures &&
      `## Latest failures\n\n${bounded(failures, budget(0.3), "failures", join(runDir, "state.json"))}`,
    logs &&
      `## Run logs (newest first, read on demand)\n\n${bounded(logs, budget(0.2), "log list", join(runDir, "logs"))}`,
  ];
  return bounded(sections.filter(Boolean).join("\n\n"), maxChars, "run context", runDir);
}

/** The run, or `null` when its directory has been pruned. */
function findRun(runsRoot: string, runId: string): ResolvedUiRun | null {
  try {
    return resolveUiRun(runsRoot, runId);
  } catch (err) {
    if (err instanceof UiApiError && err.status === 404) return null;
    throw err;
  }
}

export async function buildDiscussionContext(
  discussion: Discussion,
  options: BuildDiscussionContextOptions,
): Promise<DiscussionExecutionContext> {
  const { repoPath } = discussion;
  const mode = options.mode ?? "chat";
  // Only general discussions have no repository.
  if (repoPath === undefined) {
    const sessionDir = dirname(discussion.piSessionPath);
    const cwd = existsSync(sessionDir) ? sessionDir : tmpdir();
    const systemPrompt = mode === "synthesize" ? SYNTHESIS_INSTRUCTIONS : GENERAL_INSTRUCTIONS;
    return { cwd, usedWorktree: false, systemPrompt };
  }
  const repository = await repoSection(repoPath);
  const run = discussion.scope === "run" ? findRun(options.runsRoot, discussion.runId!) : null;
  if (!run) {
    const sections = [mode === "synthesize" ? SYNTHESIS_INSTRUCTIONS : INSTRUCTIONS, repository];
    if (discussion.scope === "run") {
      sections.push(
        `## Run\n\nRun ${discussion.runId} was pruned or deleted; its state and logs are no longer available.`,
      );
    }
    return { cwd: repoPath, usedWorktree: false, systemPrompt: sections.join("\n\n") };
  }
  const worktree = await resolveRunWorktreeCwd(repoPath, run.state, run.tasksFile);
  const maxChars = options.maxContextChars ?? DEFAULT_MAX_CONTEXT_CHARS;
  const systemPrompt = runPrompt(repository, repoPath, run, worktree, maxChars, mode);
  return { ...worktree, systemPrompt };
}
