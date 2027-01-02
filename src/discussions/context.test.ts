import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runGit } from "../engine/git.ts";
import { createInitialState, writeStateAtomic } from "../engine/runner.ts";
import type { StateFile, TasksFile } from "../schemas.ts";
import { buildDiscussionContext, resolveRunWorktreeCwd } from "./context.ts";
import { createDiscussion, type Discussion } from "./store.ts";

const RUN_ID = "20270101-101010-add-widgets";
const FEATURE_BRANCH = "feat/add-widgets";

let tmp: string;
let repo: string;
let runsRoot: string;
let runDir: string;

async function git(...args: string[]): Promise<void> {
  const res = await runGit(args, repo);
  expect(res.exitCode).toBe(0);
}

async function addWorktree(name: string, branch: string): Promise<string> {
  const path = join(tmp, "worktrees", name);
  await git("worktree", "add", "-b", branch, path);
  return path;
}

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "pato-context-")));
  repo = join(tmp, "widget-repo");
  runsRoot = join(tmp, "runs");
  runDir = join(runsRoot, RUN_ID);
  mkdirSync(repo, { recursive: true });
  await git("init", "-b", "trunk");
  await git(
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  );
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function makeTasksFile(ids: string[] = ["t1", "t2"]): TasksFile {
  return {
    run_id: RUN_ID,
    base_branch: "trunk",
    feature_branch: FEATURE_BRANCH,
    repo_root: repo,
    tasks: ids.map((id) => ({
      id,
      title: `Title of ${id}`,
      instructions: "Do it",
      depends_on: [],
      files: [],
      acceptance_criteria: [],
    })),
  };
}

function writeRun(state: StateFile, tasksFile: TasksFile | null = makeTasksFile()): void {
  writeStateAtomic(join(runDir, "state.json"), state);
  if (tasksFile) writeFileSync(join(runDir, "tasks.json"), JSON.stringify(tasksFile));
}

function makeState(tasksFile: TasksFile = makeTasksFile()): StateFile {
  return createInitialState(tasksFile, "partial_failure");
}

function writeLog(name: string, content: string, mtime: string): string {
  const path = join(runDir, "logs", name);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  writeFileSync(path, content);
  utimesSync(path, new Date(mtime), new Date(mtime));
  return path;
}

function discuss(scope: "repo" | "run"): Discussion {
  return createDiscussion(join(tmp, "discussions"), {
    scope,
    repoPath: repo,
    runId: scope === "run" ? RUN_ID : undefined,
  });
}

describe("general context", () => {
  test("runs in the session directory with no repository or code access", async () => {
    const discussion = createDiscussion(join(tmp, "discussions"), { scope: "general" });

    const context = await buildDiscussionContext(discussion, { runsRoot });

    expect(context.cwd).toBe(dirname(discussion.piSessionPath));
    expect(context.usedWorktree).toBe(false);
    expect(context.systemPrompt).toContain("not attached to a repository");
    expect(context.systemPrompt).toContain("Never fabricate file paths");
    expect(context.systemPrompt).not.toContain("## Repository");
    expect(context.systemPrompt).not.toContain("branch");
  });

  test("falls back to the temp directory when the session directory is gone", async () => {
    const discussion = createDiscussion(join(tmp, "discussions"), { scope: "general" });
    rmSync(dirname(discussion.piSessionPath), { recursive: true });

    const context = await buildDiscussionContext(discussion, { runsRoot });

    expect(context.cwd).toBe(tmpdir());
  });
});

describe("repo-scoped context", () => {
  test("uses the repo as cwd and describes it with read-only instructions", async () => {
    const context = await buildDiscussionContext(discuss("repo"), { runsRoot });

    expect(context.cwd).toBe(repo);
    expect(context.usedWorktree).toBe(false);
    expect(context.systemPrompt).toContain("Name: widget-repo");
    expect(context.systemPrompt).toContain(`Path: ${repo}`);
    expect(context.systemPrompt).toContain("Checked-out branch: trunk");
    expect(context.systemPrompt).toContain("strictly read-only");
    expect(context.systemPrompt).toContain("never attempt to edit");
  });
});

