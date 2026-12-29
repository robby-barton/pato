import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/engine/git.ts";
import { computeRunHash } from "../src/engine/run-id.ts";
import { type StateFileInput, StateFileSchema, type TaskStatus } from "../src/schemas.ts";
import {
  assertSafeId,
  getUiRunDetail,
  getUiRunDiff,
  listUiRuns,
  resolveUiRun,
  resolveUiRunsRoot,
  UiApiError,
} from "../src/ui/runs.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pato-ui-runs-"));
  tempDirs.push(dir);
  return dir;
}

function taskState(status: TaskStatus) {
  return {
    status,
    attempts: 1,
    investigated: false,
    worktree: null,
    commit_sha: null,
    last_error: null,
  };
}

interface RunFixture {
  state?: Partial<StateFileInput>;
  tasksFile?: unknown;
  spec?: string;
}

function writeRun(runsRoot: string, runId: string, fixture: RunFixture = {}): string {
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const state = StateFileSchema.parse({
    run_id: runId,
    status: "awaiting_approval",
    pid: null,
    started_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    tasks: {},
    ...fixture.state,
  });
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state));
  if (fixture.tasksFile !== undefined) {
    writeFileSync(join(runDir, "tasks.json"), JSON.stringify(fixture.tasksFile));
  }
  if (fixture.spec !== undefined) {
    writeFileSync(join(runDir, "spec.md"), fixture.spec);
  }
  return runDir;
}

function task(id: string, extra: Record<string, unknown> = {}) {
  return { id, title: `Title ${id}`, instructions: `Do ${id}`, ...extra };
}

function tasksFile(runId: string, extra: Record<string, unknown> = {}) {
  return {
    run_id: runId,
    base_branch: "main",
    feature_branch: "feat/x",
    tasks: [task("t1")],
    ...extra,
  };
}

function apiError(status: number, code: string) {
  return expect.objectContaining({ name: "UiApiError", status, code });
}

async function git(repo: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, repo);
  expect(res.exitCode).toBe(0);
  return res.stdout;
}

/** Repo whose `feat/x` adds `feature.txt`, while `main` moves on with `main-only.txt`. */
async function initRepo(): Promise<string> {
  const repo = tempDir();
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
  const commit = async (file: string) => {
    writeFileSync(join(repo, file), `content of ${file}\n`);
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", file);
  };
  await commit("README.md");
  await git(repo, "checkout", "-b", "feat/x");
  await commit("feature.txt");
  await git(repo, "checkout", "main");
  await commit("main-only.txt");
  return repo;
}

describe("assertSafeId", () => {
  test.each(["", "   ", ".", "..", "../x", "a..b", "a/b", "a\\b", "a\0b", "a\nb", "-x"])(
    "rejects %j",
    (raw) => {
      expect(() => assertSafeId(raw, "run ID")).toThrow(UiApiError);
    },
  );

  test("returns safe IDs unchanged", () => {
    expect(assertSafeId("20260101-000000-add-v1.2", "run ID")).toBe("20260101-000000-add-v1.2");
  });
});

test("resolveUiRunsRoot prefers an explicit runsDir", () => {
  expect(resolveUiRunsRoot({ runsDir: "/explicit/runs" })).toBe("/explicit/runs");
});

