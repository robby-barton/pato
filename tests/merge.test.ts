import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";
import {
  branchExists,
  getCurrentBranch,
  getGitCommonDir,
  getHeadSha,
  runGit,
} from "../src/engine/git.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import type { RunStatus, StateFileInput } from "../src/schemas.ts";

const tempDirs: string[] = [];
const originalPatoRunsDir = process.env.PATO_RUNS_DIR;

let runsDir = "";

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIoCapture() {
  let out = "";
  let err = "";
  return {
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
    getOut: () => out,
    getErr: () => err,
  };
}

function git(
  repoRoot: string,
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return runGit(args, repoRoot);
}

async function initRepo(): Promise<string> {
  const repoDir = createTempDir("pato-merge-repo-");
  expect((await git(repoDir, ["init", "-b", "main"])).exitCode).toBe(0);
  await git(repoDir, ["config", "user.email", "pato-test@example.com"]);
  await git(repoDir, ["config", "user.name", "Pato Test"]);
  writeFileSync(join(repoDir, "README.md"), "# Test Repo\n", "utf-8");
  await git(repoDir, ["add", "-A"]);
  await git(repoDir, ["commit", "-m", "initial commit"]);
  return realpathSync(repoDir);
}

async function addFeatureCommits(
  repoRoot: string,
  featureBranch: string,
  files: Record<string, string>,
  commitMessage = "feature work",
): Promise<string> {
  expect((await git(repoRoot, ["checkout", "-b", featureBranch])).exitCode).toBe(0);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(repoRoot, name), content, "utf-8");
  }
  await git(repoRoot, ["add", "-A"]);
  expect((await git(repoRoot, ["commit", "-m", commitMessage])).exitCode).toBe(0);
  const sha = await getHeadSha(repoRoot);
  expect((await git(repoRoot, ["checkout", "main"])).exitCode).toBe(0);
  return sha;
}

interface RunFixtureOptions {
  runId: string;
  repoRoot: string;
  status?: RunStatus;
  featureBranch?: string;
  baseBranch?: string;
  spec?: string | null;
  legacyState?: boolean;
  repoRootInState?: boolean;
}

function writeRunFixture(opts: RunFixtureOptions): string {
  const runId = opts.runId;
  const featureBranch = opts.featureBranch ?? `feat/${runId}`;
  const baseBranch = opts.baseBranch ?? "main";
  const runDir = join(runsDir, runId);
  mkdirSync(runDir, { recursive: true });

  if (opts.spec !== null) {
    writeFileSync(
      join(runDir, "spec.md"),
      opts.spec ?? "# Add merge command\n\nDetailed description.\n",
      "utf-8",
    );
  }

  const tasksFile = {
    run_id: runId,
    base_branch: baseBranch,
    feature_branch: featureBranch,
    repo_root: opts.repoRoot,
    tasks: [
      {
        id: "t1",
        title: "Implement merge command",
        depends_on: [],
        files: [],
        instructions: "Implement the merge command.",
        acceptance_criteria: [],
      },
    ],
  };
  writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");

  const startedAt = "2026-12-28T00:00:00.000Z";
  if (opts.legacyState) {
    const legacyState: Record<string, unknown> = {
      run_id: runId,
      status: opts.status ?? "completed",
      stage: "done",
      error: null,
      pid: null,
      started_at: startedAt,
      updated_at: startedAt,
      tasks: {},
    };
    if (opts.repoRootInState !== false) {
      legacyState.repo_root = opts.repoRoot;
    }
    writeFileSync(join(runDir, "state.json"), `${JSON.stringify(legacyState, null, 2)}\n`, "utf-8");
  } else {
    const state: StateFileInput = {
      run_id: runId,
      status: opts.status ?? "completed",
      stage: "done",
      error: null,
      pid: null,
      started_at: startedAt,
      updated_at: startedAt,
      tasks: {},
      ...(opts.repoRootInState !== false ? { repo_root: opts.repoRoot } : {}),
    };
    writeStateAtomic(join(runDir, "state.json"), state);
  }

  return join(runDir, "state.json");
}