describe("resolveRunWorktreeCwd", () => {
  test("prefers the healing worktree, then active tasks, then other task worktrees", async () => {
    const done = await addWorktree("done", "task/done");
    const active = await addWorktree("active", "task/active");
    const healing = await addWorktree("healing", "task/healing");
    const state = makeState();
    Object.assign(state.tasks.t1!, { status: "merged", worktree: done });
    Object.assign(state.tasks.t2!, { status: "running", worktree: active });
    state.e2e_gates.healing = {
      phase: "building",
      attempts: 1,
      investigated: false,
      worktree: { path: healing, branch: "task/healing" },
    };

    const resolveCwd = () => resolveRunWorktreeCwd(repo, state, makeTasksFile());
    expect(await resolveCwd()).toEqual({ cwd: healing, usedWorktree: true });
    await git("worktree", "remove", healing);
    expect(await resolveCwd()).toEqual({ cwd: active, usedWorktree: true });
    await git("worktree", "remove", active);
    expect(await resolveCwd()).toEqual({ cwd: done, usedWorktree: true });
    await git("worktree", "remove", done);
    expect(await resolveCwd()).toEqual({ cwd: repo, usedWorktree: false });
  });

  test("finds a registered worktree for the feature branch", async () => {
    const feature = await addWorktree("feature", FEATURE_BRANCH);

    expect(await resolveRunWorktreeCwd(repo, makeState(), makeTasksFile())).toEqual({
      cwd: feature,
      usedWorktree: true,
    });
    rmSync(feature, { recursive: true });
    expect(await resolveRunWorktreeCwd(repo, makeState(), null)).toEqual({
      cwd: repo,
      usedWorktree: false,
    });
  });

  test("ignores another repo's worktrees in a multi-repo run", async () => {
    const other = await addWorktree("other", "task/other");
    const mine = await addWorktree("mine", "task/mine");
    const target = (path: string) => ({ path, base_branch: "trunk", feature_branch: "feat/x" });
    const tasksFile = {
      ...makeTasksFile(),
      repos: { api: target(join(tmp, "api")), app: target(repo) },
    };
    const state = makeState();
    state.e2e_gates.repos = {
      api: {
        status: "failed",
        results: [],
        healing: {
          phase: "building",
          attempts: 1,
          investigated: false,
          worktree: { path: other, branch: "task/other" },
        },
      },
    };
    Object.assign(state.tasks.t1!, { repo: "api", status: "running", worktree: other });
    Object.assign(state.tasks.t2!, { repo: "app", worktree: mine });

    expect(await resolveRunWorktreeCwd(repo, state, tasksFile)).toEqual({
      cwd: mine,
      usedWorktree: true,
    });
  });
});