describe("listUiRuns", () => {
  test("returns an empty list for a missing root", () => {
    expect(listUiRuns(join(tempDir(), "missing"))).toEqual([]);
  });

  test("sorts newest-first and summarizes runs, skipping unreadable ones", () => {
    const root = tempDir();
    writeRun(root, "a-newest", {
      state: {
        status: "completed",
        stage: "done",
        merged_at: "2026-03-02T00:00:00.000Z",
        started_at: "2026-03-01T00:00:00.000Z",
        updated_at: "2026-03-03T00:00:00.000Z",
        repo_root: "/src/widgets",
        tasks: {
          t1: taskState("merged"),
          t2: taskState("merged"),
          t3: taskState("blocked"),
          t4: taskState("pending"),
        },
      },
      spec: "\n##\n#  Add   the widget  \nmore\n",
      tasksFile: tasksFile("a-newest", {
        tasks: [
          task("t1"),
          task("t2", { depends_on: ["t1"] }),
          task("t3", { depends_on: ["t2"] }),
          task("t4"),
        ],
      }),
    });
    const repos = {
      api: { path: "/src/api", base_branch: "main", feature_branch: "f" },
      web: { path: "/src/web", base_branch: "main", feature_branch: "f" },
    };
    writeRun(root, "z-older", { state: { repos } });
    writeRun(root, "b-older", { state: { status: "completed" } });

    const linkTarget = writeRun(tempDir(), "linked", {
      state: { started_at: "2026-02-01T00:00:00.000Z" },
    });
    symlinkSync(linkTarget, join(root, "linked"));

    mkdirSync(join(root, "corrupt"));
    writeFileSync(join(root, "corrupt", "state.json"), "{nope");
    mkdirSync(join(root, "empty"));
    writeFileSync(join(root, "stray-file"), "x");

    const runs = listUiRuns(root);
    expect(runs.map((run) => run.id)).toEqual(["a-newest", "linked", "z-older", "b-older"]);
    expect(runs[0]).toEqual({
      id: "a-newest",
      short_id: computeRunHash("a-newest").slice(0, 7),
      goal: "Add the widget",
      status: "completed",
      display_status: "merged",
      stage: "done",
      repos: null,
      repo_label: "widgets",
      repo_root: "/src/widgets",
      wave_count: 3,
      task_counts: {
        total: 4,
        pending: 1,
        running: 0,
        verifying: 0,
        investigating: 0,
        reviewing: 0,
        merged: 2,
        blocked: 1,
      },
      started_at: "2026-03-01T00:00:00.000Z",
      updated_at: "2026-03-03T00:00:00.000Z",
      merged_at: "2026-03-02T00:00:00.000Z",
    });
    expect(runs[2]).toMatchObject({ goal: "-", repos, repo_label: "api,web", wave_count: 0 });
    expect(runs[3]?.display_status).toBe("completed");
  });
});

describe("resolveUiRun", () => {
  test("resolves full IDs, renamed directories, and short-hash prefixes", () => {
    const root = tempDir();
    writeRun(root, "run-one");
    writeRun(root, "renamed-dir", { state: { run_id: "run-two" } });

    expect(resolveUiRun(root, "run-one").runId).toBe("run-one");
    expect(resolveUiRun(root, "renamed-dir").runId).toBe("run-two");
    expect(resolveUiRun(root, "run-two").dirName).toBe("renamed-dir");
    const prefix = computeRunHash("run-two").slice(0, 5);
    expect(resolveUiRun(root, prefix)).toMatchObject({
      runId: "run-two",
      runDir: join(root, "renamed-dir"),
      shortId: computeRunHash("run-two").slice(0, 7),
      tasksFile: null,
    });
  });

  test("maps invalid, unknown, and too-short inputs to API errors", () => {
    const root = tempDir();
    writeRun(root, "run-one");

    for (const raw of ["../x", "a/b", ".."]) {
      expect(() => resolveUiRun(root, raw)).toThrow(apiError(400, "INVALID_ID"));
    }
    expect(() => resolveUiRun(root, "no-such-run")).toThrow(apiError(404, "NOT_FOUND"));
    expect(() => resolveUiRun(root, "abc")).toThrow(apiError(400, "PREFIX_TOO_SHORT"));
  });
});