async function merge(
  runId: string,
  flags: string[] = [],
  cwd?: string,
): Promise<{ code: number; out: string; err: string }> {
  const io = createIoCapture();
  const code = await runCli(["merge", runId, ...flags], {
    cwd,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  return { code, out: io.getOut(), err: io.getErr() };
}

async function createConflictRepo(
  featureBranch: string,
): Promise<{ repoRoot: string; baseHead: string }> {
  const repoRoot = await initRepo();
  writeFileSync(join(repoRoot, "shared.txt"), "base\n", "utf-8");
  await git(repoRoot, ["add", "-A"]);
  await git(repoRoot, ["commit", "-m", "add shared file"]);

  await git(repoRoot, ["checkout", "-b", featureBranch]);
  writeFileSync(join(repoRoot, "shared.txt"), "feature change\n", "utf-8");
  await git(repoRoot, ["add", "-A"]);
  await git(repoRoot, ["commit", "-m", "feature modifies shared"]);

  await git(repoRoot, ["checkout", "main"]);
  writeFileSync(join(repoRoot, "shared.txt"), "main change\n", "utf-8");
  await git(repoRoot, ["add", "-A"]);
  await git(repoRoot, ["commit", "-m", "main modifies shared"]);
  return { repoRoot, baseHead: await getHeadSha(repoRoot) };
}

function gitPathMarker(repoRoot: string, name: string): string {
  return resolve(repoRoot, ".git", name);
}

beforeEach(() => {
  runsDir = createTempDir("pato-merge-runs-");
  process.env.PATO_RUNS_DIR = runsDir;
});

afterEach(() => {
  if (originalPatoRunsDir === undefined) {
    delete process.env.PATO_RUNS_DIR;
  } else {
    process.env.PATO_RUNS_DIR = originalPatoRunsDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("pato merge", () => {
  test("default --no-ff merge creates merge commit, deletes branch, updates state, and shows in status", async () => {
    const repoRoot = await initRepo();
    const runId = "20261228-100000-merge-default";
    const featureBranch = `feat/${runId}`;
    await addFeatureCommits(repoRoot, featureBranch, { "feature.txt": "feature\n" });
    const baseHeadBefore = await getHeadSha(repoRoot);
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      featureBranch,
      spec: "# Add merge command\n\nMore details.\n",
    });

    const result = await merge(runId, [], repoRoot);
    expect(result.code).toBe(0);
    expect(result.out).toContain("no-ff merge");

    const headSha = await getHeadSha(repoRoot);
    expect(headSha).not.toBe(baseHeadBefore);
    expect(await getCurrentBranch(repoRoot)).toBe("main");

    const parents = (await git(repoRoot, ["log", "-1", "--pretty=%P"])).stdout.trim().split(/\s+/);
    expect(parents.length).toBe(2);
    expect(parents).toContain(baseHeadBefore);

    const commitMessage = (await git(repoRoot, ["log", "-1", "--pretty=%B"])).stdout.trim();
    expect(commitMessage).toBe(`Merge ${featureBranch}: Add merge command`);
    expect(readFileSync(join(repoRoot, "feature.txt"), "utf-8")).toBe("feature\n");

    expect(await branchExists(repoRoot, featureBranch)).toBe(false);

    const state = readStateFile(statePath);
    const reportedMergedAt = result.out.match(/Merged at:\s+(\S+)/)?.[1] ?? null;
    expect(reportedMergedAt).not.toBeNull();
    expect(state.merged_at).toBe(reportedMergedAt);
    expect(state.merge_commit).toBe(headSha);

    const statusIo = createIoCapture();
    expect(
      await runCli(["status", runId], {
        cwd: repoRoot,
        stdout: statusIo.stdout,
        stderr: statusIo.stderr,
      }),
    ).toBe(0);
    expect(statusIo.getOut()).toContain("Merged:");
    expect(statusIo.getOut()).toContain(headSha.slice(0, 7));

    const statusJsonIo = createIoCapture();
    expect(
      await runCli(["status", runId, "--json"], {
        cwd: repoRoot,
        stdout: statusJsonIo.stdout,
        stderr: statusJsonIo.stderr,
      }),
    ).toBe(0);
    const payload = JSON.parse(statusJsonIo.getOut()) as {
      merged_at: string | null;
      merge_commit: string | null;
    };
    expect(payload.merged_at).toBe(state.merged_at);
    expect(payload.merge_commit).toBe(headSha);

    // Display-only: the merged status is derived for human output and never persisted.
    const statusDisplayIo = createIoCapture();
    expect(
      await runCli(["status", runId], {
        cwd: repoRoot,
        stdout: statusDisplayIo.stdout,
        stderr: statusDisplayIo.stderr,
      }),
    ).toBe(0);
    expect(statusDisplayIo.getOut()).toContain("Status:    merged\n");
    expect(statusDisplayIo.getOut()).not.toContain("Status:    completed");

    const statusRawIo = createIoCapture();
    expect(
      await runCli(["status", runId, "--json"], {
        cwd: repoRoot,
        stdout: statusRawIo.stdout,
        stderr: statusRawIo.stderr,
      }),
    ).toBe(0);
    expect(JSON.parse(statusRawIo.getOut()).status).toBe("completed");

    const listIo = createIoCapture();
    expect(
      await runCli(["list"], { cwd: repoRoot, stdout: listIo.stdout, stderr: listIo.stderr }),
    ).toBe(0);
    expect(listIo.getErr()).toBe("");
    const listRow = listIo
      .getOut()
      .trimEnd()
      .split("\n")
      .slice(2)
      .map((line) => line.trimEnd().split(/\s{2,}/))
      .find((cols) => cols[1] === runId);
    expect(listRow).toBeDefined();
    expect(listRow![3]).toBe("merged");

    const listJsonIo = createIoCapture();
    expect(
      await runCli(["list", "--json"], {
        cwd: repoRoot,
        stdout: listJsonIo.stdout,
        stderr: listJsonIo.stderr,
      }),
    ).toBe(0);
    const listPayload = JSON.parse(listJsonIo.getOut()) as Array<{
      run_id: string;
      status: string;
    }>;
    expect(listPayload.find((r) => r.run_id === runId)?.status).toBe("completed");

    const rawState = JSON.parse(readFileSync(statePath, "utf-8")) as {
      status: string;
      merged_at: string | null;
    };
    expect(rawState.status).toBe("completed");
    expect(rawState.merged_at).toBe(state.merged_at);
  });

  test("--squash merge creates a single-parent commit, deletes feature branch with -D, and updates state", async () => {
    const repoRoot = await initRepo();
    const runId = "20261228-100100-merge-squash";
    const featureBranch = `feat/${runId}`;
    await addFeatureCommits(
      repoRoot,
      featureBranch,
      { "one.txt": "one\n" },
      "first feature commit",
    );
    // second commit on feature branch
    await git(repoRoot, ["checkout", featureBranch]);
    writeFileSync(join(repoRoot, "two.txt"), "two\n", "utf-8");
    await git(repoRoot, ["add", "-A"]);
    await git(repoRoot, ["commit", "-m", "second feature commit"]);
    await git(repoRoot, ["checkout", "main"]);
    const baseHeadBefore = await getHeadSha(repoRoot);
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      featureBranch,
      spec: "# Squash feature\n",
    });

    const result = await merge(runId, ["--squash"], repoRoot);
    expect(result.code).toBe(0);
    expect(result.out).toContain("squash merge");

    const headSha = await getHeadSha(repoRoot);
    expect(headSha).not.toBe(baseHeadBefore);
    const parents = (await git(repoRoot, ["log", "-1", "--pretty=%P"])).stdout.trim().split(/\s+/);
    expect(parents).toEqual([baseHeadBefore]);
    // The new squash commit must land on base_branch, not merely at detached HEAD.
    expect((await git(repoRoot, ["rev-parse", "refs/heads/main"])).stdout.trim()).toBe(headSha);
    expect(await getCurrentBranch(repoRoot)).toBe("main");

    expect(readFileSync(join(repoRoot, "one.txt"), "utf-8")).toBe("one\n");
    expect(readFileSync(join(repoRoot, "two.txt"), "utf-8")).toBe("two\n");
    expect((await git(repoRoot, ["log", "-1", "--pretty=%B"])).stdout.trim()).toBe(
      `Merge ${featureBranch}: Squash feature`,
    );
    expect(await branchExists(repoRoot, featureBranch)).toBe(false);

    const state = readStateFile(statePath);
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commit).toBe(headSha);
  });

  test("--keep-branch preserves feature branch for both standard and squash merges", async () => {
    for (const squash of [false, true]) {
      const repoRoot = await initRepo();
      const runId = `20261228-1002${squash ? "1" : "0"}-merge-keep-${squash ? "squash" : "nff"}`;
      const featureBranch = `feat/${runId}`;
      await addFeatureCommits(repoRoot, featureBranch, { "kept.txt": `${runId}\n` });
      const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

      const flags = squash ? ["--squash", "--keep-branch"] : ["--keep-branch"];
      const result = await merge(runId, flags, repoRoot);
      expect(result.code).toBe(0);
      expect(result.out).toContain("kept (--keep-branch)");

      expect(await branchExists(repoRoot, featureBranch)).toBe(true);
      const state = readStateFile(statePath);
      expect(state.merged_at).not.toBeNull();
      expect(state.merge_commit).toBe(await getHeadSha(repoRoot));
      expect(readFileSync(join(repoRoot, "kept.txt"), "utf-8")).toBe(`${runId}\n`);
    }
  });

  test("custom --message sets the exact commit message and empty --message is rejected", async () => {
    const repoRoot = await initRepo();
    const runId = "20261228-100300-merge-message";
    const featureBranch = `feat/${runId}`;
    await addFeatureCommits(repoRoot, featureBranch, { "msg.txt": "msg\n" });
    const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

    const stateBefore = readFileSync(statePath, "utf-8");
    for (const emptyMessage of ["", "   "]) {
      const emptyResult = await merge(runId, ["--message", emptyMessage], repoRoot);
      expect(emptyResult.code).toBe(1);
      expect(emptyResult.err).toContain("--message must be a non-empty string");
      // Rejection happened before any git or state operation.
      expect(await branchExists(repoRoot, featureBranch)).toBe(true);
      expect(readFileSync(statePath, "utf-8")).toBe(stateBefore);
      expect((await git(repoRoot, ["status", "--porcelain"])).stdout.trim()).toBe("");
    }

    const customMessage = "Custom merge title\n\nWith a body line.";
    const result = await merge(runId, ["--message", customMessage], repoRoot);
    expect(result.code).toBe(0);
    const commitMessage = (await git(repoRoot, ["log", "-1", "--pretty=%B"])).stdout.trim();
    expect(commitMessage).toBe(customMessage);
  });

  test("rejects dirty working trees (unstaged, staged, untracked) without mutating git or state", async () => {
    const cases: Array<{ name: string; dirty: (repoRoot: string) => Promise<void> }> = [
      {
        name: "unstaged",
        dirty: async (repoRoot) => {
          writeFileSync(join(repoRoot, "README.md"), "# Modified\n", "utf-8");
        },
      },
      {
        name: "staged",
        dirty: async (repoRoot) => {
          writeFileSync(join(repoRoot, "README.md"), "# Staged\n", "utf-8");
          await git(repoRoot, ["add", "README.md"]);
        },
      },
      {
        name: "untracked",
        dirty: async (repoRoot) => {
          writeFileSync(join(repoRoot, "untracked.txt"), "untracked\n", "utf-8");
        },
      },
    ];

    for (const dirtyCase of cases) {
      const repoRoot = await initRepo();
      const runId = `20261228-1004-merge-dirty-${dirtyCase.name}`;
      const featureBranch = `feat/${runId}`;
      await addFeatureCommits(repoRoot, featureBranch, { "dirty.txt": "feature\n" });
      const statePath = writeRunFixture({ runId, repoRoot, featureBranch });
      const headBefore = await getHeadSha(repoRoot);

      await dirtyCase.dirty(repoRoot);
      const stateBefore = readFileSync(statePath, "utf-8");

      const result = await merge(runId, [], repoRoot);
      expect(result.code).toBe(1);
      expect(result.err).toContain("not clean");
      expect(await getHeadSha(repoRoot)).toBe(headBefore);
      expect(await branchExists(repoRoot, featureBranch)).toBe(true);
      expect(readFileSync(statePath, "utf-8")).toBe(stateBefore);
      const state = readStateFile(statePath);
      expect(state.merged_at).toBeNull();
      expect(state.merge_commit).toBeNull();
    }
  });

  test("rejects non-completed runs without mutating git or state", async () => {
    const statuses: RunStatus[] = ["awaiting_approval", "running", "partial_failure", "aborted"];
    for (const status of statuses) {
      const repoRoot = await initRepo();
      const runId = `20261228-1005-merge-${status}`;
      const featureBranch = `feat/${runId}`;
      await addFeatureCommits(repoRoot, featureBranch, { "status.txt": `${status}\n` });
      const statePath = writeRunFixture({ runId, repoRoot, featureBranch, status });
      const headBefore = await getHeadSha(repoRoot);

      const result = await merge(runId, [], repoRoot);
      expect(result.code).toBe(1);
      expect(result.err).toContain(`status is "${status}"`);
      expect(await getHeadSha(repoRoot)).toBe(headBefore);
      expect(await branchExists(repoRoot, featureBranch)).toBe(true);
      const state = readStateFile(statePath);
      expect(state.merged_at).toBeNull();
      expect(state.merge_commit).toBeNull();
    }
  });

  test("rejects already-merged runs without mutating git or overwriting merge metadata", async () => {
    const repoRoot = await initRepo();
    const runId = "20261228-100600-merge-already";
    const featureBranch = `feat/${runId}`;
    await addFeatureCommits(repoRoot, featureBranch, { "first.txt": "first\n" });
    const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

    const first = await merge(runId, [], repoRoot);
    expect(first.code).toBe(0);
    const headAfterFirst = await getHeadSha(repoRoot);
    const stateAfterFirst = readStateFile(statePath);
    expect(stateAfterFirst.merged_at).not.toBeNull();
    expect(stateAfterFirst.merge_commit).toBe(headAfterFirst);

    // Recreate the feature branch with additional work so a second merge would
    // visibly mutate git if the already-merged guard were missing.
    await git(repoRoot, ["checkout", "-b", featureBranch]);
    writeFileSync(join(repoRoot, "extra.txt"), "extra\n", "utf-8");
    await git(repoRoot, ["add", "-A"]);
    await git(repoRoot, ["commit", "-m", "extra work"]);
    const branchTip = await getHeadSha(repoRoot);
    await git(repoRoot, ["checkout", "main"]);

    const second = await merge(runId, [], repoRoot);
    expect(second.code).toBe(1);
    expect(second.err).toContain("already merged");

    expect(await getHeadSha(repoRoot)).toBe(headAfterFirst);
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
    expect((await git(repoRoot, ["rev-parse", featureBranch])).stdout.trim()).toBe(branchTip);
    expect((await git(repoRoot, ["status", "--porcelain"])).stdout.trim()).toBe("");

    const stateAfterSecond = readStateFile(statePath);
    expect(stateAfterSecond.merged_at).toBe(stateAfterFirst.merged_at);
    expect(stateAfterSecond.merge_commit).toBe(stateAfterFirst.merge_commit);
  });

  test("rejects missing base or feature branches", async () => {
    const repoRoot = await initRepo();
    const missingBaseRunId = "20261228-100700-merge-missing-base";
    await addFeatureCommits(repoRoot, `feat/${missingBaseRunId}`, { "base.txt": "base\n" });
    const missingBaseState = writeRunFixture({
      runId: missingBaseRunId,
      repoRoot,
      baseBranch: "does-not-exist",
      featureBranch: `feat/${missingBaseRunId}`,
    });
    const baseHeadBefore = await getHeadSha(repoRoot);

    const missingBaseResult = await merge(missingBaseRunId, [], repoRoot);
    expect(missingBaseResult.code).toBe(1);
    expect(missingBaseResult.err).toContain('base branch "does-not-exist" does not exist');
    expect(await getHeadSha(repoRoot)).toBe(baseHeadBefore);
    expect(await branchExists(repoRoot, `feat/${missingBaseRunId}`)).toBe(true);
    expect(readStateFile(missingBaseState).merged_at).toBeNull();

    const missingFeatureRunId = "20261228-100701-merge-missing-feature";
    const missingFeatureState = writeRunFixture({
      runId: missingFeatureRunId,
      repoRoot,
      featureBranch: `feat/${missingFeatureRunId}`,
    });

    const missingFeatureResult = await merge(missingFeatureRunId, [], repoRoot);
    expect(missingFeatureResult.code).toBe(1);
    expect(missingFeatureResult.err).toContain(
      `feature branch "feat/${missingFeatureRunId}" does not exist`,
    );
    expect(await getHeadSha(repoRoot)).toBe(baseHeadBefore);
    expect(readStateFile(missingFeatureState).merged_at).toBeNull();
    expect(readStateFile(missingFeatureState).merge_commit).toBeNull();
  });

  test("cleanly aborts/resets on merge conflict for both default and --squash merges", async () => {
    for (const squash of [false, true]) {
      const runId = `20261228-1008-merge-conflict-${squash ? "squash" : "nff"}`;
      const featureBranch = `feat/${runId}`;
      const { repoRoot, baseHead } = await createConflictRepo(featureBranch);
      const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

      const result = await merge(runId, squash ? ["--squash"] : [], repoRoot);
      expect(result.code).toBe(1);
      expect(result.err).toContain("CONFLICT");
      expect(result.err).toContain("Rolled back to pre-merge state");

      expect(await getHeadSha(repoRoot)).toBe(baseHead);
      expect(await getCurrentBranch(repoRoot)).toBe("main");
      expect((await git(repoRoot, ["status", "--porcelain"])).stdout.trim()).toBe("");
      expect(existsSync(gitPathMarker(repoRoot, "MERGE_HEAD"))).toBe(false);
      expect(existsSync(gitPathMarker(repoRoot, "SQUASH_MSG"))).toBe(false);
      expect(await branchExists(repoRoot, featureBranch)).toBe(true);
      expect(readFileSync(join(repoRoot, "shared.txt"), "utf-8")).toBe("main change\n");

      const state = readStateFile(statePath);
      expect(state.merged_at).toBeNull();
      expect(state.merge_commit).toBeNull();
    }
  });

  test("merge resolves repo_root from run metadata when invoked from an unrelated cwd", async () => {
    const repoRoot = await initRepo();
    const outsideCwd = createTempDir("pato-merge-outside-");
    const runId = "20261228-100900-merge-outside";
    const featureBranch = `feat/${runId}`;
    await addFeatureCommits(repoRoot, featureBranch, { "outside.txt": "outside\n" });
    const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

    const result = await merge(runId, [], outsideCwd);
    expect(result.code).toBe(0);
    expect(result.out).toContain(`Merged run "${runId}"`);
    expect(await branchExists(repoRoot, featureBranch)).toBe(false);
    expect(
      (await git(repoRoot, ["log", "-1", "--pretty=%P"])).stdout.trim().split(/\s+/).length,
    ).toBe(2);

    const state = readStateFile(statePath);
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commit).toBe(await getHeadSha(repoRoot));
  });

  test("rejects multi-repo targets sharing a Git common directory via linked worktrees without mutating either repo", async () => {
    const mainRepo = await initRepo();
    const runId = "20261228-101100-merge-shared-common-dir";
    const featureBranch = `feat/${runId}`;
    expect((await git(mainRepo, ["branch", "release"])).exitCode).toBe(0);
    await addFeatureCommits(mainRepo, featureBranch, { "shared.txt": "feature\n" });

    const linkedParent = createTempDir("pato-merge-linked-");
    const linkedRepo = join(linkedParent, "release-wt");
    expect((await git(mainRepo, ["worktree", "add", linkedRepo, "release"])).exitCode).toBe(0);
    const linkedReal = realpathSync(linkedRepo);
    expect(await getGitCommonDir(mainRepo)).toBe(await getGitCommonDir(linkedReal));

    const mainHeadBefore = await getHeadSha(mainRepo);
    const releaseHeadBefore = await getHeadSha(linkedReal);
    const featureHeadBefore = (await git(mainRepo, ["rev-parse", featureBranch])).stdout.trim();

    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const repos = {
      api: {
        path: mainRepo,
        base_branch: "main",
        feature_branch: featureBranch,
      },
      web: {
        path: linkedReal,
        base_branch: "release",
        feature_branch: featureBranch,
      },
    };
    writeFileSync(
      join(runDir, "tasks.json"),
      `${JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: featureBranch,
          repos,
          tasks: [
            {
              id: "t1",
              title: "API task",
              repo: "api",
              depends_on: [],
              files: [],
              instructions: "API work",
              acceptance_criteria: [],
            },
            {
              id: "t2",
              title: "Web task",
              repo: "web",
              depends_on: [],
              files: [],
              instructions: "Web work",
              acceptance_criteria: [],
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
    const statePath = join(runDir, "state.json");
    const startedAt = "2026-12-28T00:00:00.000Z";
    writeStateAtomic(statePath, {
      run_id: runId,
      repos,
      status: "completed",
      stage: "done",
      error: null,
      pid: null,
      started_at: startedAt,
      updated_at: startedAt,
      tasks: {},
    });

    const result = await merge(runId, [], mainRepo);
    expect(result.code).toBe(1);
    expect(result.err).toContain("share the same Git directory");
    expect(result.err).toContain('"api"');
    expect(result.err).toContain('"web"');
    expect(result.err).toContain(runId);

    // Neither base branch nor the shared feature branch was modified.
    expect(await getHeadSha(mainRepo)).toBe(mainHeadBefore);
    expect(await getHeadSha(linkedReal)).toBe(releaseHeadBefore);
    expect(await branchExists(mainRepo, featureBranch)).toBe(true);
    expect((await git(mainRepo, ["rev-parse", featureBranch])).stdout.trim()).toBe(
      featureHeadBefore,
    );
    expect((await git(mainRepo, ["status", "--porcelain"])).stdout.trim()).toBe("");
    expect((await git(linkedReal, ["status", "--porcelain"])).stdout.trim()).toBe("");

    const state = readStateFile(statePath);
    expect(state.merged_at).toBeNull();
    expect(state.merge_commit).toBeNull();
    expect(state.merge_commits).toBeUndefined();
  });

  test("legacy state.json without merged_at/merge_commit fields merges cleanly", async () => {
    const repoRoot = await initRepo();
    const runId = "20261228-101000-merge-legacy";
    const featureBranch = `feat/${runId}`;
    await addFeatureCommits(repoRoot, featureBranch, { "legacy.txt": "legacy\n" });
    const statePath = writeRunFixture({
      runId,
      repoRoot,
      featureBranch,
      legacyState: true,
    });

    const rawBefore = JSON.parse(readFileSync(statePath, "utf-8")) as Record<string, unknown>;
    expect("merged_at" in rawBefore).toBe(false);
    expect("merge_commit" in rawBefore).toBe(false);

    const result = await merge(runId, [], repoRoot);
    expect(result.code).toBe(0);

    const headSha = await getHeadSha(repoRoot);
    const state = readStateFile(statePath);
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commit).toBe(headSha);
    expect(await branchExists(repoRoot, featureBranch)).toBe(false);
    expect(readFileSync(join(repoRoot, "legacy.txt"), "utf-8")).toBe("legacy\n");
  });
});