describe("synthesize mode", () => {
  function expectSynthesisInstructions(systemPrompt: string): void {
    expect(systemPrompt).toContain("no tool or file access");
    expect(systemPrompt).toContain(
      "self-contained handoff document solely from the provided context and transcript",
    );
    expect(systemPrompt).toContain("Never fabricate file paths");
    expect(systemPrompt).not.toContain("Explore the code before answering");
    expect(systemPrompt).not.toContain("strictly read-only");
    expect(systemPrompt).not.toContain("brainstorming partner");
  }

  const synthesize = (discussion: Discussion) =>
    buildDiscussionContext(discussion, { runsRoot, mode: "synthesize" });

  test("replaces the general instructions and keeps the session cwd", async () => {
    const discussion = createDiscussion(join(tmp, "discussions"), { scope: "general" });

    const context = await synthesize(discussion);

    expect(context.cwd).toBe(dirname(discussion.piSessionPath));
    expectSynthesisInstructions(context.systemPrompt);
    expect(context.systemPrompt).not.toContain("## Repository");
  });

  test("keeps the repository section for repo discussions", async () => {
    const context = await synthesize(discuss("repo"));

    expect(context.cwd).toBe(repo);
    expectSynthesisInstructions(context.systemPrompt);
    expect(context.systemPrompt).toContain("## Repository");
    expect(context.systemPrompt).toContain(`Path: ${repo}`);
    expect(context.systemPrompt).not.toContain("## Run");
  });

  test("keeps the repository section and notice for a pruned run", async () => {
    const context = await synthesize(discuss("run"));

    expectSynthesisInstructions(context.systemPrompt);
    expect(context.systemPrompt).toContain("Checked-out branch: trunk");
    expect(context.systemPrompt).toContain(`Run ${RUN_ID} was pruned or deleted`);
  });

  test("keeps run context but omits the run logs", async () => {
    const worktree = await addWorktree("t2", "task/t2");
    const state = makeState();
    state.pr = { url: "https://github.com/acme/widgets/pull/42", number: 42, state: "draft" };
    Object.assign(state.tasks.t2!, { status: "blocked", worktree, last_error: "gate lint failed" });
    writeRun(state);
    writeFileSync(join(runDir, "spec.md"), "Widgets must spin.\n");
    const log = writeLog("daemon.log", "", "2027-01-01T00:00:00Z");

    const context = await synthesize(discuss("run"));

    expect(context.cwd).toBe(worktree);
    expect(context.usedWorktree).toBe(true);
    expectSynthesisInstructions(context.systemPrompt);
    for (const expected of [
      "## Repository",
      "Name: widget-repo",
      "## Run\n",
      `Run ID: ${RUN_ID}`,
      "## Pull requests",
      "/pull/42 (draft)",
      "## Goal (spec.md)\n\nWidgets must spin.",
      "## Tasks",
      "- t2 [blocked] Title of t2",
      "## Latest failures",
      "gate lint failed",
    ]) {
      expect(context.systemPrompt).toContain(expected);
    }
    expect(context.systemPrompt).not.toContain("## Run logs");
    expect(context.systemPrompt).not.toContain(log);
  });
});

