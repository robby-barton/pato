import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { getUsageText, runCli } from "../src/cli.ts";
import {
  AdapterRegistry,
  type AgentRunOptions,
  type AgentRunResult,
} from "../src/engine/adapters/index.ts";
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
  gate?: string,
): Promise<{ repoRoot: string; baseHead: string }> {
  const repoRoot = await initRepo();
  writeFileSync(join(repoRoot, "shared.txt"), "base\n", "utf-8");
  if (gate !== undefined) {
    mkdirSync(join(repoRoot, ".pato"));
    writeFileSync(
      join(repoRoot, ".pato", "gates.yaml"),
      `gates:\n  "**/*":\n    - ${JSON.stringify(gate)}\n`,
      "utf-8",
    );
  }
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

function writeMultiRunFixture(
  runId: string,
  repoRoots: Record<string, string>,
  featureBranch: string,
): string {
  const runDir = join(runsDir, runId);
  mkdirSync(runDir, { recursive: true });
  const repos = Object.fromEntries(
    Object.entries(repoRoots).map(([alias, path]) => [
      alias,
      { path, base_branch: "main", feature_branch: featureBranch },
    ]),
  );
  const tasks = Object.keys(repoRoots).map((alias, index) => ({
    id: `t${index + 1}`,
    title: `Change ${alias}`,
    repo: alias,
    depends_on: [],
    files: [],
    instructions: "Change it.",
    acceptance_criteria: [],
  }));
  writeFileSync(
    join(runDir, "tasks.json"),
    JSON.stringify({
      run_id: runId,
      base_branch: "main",
      feature_branch: featureBranch,
      repos,
      tasks,
    }),
    "utf-8",
  );
  const statePath = join(runDir, "state.json");
  writeStateAtomic(statePath, {
    run_id: runId,
    repos,
    status: "completed",
    stage: "done",
    error: null,
    pid: null,
    started_at: "2026-12-29T00:00:00.000Z",
    updated_at: "2026-12-29T00:00:00.000Z",
    tasks: {},
  });
  return statePath;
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
    expect(state.merge_base).toBe(baseHeadBefore);
    expect(state.merge_bases).toBeUndefined();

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

  test("records every merge SHA from a recovery marker without merging again", async () => {
    const repoRoot = await initRepo();
    const runId = "20261228-100900-merge-recover";
    const statePath = writeRunFixture({ runId, repoRoot, featureBranch: `feat/${runId}` });
    const metadata = {
      merged_at: "2026-12-28T10:09:00.000Z",
      merge_commit: "aaaaaaa",
      merge_commits: { api: "aaaaaaa", web: "bbbbbbb" },
      merge_base: "ccccccc",
      merge_bases: { api: "ccccccc", web: "ddddddd" },
    };
    writeFileSync(
      join(dirname(statePath), "merge-pending.json"),
      JSON.stringify({ run_id: runId, ...metadata }),
    );

    expect((await merge(runId, [], repoRoot)).code).toBe(0);
    expect(readStateFile(statePath)).toMatchObject(metadata);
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

describe("pato merge conflict hint", () => {
  test("suggests pato sync and pato merge --resolve after rolling back", async () => {
    for (const squash of [false, true]) {
      const runId = `20261229-1000-merge-hint-${squash ? "squash" : "nff"}`;
      const featureBranch = `feat/${runId}`;
      const { repoRoot, baseHead } = await createConflictRepo(featureBranch);
      writeRunFixture({ runId, repoRoot, featureBranch });

      const result = await merge(runId, squash ? ["--squash"] : [], repoRoot);

      expect(result.code).toBe(1);
      expect(result.err).toContain("Rolled back to pre-merge state");
      expect(result.err).toContain(`pato sync ${runId}`);
      expect(result.err).toContain(`pato merge --resolve ${runId}${squash ? " --squash" : ""}`);
      expect(await getHeadSha(repoRoot)).toBe(baseHead);
      expect((await git(repoRoot, ["status", "--porcelain"])).stdout.trim()).toBe("");
    }
  });

  test("explains how to reach pato merge --resolve after a partial multi-repo merge", async () => {
    for (const flags of [[], ["--squash"], ["--keep-branch"], ["--squash", "--keep-branch"]]) {
      const runId = `20261229-1000-merge-hint-partial${flags.join("")}`;
      const featureBranch = `feat/${runId}`;
      const api = await initRepo();
      await addFeatureCommits(api, featureBranch, { "feature.txt": "feature\n" });
      const { repoRoot: web, baseHead: webHead } = await createConflictRepo(featureBranch);
      const statePath = writeMultiRunFixture(runId, { api, web }, featureBranch);

      const result = await merge(runId, flags, api);

      const keepBranch = flags.includes("--keep-branch");
      const resolveCommand = ["pato merge --resolve", runId, ...flags].join(" ");
      const apiHead = await getHeadSha(api);
      expect(result.code).toBe(1);
      expect(result.err).toContain(`Already merged repositories: api (${apiHead})`);
      expect(result.err).toContain(`pato sync ${runId} --repo web`);
      expect(result.err).toContain(`"${resolveCommand}"`);
      expect(await getHeadSha(web)).toBe(webHead);
      expect(readStateFile(statePath).merged_at).toBeNull();

      const restore = `git -C ${api} branch ${featureBranch} ${apiHead}`;
      if (keepBranch) {
        expect(result.err).not.toContain("do not rerun it yet");
        expect(result.err).not.toContain("git -C");
      } else {
        expect(result.err).toContain("do not rerun it yet");
        expect(result.err).toContain(restore);
        expect((await git(api, restore.split(" ").slice(3))).exitCode).toBe(0);
      }

      // Following the advice finishes the run.
      const io = createIoCapture();
      const adapters = new AdapterRegistry([
        {
          name: "pi",
          async run({ cwd }: AgentRunOptions): Promise<AgentRunResult> {
            writeFileSync(join(cwd, "shared.txt"), "resolved\n", "utf-8");
            await git(cwd, ["add", "shared.txt"]);
            return { exitCode: 0, timedOut: false, rawOutput: "done" };
          },
        },
      ]);
      const code = await runCli(["merge", runId, "--resolve", ...flags], {
        cwd: api,
        globalConfigPath: join(runsDir, "no-config.yaml"),
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      expect(io.getErr()).not.toContain("Error:");
      expect(code).toBe(0);
      expect(await getHeadSha(api)).toBe(apiHead);
      expect(readStateFile(statePath).merge_commits).toEqual({
        api: apiHead,
        web: await getHeadSha(web),
      });
    }
  });

  test("documents --resolve in the merge help, not the top-level usage", async () => {
    expect(getUsageText()).toMatch(/^ {2}merge\s+Merge a completed run/m);
    expect(getUsageText()).not.toContain("--resolve");

    let out = "";
    const code = await runCli(["help", "merge"], {
      stdout: (text) => {
        out += text;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(out).toContain("usage: pato merge <run-id> [options]");
    expect(out).toMatch(/^ {2}--resolve\s+Resolve conflicts/m);
  });
});

describe("pato merge --resolve", () => {
  const originalGatesConfig = process.env.PATO_GATES_CONFIG;
  let worktreeRoot = "";
  let globalConfigPath = "";
  let agentCalls: AgentRunOptions[] = [];

  beforeEach(() => {
    delete process.env.PATO_GATES_CONFIG;
    worktreeRoot = createTempDir("pato-merge-worktrees-");
    globalConfigPath = join(createTempDir("pato-merge-config-"), "config.yaml");
    writeFileSync(globalConfigPath, `engine:\n  worktree_root: ${JSON.stringify(worktreeRoot)}\n`);
    agentCalls = [];
  });

  afterEach(() => {
    if (originalGatesConfig === undefined) {
      delete process.env.PATO_GATES_CONFIG;
    } else {
      process.env.PATO_GATES_CONFIG = originalGatesConfig;
    }
  });

  type Resolver = (options: AgentRunOptions) => Promise<void>;

  const resolveShared: Resolver = async ({ cwd }) => {
    writeFileSync(join(cwd, "shared.txt"), "resolved\n", "utf-8");
    expect((await git(cwd, ["add", "shared.txt"])).exitCode).toBe(0);
  };
  const giveUp: Resolver = async () => {};

  /** Passes only when the gate sees the resolved content. */
  const RESOLVED_GATE = 'test "$(cat shared.txt)" = resolved';

  async function mergeResolving(
    runId: string,
    flags: string[] = [],
    resolver: Resolver = resolveShared,
  ) {
    const io = createIoCapture();
    const adapters = new AdapterRegistry([
      {
        name: "pi",
        async run(options: AgentRunOptions): Promise<AgentRunResult> {
          agentCalls.push(options);
          await resolver(options);
          return { exitCode: 0, timedOut: false, rawOutput: "done" };
        },
      },
    ]);
    const code = await runCli(["merge", runId, "--resolve", ...flags], {
      cwd: runsDir,
      globalConfigPath,
      adapters,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    return { code, out: io.getOut(), err: io.getErr() };
  }

  async function revParse(repoRoot: string, ref: string): Promise<string> {
    return (await git(repoRoot, ["rev-parse", "--verify", ref])).stdout.trim();
  }

  async function expectNoLeftovers(repoRoot: string): Promise<void> {
    const list = (await git(repoRoot, ["worktree", "list", "--porcelain"])).stdout;
    expect(list.match(/^worktree /gm)).toHaveLength(1);
    expect(readdirSync(worktreeRoot)).toEqual([]);
    expect((await git(repoRoot, ["status", "--porcelain"])).stdout.trim()).toBe("");
    expect(existsSync(gitPathMarker(repoRoot, "MERGE_HEAD"))).toBe(false);
  }

  for (const squash of [false, true]) {
    for (const startOnFeature of [false, true]) {
      const mode = squash ? "squash" : "no-ff";
      const start = startOnFeature ? "feature" : "main";
      test(`resolves, verifies gates, and merges (${mode}, checkout on ${start})`, async () => {
        const runId = `20261229-1001-merge-resolve-${mode}-${start}`;
        const featureBranch = `feat/${runId}`;
        const marker = join(createTempDir("pato-merge-gate-"), "ran");
        const { repoRoot, baseHead } = await createConflictRepo(
          featureBranch,
          `${RESOLVED_GATE} && echo ran >> ${marker}`,
        );
        if (startOnFeature) {
          await git(repoRoot, ["checkout", featureBranch]);
        }
        const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

        const result = await mergeResolving(runId, squash ? ["--squash"] : []);

        expect(result.err).toBe("");
        expect(result.code).toBe(0);
        expect(result.out).toContain("resolved conflicts and synced");
        expect(result.out).toContain(`${mode} merge`);
        expect(agentCalls).toHaveLength(1);
        expect(readFileSync(marker, "utf-8")).toBe("ran\n");

        const head = await getHeadSha(repoRoot);
        expect(await getCurrentBranch(repoRoot)).toBe("main");
        expect(await revParse(repoRoot, "refs/heads/main")).toBe(head);
        expect(readFileSync(join(repoRoot, "shared.txt"), "utf-8")).toBe("resolved\n");
        const parents = (await git(repoRoot, ["log", "-1", "--pretty=%P"])).stdout
          .trim()
          .split(/\s+/);
        expect(parents).toHaveLength(squash ? 1 : 2);
        expect(parents[0]).toBe(baseHead);
        expect(await branchExists(repoRoot, featureBranch)).toBe(false);

        const state = readStateFile(statePath);
        expect(state.merged_at).not.toBeNull();
        expect(state.merge_commit).toBe(head);
        await expectNoLeftovers(repoRoot);
      });
    }
  }

  for (const squash of [false, true]) {
    const mode = squash ? "squash" : "no-ff";
    test(`records the merge when the resolver keeps the base version (${mode})`, async () => {
      const runId = `20261229-1005-merge-resolve-keep-base-${mode}`;
      const featureBranch = `feat/${runId}`;
      const { repoRoot, baseHead } = await createConflictRepo(
        featureBranch,
        'test "$(cat shared.txt)" = "main change"',
      );
      const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

      const result = await mergeResolving(runId, squash ? ["--squash"] : [], async ({ cwd }) => {
        writeFileSync(join(cwd, "shared.txt"), "main change\n", "utf-8");
        expect((await git(cwd, ["add", "shared.txt"])).exitCode).toBe(0);
      });

      expect(result.err).toBe("");
      expect(result.code).toBe(0);
      expect(agentCalls).toHaveLength(1);
      expect(await getHeadSha(repoRoot)).toBe(baseHead);
      expect(await branchExists(repoRoot, featureBranch)).toBe(false);
      const state = readStateFile(statePath);
      expect(state.merged_at).not.toBeNull();
      expect(state.merge_commit).toBe(baseHead);
      expect(existsSync(gitPathMarker(repoRoot, "SQUASH_MSG"))).toBe(false);
      await expectNoLeftovers(repoRoot);
    });
  }

  test("treats a squash with nothing left to commit as already integrated", async () => {
    const runId = "20261229-1006-merge-squash-integrated";
    const featureBranch = `feat/${runId}`;
    const repoRoot = await initRepo();
    await addFeatureCommits(repoRoot, featureBranch, { "feature.txt": "feature\n" });
    // The same change reaches main separately, so the branches diverge but do not differ.
    writeFileSync(join(repoRoot, "feature.txt"), "feature\n", "utf-8");
    await git(repoRoot, ["add", "-A"]);
    await git(repoRoot, ["commit", "-m", "same change on main"]);
    const baseHead = await getHeadSha(repoRoot);
    const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

    const result = await merge(runId, ["--squash"], repoRoot);

    expect(result.code).toBe(0);
    expect(result.out).toContain("already integrated: no new commit");
    expect(await getHeadSha(repoRoot)).toBe(baseHead);
    expect(await branchExists(repoRoot, featureBranch)).toBe(false);
    expect(existsSync(gitPathMarker(repoRoot, "SQUASH_MSG"))).toBe(false);
    expect((await git(repoRoot, ["status", "--porcelain"])).stdout.trim()).toBe("");
    const state = readStateFile(statePath);
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commit).toBe(baseHead);
  });

  test("commits a squashed submodule update even when diffs ignore submodules", async () => {
    const runId = "20261229-1007-merge-squash-submodule";
    const featureBranch = `feat/${runId}`;
    const repoRoot = await initRepo();
    // An uninitialized submodule: a gitlink in the index plus an empty directory.
    mkdirSync(join(repoRoot, "sub"));
    const setSubmodule = async (sha: string) => {
      await git(repoRoot, ["update-index", "--add", "--cacheinfo", `160000,${sha},sub`]);
      await git(repoRoot, ["commit", "-m", `point sub at ${sha}`]);
    };
    await setSubmodule("1".repeat(40));
    await git(repoRoot, ["checkout", "-b", featureBranch]);
    await setSubmodule("2".repeat(40));
    await git(repoRoot, ["checkout", "main"]);
    await git(repoRoot, ["config", "diff.ignoreSubmodules", "all"]);
    const baseHead = await getHeadSha(repoRoot);
    const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

    const result = await merge(runId, ["--squash"], repoRoot);

    expect(result.code).toBe(0);
    expect(result.out).not.toContain("already integrated");
    const head = await getHeadSha(repoRoot);
    expect(head).not.toBe(baseHead);
    expect((await git(repoRoot, ["ls-tree", "HEAD", "sub"])).stdout).toContain("2".repeat(40));
    expect(await branchExists(repoRoot, featureBranch)).toBe(false);
    expect(readStateFile(statePath).merge_commit).toBe(head);
  });

  const failures: Array<{ name: string; gate: string; resolver: Resolver; message: string }> = [
    {
      name: "the resolver fails",
      gate: "true",
      resolver: giveUp,
      message: "Conflict resolution failed",
    },
    {
      name: "post-resolution gates fail",
      gate: "false",
      resolver: resolveShared,
      message: "Post-sync gates failed",
    },
  ];
  for (const failure of failures) {
    for (const startOnFeature of [false, true]) {
      const start = startOnFeature ? "feature" : "main";
      test(`rolls back when ${failure.name} (checkout on ${start})`, async () => {
        const runId = `20261229-1002-merge-resolve-fail-${start}`;
        const featureBranch = `feat/${runId}`;
        const { repoRoot, baseHead } = await createConflictRepo(featureBranch, failure.gate);
        const featureHead = await revParse(repoRoot, featureBranch);
        if (startOnFeature) {
          await git(repoRoot, ["checkout", featureBranch]);
        }
        const statePath = writeRunFixture({ runId, repoRoot, featureBranch });

        const result = await mergeResolving(runId, [], failure.resolver);

        expect(result.code).toBe(1);
        expect(result.err).toContain('failed in repository "default"');
        expect(result.err).toContain(failure.message);
        expect(result.err).toContain("No base branch was merged or modified.");
        expect(await revParse(repoRoot, "refs/heads/main")).toBe(baseHead);
        expect(await revParse(repoRoot, featureBranch)).toBe(featureHead);
        expect(await getCurrentBranch(repoRoot)).toBe(startOnFeature ? featureBranch : "main");
        const state = readStateFile(statePath);
        expect(state.merged_at).toBeNull();
        expect(state.merge_commit).toBeNull();
        await expectNoLeftovers(repoRoot);
      });
    }
  }

  test("does not fast-forward the base branch from origin when resolution fails", async () => {
    const runId = "20261229-1008-merge-resolve-remote";
    const featureBranch = `feat/${runId}`;
    const { repoRoot, baseHead } = await createConflictRepo(featureBranch);
    const bare = createTempDir("pato-merge-origin-");
    await git(bare, ["init", "--bare", "-b", "main"]);
    await git(repoRoot, ["remote", "add", "origin", bare]);
    await git(repoRoot, ["push", "origin", "main"]);
    const publisher = createTempDir("pato-merge-publisher-");
    await git(publisher, ["clone", bare, "."]);
    await git(publisher, ["config", "user.email", "publisher@example.com"]);
    await git(publisher, ["config", "user.name", "Pato Publisher"]);
    writeFileSync(join(publisher, "remote.txt"), "from origin\n", "utf-8");
    await git(publisher, ["add", "-A"]);
    await git(publisher, ["commit", "-m", "remote change"]);
    expect((await git(publisher, ["push", "origin", "main"])).exitCode).toBe(0);
    writeRunFixture({ runId, repoRoot, featureBranch });

    const result = await mergeResolving(runId, [], giveUp);

    expect(result.code).toBe(1);
    expect(result.err).toContain("No base branch was merged or modified.");
    expect(await revParse(repoRoot, "refs/heads/main")).toBe(baseHead);
    await expectNoLeftovers(repoRoot);
  });

  async function createCleanRepo(featureBranch: string): Promise<string> {
    const repoRoot = await initRepo();
    await addFeatureCommits(repoRoot, featureBranch, { "feature.txt": "feature\n" });
    return repoRoot;
  }

  test("merges a multi-repo run with one clean and one conflicting repo", async () => {
    const runId = "20261229-1003-merge-resolve-multi";
    const featureBranch = `feat/${runId}`;
    const api = await createCleanRepo(featureBranch);
    const { repoRoot: web } = await createConflictRepo(featureBranch, RESOLVED_GATE);
    const statePath = writeMultiRunFixture(runId, { api, web }, featureBranch);
    const merge_bases = { api: await getHeadSha(api), web: await getHeadSha(web) };

    const result = await mergeResolving(runId);

    expect(result.code).toBe(0);
    expect(result.out).toContain("across 2 repositories");
    expect(agentCalls).toHaveLength(1);
    expect(readFileSync(join(api, "feature.txt"), "utf-8")).toBe("feature\n");
    expect(readFileSync(join(web, "shared.txt"), "utf-8")).toBe("resolved\n");
    const state = readStateFile(statePath);
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commits).toEqual({
      api: await getHeadSha(api),
      web: await getHeadSha(web),
    });
    expect(state.merge_bases).toEqual(merge_bases);
    expect(state.merge_base).toBe(merge_bases.api);
    await expectNoLeftovers(api);
    await expectNoLeftovers(web);
  });

  for (const failure of failures) {
    test(`merges no multi-repo base branch when ${failure.name} in the last repo`, async () => {
      const runId = "20261229-1004-merge-resolve-multi-fail";
      const featureBranch = `feat/${runId}`;
      const docs = await createCleanRepo(featureBranch);
      const { repoRoot: api } = await createConflictRepo(featureBranch, RESOLVED_GATE);
      const { repoRoot: web } = await createConflictRepo(featureBranch, failure.gate);
      // `api` is synced first and must be restored; it starts on the feature branch.
      await git(api, ["checkout", featureBranch]);
      const repos = [docs, api, web];
      const snapshot = async (repoRoot: string) => ({
        refs: (await git(repoRoot, ["for-each-ref"])).stdout,
        branch: await getCurrentBranch(repoRoot),
      });
      const before = await Promise.all(repos.map(snapshot));
      const statePath = writeMultiRunFixture(runId, { docs, api, web }, featureBranch);

      const result = await mergeResolving(runId, [], async (options) => {
        const resolver = basename(options.cwd).includes("-web-") ? failure.resolver : resolveShared;
        await resolver(options);
      });

      expect(result.code).toBe(1);
      expect(result.err).toContain('failed in repository "web"');
      expect(result.err).toContain(failure.message);
      expect(result.err).toContain(`Repository "api": Rolled back "${featureBranch}"`);
      expect(await Promise.all(repos.map(snapshot))).toEqual(before);
      const state = readStateFile(statePath);
      expect(state.merged_at).toBeNull();
      expect(state.merge_commit).toBeNull();
      expect(state.merge_commits).toBeUndefined();
      for (const repoRoot of repos) {
        await expectNoLeftovers(repoRoot);
      }
    });
  }
});
