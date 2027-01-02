import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeFeatureBranch, runGit } from "../src/engine/git.ts";
import { computeRunHash } from "../src/engine/run-id.ts";
import { type StateFileInput, StateFileSchema, type TaskStatus } from "../src/schemas.ts";
import {
  assertSafeId,
  getUiRunDetail,
  getUiRunDiff,
  getUiRunSummary,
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
      pr: null,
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

describe("persisted PR metadata", () => {
  const url = (number: number) => `https://github.com/acme/widgets/pull/${number}`;
  const pr = (number: number, state: "open" | "draft" | "merged") => ({
    url: url(number),
    number,
    state,
  });
  const mergedAt = "2026-01-02T00:00:00.000Z";

  test.each<[string, Partial<StateFileInput>, ReturnType<typeof pr> | null]>([
    ["no PR", {}, null],
    ["an open PR", { pr: pr(11, "open"), pr_url: url(11) }, pr(11, "open")],
    ["a draft PR", { pr: pr(12, "draft"), pr_url: url(12) }, pr(12, "draft")],
    [
      "a merged PR",
      { pr: pr(13, "merged"), pr_url: url(99), merged_at: mergedAt },
      pr(13, "merged"),
    ],
    ["only a default entry in prs", { prs: { default: pr(14, "draft") } }, pr(14, "draft")],
    ["only a legacy pr_url", { pr_url: url(15) }, pr(15, "open")],
    ["a merged legacy pr_url", { pr_url: url(16), merged_at: mergedAt }, pr(16, "merged")],
    [
      "merged legacy pr_urls",
      { pr_urls: { default: url(17), web: url(18) }, merged_at: mergedAt },
      pr(17, "merged"),
    ],
  ])("is surfaced by every read for a run with %s", (_name, state, expected) => {
    const root = tempDir();
    writeRun(root, "run-pr", { state: { status: "completed", ...state } });
    const spawns = [spyOn(Bun, "spawn"), spyOn(Bun, "spawnSync")];
    try {
      expect(listUiRuns(root)[0]?.pr).toEqual(expected);
      expect(getUiRunSummary(root, "run-pr").pr).toEqual(expected);
      expect(getUiRunDetail(root, "run-pr").pr).toEqual(expected);
      for (const spawn of spawns) expect(spawn).not.toHaveBeenCalled();
    } finally {
      for (const spawn of spawns) spawn.mockRestore();
    }
  });
});

describe("persisted sync state", () => {
  const sync = {
    strategy: "merge" as const,
    started_at: "2026-01-02T00:00:00.000Z",
  };

  test.each<[string, Partial<StateFileInput>]>([
    ["absent", {}],
    ["null", { sync: null }],
  ])("omits sync_status when sync is %s", (_name, state) => {
    const root = tempDir();
    writeRun(root, "run-sync", { state });

    expect(listUiRuns(root)[0]).not.toHaveProperty("sync_status");
    expect(getUiRunSummary(root, "run-sync")).not.toHaveProperty("sync_status");
  });

  test.each(["running", "completed", "failed"] as const)("surfaces a %s sync", (status) => {
    const root = tempDir();
    writeRun(root, "run-sync", {
      state: { status: "awaiting_approval", sync: { ...sync, status } },
    });

    expect(listUiRuns(root)[0]?.sync_status).toBe(status);
    expect(getUiRunSummary(root, "run-sync").sync_status).toBe(status);
    expect(getUiRunDetail(root, "run-sync").state.sync).toEqual({
      ...sync,
      status,
      finished_at: null,
      ok: null,
      repos: [],
    });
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

describe("getUiRunDiff for merged runs", () => {
  const mergedAt = "2026-01-02T00:00:00.000Z";

  /** Merges a two-commit `feat/x` into `main`, deletes it, then advances `main` again. */
  async function mergeRepo(squash: boolean) {
    const repo = await initRepo();
    await git(repo, "checkout", "feat/x");
    writeFileSync(join(repo, "second.txt"), "content of second.txt\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "second");
    await git(repo, "checkout", "main");
    const result = await mergeFeatureBranch({
      repoRoot: repo,
      baseBranch: "main",
      featureBranch: "feat/x",
      message: "merge feat/x",
      squash,
    });
    expect(result.branchDeleted).toBe(true);
    writeFileSync(join(repo, "later.txt"), "content of later.txt\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "later");
    return { repo, ...result };
  }

  async function diffOfRun(repo: string, state: Partial<StateFileInput>) {
    const root = tempDir();
    writeRun(root, "merged-run", {
      state: { status: "completed", merged_at: mergedAt, repo_root: repo, ...state },
      tasksFile: tasksFile("merged-run"),
    });
    return (await getUiRunDiff(root, "merged-run")).diffs[0]!;
  }

  function expectFeaturePatch(diff: string) {
    expect(diff).toContain("+content of feature.txt");
    expect(diff).toContain("+content of second.txt");
    expect(diff).not.toContain("main-only.txt");
    expect(diff).not.toContain("later.txt");
  }

  test.each([false, true])(
    "diffs the recorded commits after the branch is deleted (squash: %p)",
    async (squash) => {
      const { repo, mergeBase, mergeCommit } = await mergeRepo(squash);

      const diff = await diffOfRun(repo, { merge_base: mergeBase, merge_commit: mergeCommit });
      expect(diff.available).toBe(true);
      expectFeaturePatch(diff.diff);

      // Only the merge commit is recorded: diff against its first parent.
      const fallback = await diffOfRun(repo, { merge_commit: mergeCommit });
      expect(fallback.available).toBe(true);
      expectFeaturePatch(fallback.diff);
    },
  );

  test("diffs a run merged through its pull request", async () => {
    const { repo, mergeBase, mergeCommit } = await mergeRepo(true);
    const url = "https://github.com/acme/widgets/pull/21";
    const metadata = { url, number: 21, state: "merged" as const };

    const diff = await diffOfRun(repo, {
      merge_base: mergeBase,
      merge_commit: mergeCommit,
      pr_url: url,
      pr: metadata,
      prs: { default: metadata },
    });
    expect(diff.available).toBe(true);
    expectFeaturePatch(diff.diff);
  });

  test("prefers merge_base over the first parent of merge_commit", async () => {
    const { repo, mergeBase } = await mergeRepo(false);
    const head = (await git(repo, "rev-parse", "--short", "HEAD")).trim();

    const diff = await diffOfRun(repo, { merge_base: mergeBase, merge_commit: head });
    expect(diff.diff).toContain("+content of feature.txt");
    expect(diff.diff).toContain("+content of later.txt");
  });

  test("diffs recorded commits even when the feature branch was kept", async () => {
    const { repo, mergeBase, mergeCommit } = await mergeRepo(false);
    await git(repo, "branch", "feat/x", mergeCommit);

    const diff = await diffOfRun(repo, { merge_base: mergeBase, merge_commit: mergeCommit });
    expectFeaturePatch(diff.diff);
  });

  test("uses each repo's own SHAs without falling back to the primary ones", async () => {
    const api = await mergeRepo(false);
    const web = await initRepo();
    const webBase = (await git(web, "rev-parse", "main^")).trim();
    const webCommit = (await git(web, "rev-parse", "main")).trim();
    const target = { base_branch: "main", feature_branch: "feat/x" };
    const root = tempDir();
    writeRun(root, "multi", {
      state: {
        status: "completed",
        merged_at: mergedAt,
        repos: {
          api: { path: api.repo, ...target },
          web: { path: web, ...target },
          docs: { path: api.repo, ...target },
        },
        merge_base: api.mergeBase,
        merge_commit: api.mergeCommit,
        merge_bases: { api: api.mergeBase, web: webBase },
        merge_commits: { api: api.mergeCommit, web: webCommit },
      },
    });

    const [apiDiff, webDiff, docsDiff] = (await getUiRunDiff(root, "multi")).diffs;
    expectFeaturePatch(apiDiff!.diff);
    expect(webDiff?.diff).toContain("+content of main-only.txt");
    expect(webDiff?.diff).not.toContain("feature.txt");
    expect(docsDiff).toMatchObject({ available: false, diff: "" });
  });

  test("rejects non-hex SHAs before invoking git", async () => {
    // Not a git repository: any git invocation would report a git failure instead.
    const notRepo = tempDir();
    const valid = "0123456789abcdef";
    const injected = join(notRepo, "injected");
    for (const state of [
      { merge_commit: `--output=${injected}` },
      { merge_commit: "HEAD" },
      { merge_commit: "abc123" },
      { merge_commit: valid, merge_base: `--output=${injected}` },
      { merge_commit: valid, merge_base: "main" },
    ]) {
      expect(await diffOfRun(notRepo, state)).toMatchObject({
        available: false,
        diff: "",
        reason: "Recorded merge commit SHA is invalid",
      });
    }
    expect(existsSync(injected)).toBe(false);
  });

  test("reports unreachable commits and legacy merged runs as unavailable", async () => {
    const repo = await initRepo();
    const missing = "0123456789abcdef0123456789abcdef01234567";

    const unreachable = await diffOfRun(repo, { merge_commit: missing });
    expect(unreachable).toMatchObject({ available: false, diff: "" });
    expect(unreachable.reason).toContain("git diff failed");

    // `feat/x` still exists, but a merged run must not fall back to the live branches.
    expect(await diffOfRun(repo, {})).toMatchObject({
      available: false,
      diff: "",
      reason: "No merge commit recorded for this repo",
    });
  });
});