describe("getUiRunDetail", () => {
  test("serializes state and task metadata with waves", () => {
    const root = tempDir();
    writeRun(root, "run-one", {
      state: { tasks: { t1: taskState("reviewing") } },
      spec: "# Goal line\n",
      tasksFile: tasksFile("run-one", {
        tasks: [
          task("t2", { depends_on: ["t1"], files: ["b.ts"], acceptance_criteria: ["works"] }),
          task("t1", { approach_and_constraints: ["Keep it small"] }),
        ],
      }),
    });

    const detail = getUiRunDetail(root, "run-one");
    expect(detail).toMatchObject({
      id: "run-one",
      short_id: computeRunHash("run-one").slice(0, 7),
      goal: "Goal line",
      display_status: "awaiting_approval",
    });
    expect(detail.state.tasks.t1?.status).toBe("reviewing");
    expect(detail.tasks_file).toMatchObject({
      run_id: "run-one",
      base_branch: "main",
      feature_branch: "feat/x",
      waves: [["t1"], ["t2"]],
    });
    const [second, first] = detail.tasks_file!.tasks;
    expect(second).toEqual({
      id: "t2",
      title: "Title t2",
      instructions: "Do t2",
      repo: "default",
      depends_on: ["t1"],
      files: ["b.ts"],
      acceptance_criteria: ["works"],
      wave: 1,
      state: null,
    });
    expect(first).toMatchObject({
      approach_and_constraints: ["Keep it small"],
      wave: 0,
      state: { status: "reviewing" },
    });
  });

  test("returns a null tasks_file when tasks.json is absent or invalid", () => {
    const root = tempDir();
    writeRun(root, "no-tasks");
    writeRun(root, "bad-tasks", { tasksFile: { run_id: "bad-tasks" } });

    expect(getUiRunDetail(root, "no-tasks").tasks_file).toBeNull();
    expect(getUiRunDetail(root, "bad-tasks").tasks_file).toBeNull();
  });
});

describe("getUiRunDiff", () => {
  test("diffs a legacy single-repo run from the merge base without touching the repo", async () => {
    const root = tempDir();
    const repo = await initRepo();
    writeRun(root, "legacy", {
      state: { repo_root: repo },
      tasksFile: tasksFile("legacy"),
    });

    const result = await getUiRunDiff(root, "legacy", "default");
    expect(result.run_id).toBe("legacy");
    expect(result.diffs).toHaveLength(1);
    expect(result.diffs[0]).toMatchObject({
      repo: "default",
      path: repo,
      base_branch: "main",
      feature_branch: "feat/x",
      available: true,
    });
    expect(result.diffs[0]?.diff).toContain("+content of feature.txt");
    expect(result.diffs[0]?.diff).not.toContain("main-only.txt");
    expect(await git(repo, "status", "--porcelain")).toBe("");
  });

  test("filters by repo and reports missing branches and paths as unavailable", async () => {
    const root = tempDir();
    const repo = await initRepo();
    const repos = {
      api: { path: repo, base_branch: "main", feature_branch: "feat/x" },
      web: { path: repo, base_branch: "main", feature_branch: "feat/gone" },
      docs: { path: join(root, "nowhere"), base_branch: "main", feature_branch: "feat/x" },
    };
    writeRun(root, "multi", { state: { repos } });

    const all = await getUiRunDiff(root, "multi");
    expect(all.diffs.map((d) => [d.repo, d.available])).toEqual([
      ["api", true],
      ["web", false],
      ["docs", false],
    ]);
    expect(all.diffs[1]?.reason).toContain("feat/gone");
    expect(all.diffs[2]?.reason).toContain("does not exist");

    const filtered = await getUiRunDiff(root, "multi", "api");
    expect(filtered.diffs.map((d) => d.repo)).toEqual(["api"]);
  });

  test("rejects traversal and unknown repo names", async () => {
    const root = tempDir();
    writeRun(root, "run-one", { tasksFile: tasksFile("run-one") });

    await expect(getUiRunDiff(root, "run-one", "../x")).rejects.toEqual(
      apiError(400, "INVALID_ID"),
    );
    for (const alias of ["nope", "constructor"]) {
      await expect(getUiRunDiff(root, "run-one", alias)).rejects.toEqual(
        apiError(404, "NOT_FOUND"),
      );
    }
  });
});