describe("run-scoped context", () => {
  test("summarizes status, tasks, failures, PR, and log paths from the run worktree", async () => {
    const worktree = await addWorktree("t2", "task/t2");
    const state = makeState();
    state.error = "run-level explosion";
    state.planning_error = "planner hiccup";
    state.pr = { url: "https://github.com/acme/widgets/pull/42", number: 42, state: "draft" };
    state.e2e_gates = {
      status: "failed",
      results: [
        { command: "bun run passing", exit_code: 0, output: "all-good-output" },
        { command: "bun run e2e", exit_code: 3, output: "e2e-assertion-failed" },
      ],
    };
    Object.assign(state.tasks.t1!, {
      status: "merged",
      last_error: "stale-merged-error",
      review_history: [
        { attempt: 1, ref: "r1", approved: false, issues: ["fixed-since"] },
        { attempt: 2, ref: "r2", approved: true, issues: [] },
      ],
    });
    Object.assign(state.tasks.t2!, {
      status: "blocked",
      worktree,
      last_error: "gate lint failed",
      review_history: [{ attempt: 4, ref: "r4", approved: false, issues: ["missing-null-check"] }],
    });
    writeRun(state);
    writeFileSync(join(runDir, "spec.md"), "# Add widgets\n\nWidgets must spin.\n");
    const builderLog = writeLog("t2.builder.1.jsonl", "secret-log-body", "2027-01-01T00:00:00Z");
    const daemonLog = writeLog("daemon.log", "secret-log-body", "2027-01-02T00:00:00Z");

    const context = await buildDiscussionContext(discuss("run"), { runsRoot });

    expect(context.cwd).toBe(worktree);
    expect(context.usedWorktree).toBe(true);
    for (const expected of [
      "strictly read-only",
      "Name: widget-repo",
      "Checked-out branch: trunk",
      `Feature branch: ${FEATURE_BRANCH}`,
      `Run ID: ${RUN_ID}`,
      "Status: partial_failure",
      "Stage: done",
      "Widgets must spin.",
      "- t1 [merged] Title of t1",
      "- t2 [blocked] Title of t2",
      "run-level explosion",
      "planner hiccup",
      "E2E gate `bun run e2e` (exit 3)",
      "e2e-assertion-failed",
      "Task t2 review rejected (attempt 4)",
      "missing-null-check",
      "gate lint failed",
      "https://github.com/acme/widgets/pull/42 (draft)",
      `- ${daemonLog}\n- ${builderLog}`,
    ]) {
      expect(context.systemPrompt).toContain(expected);
    }
    for (const unexpected of [
      "all-good-output",
      "fixed-since",
      "stale-merged-error",
      "secret-log-body",
    ]) {
      expect(context.systemPrompt).not.toContain(unexpected);
    }
  });

  test("falls back to the repo and tolerates a missing spec and tasks.json", async () => {
    const state = makeState();
    Object.assign(state.tasks.t1!, { worktree: join(tmp, "worktrees", "pruned") });
    writeRun(state, null);

    const context = await buildDiscussionContext(discuss("run"), { runsRoot });

    expect(context.cwd).toBe(repo);
    expect(context.usedWorktree).toBe(false);
    expect(context.systemPrompt).toContain("(spec.md not found)");
    expect(context.systemPrompt).toContain("- t1 [pending]");
  });

  test("notes a pruned run directory and falls back to the repo", async () => {
    const context = await buildDiscussionContext(discuss("run"), { runsRoot });

    expect(context.cwd).toBe(repo);
    expect(context.usedWorktree).toBe(false);
    expect(context.systemPrompt).toContain(`Run ${RUN_ID} was pruned or deleted`);
    expect(context.systemPrompt).toContain("Checked-out branch: trunk");
  });

  test("stays within the size budget and keeps every section when inputs are huge", async () => {
    const tasksFile = makeTasksFile(Array.from({ length: 400 }, (_, index) => `task${index}`));
    const state = makeState(tasksFile);
    state.error = "E".repeat(50_000);
    state.pr = { url: "https://github.com/acme/widgets/pull/7", number: 7, state: "open" };
    state.e2e_gates.results = Array.from({ length: 30 }, (_, index) => ({
      command: `gate-${index}`,
      exit_code: 1,
      output: "output line\n".repeat(5_000),
    }));
    for (const task of Object.values(state.tasks)) task.last_error = "boom\n".repeat(1_000);
    writeRun(state, tasksFile);
    writeFileSync(join(runDir, "spec.md"), "spec line\n".repeat(5_000));
    for (let index = 0; index < 300; index++) {
      writeLog(`task${index}.builder.1.jsonl`, "", "2027-01-01T00:00:00Z");
    }
    const newest = writeLog("daemon.log", "", "2027-01-02T00:00:00Z");

    const discussion = discuss("run");
    const { systemPrompt } = await buildDiscussionContext(discussion, { runsRoot });

    expect(systemPrompt.length).toBeLessThanOrEqual(16_000);
    for (const label of ["spec", "task list", "failure output", "failures", "log list"]) {
      expect(systemPrompt).toMatch(new RegExp(`truncated: omitted .* of ${label}\\b`));
    }
    expect(systemPrompt).toContain("/pull/7 (open)");
    expect(systemPrompt).toContain(newest);

    const small = await buildDiscussionContext(discussion, { runsRoot, maxContextChars: 2_000 });
    expect(small.systemPrompt.length).toBeLessThanOrEqual(2_000);
    expect(small.systemPrompt).toContain("truncated");
  });
});
