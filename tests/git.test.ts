import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GitError,
  MergeLock,
  branchExists,
  checkMergePreflight,
  cleanupRunRefs,
  commitWorktreeChanges,
  createWorktree,
  ensureFeatureBranch,
  getChangedFiles,
  getCommitDiffSummary,
  getDiff,
  getCurrentBranch,
  getHeadSha,
  getRepoRoot,
  isWorkingTreeClean,
  mergeFeatureBranch,
  mergeWorktree,
  removeWorktree,
  runGit,
} from "../src/engine/git.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempRepo(): Promise<{ repoRoot: string; worktreeRoot: string }> {
  const base = makeTempDir("loom-git-test-");
  const repoRoot = join(base, "repo");
  const worktreeRoot = join(base, "worktrees");
  mkdirSync(repoRoot, { recursive: true });

  await runGit(["init", "-b", "main"], repoRoot);
  await runGit(["config", "user.name", "Loom Test"], repoRoot);
  await runGit(["config", "user.email", "loom@example.com"], repoRoot);

  writeFileSync(join(repoRoot, "README.md"), "# Test Repo\n", "utf-8");
  writeFileSync(join(repoRoot, ".gitignore"), "ignored.log\n", "utf-8");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", "initial commit"], repoRoot);

  return { repoRoot, worktreeRoot };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("getCommitDiffSummary", () => {
  test("returns stat and patch for a small commit", async () => {
    const { repoRoot } = await initTempRepo();
    await commitFile(repoRoot, "small.txt", "hello\nworld\n", "add small file");
    const sha = await getHeadSha(repoRoot);

    const summary = await getCommitDiffSummary(repoRoot, sha);
    expect(summary).toContain("small.txt");
    expect(summary).toContain("insertion");
    expect(summary).toContain("diff --git");
    expect(summary).toContain("+hello");
    expect(summary).not.toContain("...[truncated]");
  });

  test("truncates a large patch while preserving the diffstat", async () => {
    const { repoRoot } = await initTempRepo();
    const content = `${Array.from(
      { length: 1000 },
      (_, i) => `line ${i} ${"x".repeat(20)}`,
    ).join("\n")}\n`;
    await commitFile(repoRoot, "big.txt", content, "add big file");
    const sha = await getHeadSha(repoRoot);

    const summary = await getCommitDiffSummary(repoRoot, sha, {
      maxChars: 1200,
      maxStatChars: 300,
    });

    expect(summary.length).toBeLessThanOrEqual(1200);
    expect(summary).toContain("big.txt");
    expect(summary).toContain("insertion");
    expect(summary).toContain("diff --git");
    expect(summary.endsWith("\n...[truncated]")).toBe(true);
    expect(summary.indexOf("diff --git")).toBeGreaterThan(summary.indexOf("big.txt"));
  });

  test("reserves room for the complete truncation marker when little patch space remains", async () => {
    const { repoRoot } = await initTempRepo();
    const content = `${Array.from(
      { length: 400 },
      (_, i) => `line ${i} ${"y".repeat(20)}`,
    ).join("\n")}\n`;
    await commitFile(repoRoot, "medium.txt", content, "add medium file");
    const sha = await getHeadSha(repoRoot);

    const statRes = await runGit(
      ["show", "--stat", "--format=", "--no-color", sha],
      repoRoot,
    );
    const statLength = statRes.stdout.trimEnd().length;
    // Enough room for the full diffstat plus only a handful of patch characters.
    const maxChars = statLength + 1 + 5;

    const summary = await getCommitDiffSummary(repoRoot, sha, {
      maxChars,
      maxStatChars: statLength + 100,
    });

    expect(summary.length).toBeLessThanOrEqual(maxChars);
    expect(summary).toContain("medium.txt");
    expect(summary.endsWith("\n...[truncated]")).toBe(true);
  });

  test("bounds output without a partial marker when maxChars is smaller than the marker", async () => {
    const { repoRoot } = await initTempRepo();
    const content = `${Array.from(
      { length: 100 },
      (_, i) => `line ${i} ${"z".repeat(20)}`,
    ).join("\n")}\n`;
    await commitFile(repoRoot, "tiny.txt", content, "add tiny file");
    const sha = await getHeadSha(repoRoot);

    const summary = await getCommitDiffSummary(repoRoot, sha, {
      maxChars: 10,
      maxStatChars: 100,
    });

    expect(summary.length).toBeLessThanOrEqual(10);
    expect(summary).not.toContain("\n...[");
  });

  test("throws GitError when the commit cannot be inspected", async () => {
    const { repoRoot } = await initTempRepo();
    await expect(
      getCommitDiffSummary(repoRoot, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"),
    ).rejects.toBeInstanceOf(GitError);
  });
});

describe("getRepoRoot", () => {
  test("returns the repository root from the repo root directory", async () => {
    const { repoRoot } = await initTempRepo();
    expect(await getRepoRoot(repoRoot)).toBe(realpathSync(repoRoot));
  });

  test("returns the same repository root from a nested subdirectory", async () => {
    const { repoRoot } = await initTempRepo();
    const nestedDir = join(repoRoot, "src", "nested", "deep");
    mkdirSync(nestedDir, { recursive: true });

    expect(await getRepoRoot(nestedDir)).toBe(realpathSync(repoRoot));
    expect(await getRepoRoot(nestedDir)).toBe(await getRepoRoot(repoRoot));
  });

  test("returns null for a non-git temporary directory", async () => {
    const dir = makeTempDir("loom-git-nonrepo-");
    expect(await getRepoRoot(dir)).toBeNull();
  });
});

describe("ensureFeatureBranch", () => {
  test("creates feature branch from base branch and is idempotent", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/20261227-120000-test";

    expect(await branchExists(repoRoot, featureBranch)).toBe(false);
    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);

    // Calling again should be a no-op
    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
  });

  test("throws BRANCH_NOT_FOUND when base branch does not exist", async () => {
    const { repoRoot } = await initTempRepo();
    await expect(
      ensureFeatureBranch(repoRoot, "feat/run-1", "nonexistent"),
    ).rejects.toMatchObject({
      name: "GitError",
      code: "BRANCH_NOT_FOUND",
    });
  });
});

describe("worktree lifecycle & setup", () => {
  test("creates worktree, runs worktree_setup commands, and removes worktree cleanly", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const runId = "20261227-120000-setup";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");

    const wt = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
      worktreeSetup: [
        "echo 'setup-ok' > .setup-marker",
        "mkdir -p generated && echo 'v1' > generated/info.txt",
      ],
    });

    expect(wt.path).toBe(join(worktreeRoot, `${runId}-t1`));
    expect(existsSync(wt.path)).toBe(true);
    expect(readFileSync(join(wt.path, ".setup-marker"), "utf-8").trim()).toBe("setup-ok");
    expect(readFileSync(join(wt.path, "generated/info.txt"), "utf-8").trim()).toBe("v1");
    expect(await branchExists(repoRoot, wt.branch)).toBe(true);

    await removeWorktree({ repoRoot, worktreePath: wt.path, branch: wt.branch });
    expect(existsSync(wt.path)).toBe(false);
    expect(await branchExists(repoRoot, wt.branch)).toBe(false);
  });

  test("cleans up worktree and throws SETUP_COMMAND_FAILED when worktree_setup fails", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const runId = "20261227-120000-fail-setup";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");

    let caught: unknown;
    try {
      await createWorktree({
        repoRoot,
        worktreeRoot,
        runId,
        taskId: "t1",
        featureBranch,
        worktreeSetup: ["echo 'boom' >&2 && exit 42"],
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("SETUP_COMMAND_FAILED");
    expect((caught as GitError).exitCode).toBe(42);
    expect(existsSync(join(worktreeRoot, `${runId}-t1`))).toBe(false);
    expect(await branchExists(repoRoot, `loom/${runId}/t1`)).toBe(false);
  });
});

describe("diff inspection & committing", () => {
  test("getChangedFiles and getDiff include modified, staged, and untracked files (excluding ignored)", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const runId = "20261227-120000-diff";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");

    const wt = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });

    // Modify tracked file
    writeFileSync(join(wt.path, "README.md"), "# Test Repo\nUpdated line\n", "utf-8");
    // Create untracked file
    mkdirSync(join(wt.path, "src"), { recursive: true });
    writeFileSync(join(wt.path, "src/hello.ts"), "export const hello = 'world';\n", "utf-8");
    // Create ignored file (should not appear)
    writeFileSync(join(wt.path, "ignored.log"), "secret\n", "utf-8");

    const changed = await getChangedFiles(wt.path);
    expect(changed).toEqual(["README.md", "src/hello.ts"]);

    const diff = await getDiff(wt.path);
    expect(diff).toContain("Updated line");
    expect(diff).toContain("export const hello = 'world';");

    const commitRes = await commitWorktreeChanges({
      worktreePath: wt.path,
      taskId: "t1",
      title: "Add hello module",
    });
    expect(commitRes.committed).toBe(true);
    expect(commitRes.commitSha.length).toBe(40);

    const logRes = await runGit(["log", "-1", "--pretty=%s"], wt.path);
    expect(logRes.stdout.trim()).toBe("feat(t1): Add hello module");

    // Second commit with no changes returns committed: false
    const noopCommit = await commitWorktreeChanges({
      worktreePath: wt.path,
      taskId: "t1",
      title: "No-op",
    });
    expect(noopCommit.committed).toBe(false);
    expect(noopCommit.commitSha).toBe(commitRes.commitSha);
  });
});

describe("serialized mergeWorktree & MergeLock", () => {
  test("serializes concurrent rebases and merges into feat/<run-id> with linear history", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const runId = "20261227-120000-parallel";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");

    const mergeLock = new MergeLock();
    const taskIds = ["t1", "t2", "t3"];
    const worktrees = await Promise.all(
      taskIds.map((taskId) =>
        createWorktree({
          repoRoot,
          worktreeRoot,
          runId,
          taskId,
          featureBranch,
        }),
      ),
    );

    // Each worktree writes a disjoint file and commits
    for (const wt of worktrees) {
      writeFileSync(join(wt.path, `${wt.taskId}.txt`), `content from ${wt.taskId}\n`, "utf-8");
      await commitWorktreeChanges({
        worktreePath: wt.path,
        taskId: wt.taskId,
        title: `Add ${wt.taskId}`,
      });
    }

    // Merge all three concurrently through the shared MergeLock
    const results = await Promise.all(
      worktrees.map((wt) =>
        mergeWorktree({
          repoRoot,
          worktreePath: wt.path,
          taskBranch: wt.branch,
          featureBranch,
          mergeLock,
        }),
      ),
    );

    expect(results).toHaveLength(3);
    // At least the 2nd and 3rd merges had to rebase onto the updated feature branch
    expect(results.filter((r) => r.rebased).length).toBe(2);

    // Worktrees and temporary branches are cleaned up
    for (const wt of worktrees) {
      expect(existsSync(wt.path)).toBe(false);
      expect(await branchExists(repoRoot, wt.branch)).toBe(false);
    }

    // Verify feature branch contains all 3 files and has linear commit history (4 commits total)
    const filesRes = await runGit(["ls-tree", "-r", "--name-only", featureBranch], repoRoot);
    const files = filesRes.stdout.trim().split("\n");
    expect(files).toContain("t1.txt");
    expect(files).toContain("t2.txt");
    expect(files).toContain("t3.txt");

    const revCount = await runGit(["rev-list", "--count", featureBranch], repoRoot);
    expect(revCount.stdout.trim()).toBe("4");

    // Verify `main` was not modified
    const mainCount = await runGit(["rev-list", "--count", "main"], repoRoot);
    expect(mainCount.stdout.trim()).toBe("1");
  });

  test("fast-forwards cleanly when repoRoot has feat/<run-id> checked out", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const runId = "20261227-120000-checkedout";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    await runGit(["checkout", featureBranch], repoRoot);

    const mergeLock = new MergeLock();
    const wt = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });

    writeFileSync(join(wt.path, "feature.txt"), "hello\n", "utf-8");
    await commitWorktreeChanges({
      worktreePath: wt.path,
      taskId: "t1",
      title: "Add feature file",
    });

    const mergeRes = await mergeWorktree({
      repoRoot,
      worktreePath: wt.path,
      taskBranch: wt.branch,
      featureBranch,
      mergeLock,
    });

    expect(await getHeadSha(repoRoot)).toBe(mergeRes.commitSha);
    expect(readFileSync(join(repoRoot, "feature.txt"), "utf-8")).toBe("hello\n");
  });

  test("aborts rebase, keeps worktree intact, and releases lock on rebase conflict", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const runId = "20261227-120000-conflict";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");

    const mergeLock = new MergeLock();
    const wt1 = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });
    const wt2 = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t2",
      featureBranch,
    });
    const wt3 = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t3",
      featureBranch,
    });

    // t1 and t2 both edit the same line in README.md -> conflict
    writeFileSync(join(wt1.path, "README.md"), "# Version from t1\n", "utf-8");
    await commitWorktreeChanges({ worktreePath: wt1.path, taskId: "t1", title: "Edit README t1" });

    writeFileSync(join(wt2.path, "README.md"), "# Version from t2\n", "utf-8");
    await commitWorktreeChanges({ worktreePath: wt2.path, taskId: "t2", title: "Edit README t2" });

    // t3 edits a separate file -> should still merge after t2 fails
    writeFileSync(join(wt3.path, "ok.txt"), "independent\n", "utf-8");
    await commitWorktreeChanges({ worktreePath: wt3.path, taskId: "t3", title: "Add ok.txt" });

    await mergeWorktree({
      repoRoot,
      worktreePath: wt1.path,
      taskBranch: wt1.branch,
      featureBranch,
      mergeLock,
    });

    let caught: unknown;
    try {
      await mergeWorktree({
        repoRoot,
        worktreePath: wt2.path,
        taskBranch: wt2.branch,
        featureBranch,
        mergeLock,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("REBASE_CONFLICT");

    // Worktree t2 remains intact and is not stuck mid-rebase
    expect(existsSync(wt2.path)).toBe(true);
    const statusRes = await runGit(["status", "--porcelain"], wt2.path);
    expect(statusRes.stdout.trim()).toBe("");

    // MergeLock was released, so t3 merges cleanly
    const t3Res = await mergeWorktree({
      repoRoot,
      worktreePath: wt3.path,
      taskBranch: wt3.branch,
      featureBranch,
      mergeLock,
    });
    expect(t3Res.commitSha.length).toBe(40);
  });
});

describe("isWorkingTreeClean", () => {
  test("returns true for a clean repo (ignoring ignored files) and false for unstaged, staged, or untracked changes", async () => {
    const { repoRoot } = await initTempRepo();

    expect(await isWorkingTreeClean(repoRoot)).toBe(true);

    // Ignored files do not make the tree dirty
    writeFileSync(join(repoRoot, "ignored.log"), "ignored\n", "utf-8");
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);

    // Unstaged modification
    writeFileSync(join(repoRoot, "README.md"), "# Changed\n", "utf-8");
    expect(await isWorkingTreeClean(repoRoot)).toBe(false);

    // Restore and stage a change
    writeFileSync(join(repoRoot, "README.md"), "# Test Repo\n", "utf-8");
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    writeFileSync(join(repoRoot, "staged.txt"), "staged\n", "utf-8");
    await runGit(["add", "staged.txt"], repoRoot);
    expect(await isWorkingTreeClean(repoRoot)).toBe(false);

    // Reset staged and leave an untracked file
    await runGit(["reset", "--hard", "HEAD"], repoRoot);
    await runGit(["clean", "-fd"], repoRoot);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    writeFileSync(join(repoRoot, "untracked.txt"), "untracked\n", "utf-8");
    expect(await isWorkingTreeClean(repoRoot)).toBe(false);
  });

  test("throws GitError when git status fails", async () => {
    const dir = makeTempDir("loom-git-not-a-repo-");
    await expect(isWorkingTreeClean(dir)).rejects.toBeInstanceOf(GitError);
  });

  test("reports untracked files even when status.showUntrackedFiles=no is configured", async () => {
    const { repoRoot } = await initTempRepo();
    await runGit(["config", "status.showUntrackedFiles", "no"], repoRoot);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);

    writeFileSync(join(repoRoot, "untracked.txt"), "untracked\n", "utf-8");
    expect(await isWorkingTreeClean(repoRoot)).toBe(false);
  });
});

async function commitFile(
  repoRoot: string,
  file: string,
  content: string,
  message: string,
): Promise<void> {
  writeFileSync(join(repoRoot, file), content, "utf-8");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", message], repoRoot);
}

async function createFeatureWithCommit(
  repoRoot: string,
  featureBranch: string,
  file: string,
  content: string,
  message = "feature commit",
): Promise<void> {
  await ensureFeatureBranch(repoRoot, featureBranch, "main");
  await runGit(["checkout", featureBranch], repoRoot);
  await commitFile(repoRoot, file, content, message);
  await runGit(["checkout", "main"], repoRoot);
}

describe("checkMergePreflight", () => {
  test("passes for a clean repo with both branches without mutating state", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/preflight-ok";
    await createFeatureWithCommit(repoRoot, featureBranch, "ok.txt", "ok\n");
    const headBefore = await getHeadSha(repoRoot);
    const branchBefore = await getCurrentBranch(repoRoot);

    await expect(
      checkMergePreflight({ repoRoot, baseBranch: "main", featureBranch }),
    ).resolves.toBeUndefined();

    expect(await getHeadSha(repoRoot)).toBe(headBefore);
    expect(await getCurrentBranch(repoRoot)).toBe(branchBefore);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
  });

  test("checks cleanliness without refreshing or writing the index", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/preflight-readonly";
    await createFeatureWithCommit(repoRoot, featureBranch, "feature.txt", "feature\n");

    const indexPath = join(repoRoot, ".git", "index");
    const oldDate = new Date("2001-01-01T00:00:00.000Z");
    // Touch a tracked file without changing its content so git would normally
    // refresh the stat cache in the index.
    utimesSync(
      join(repoRoot, "README.md"),
      new Date("2002-01-01T00:00:00.000Z"),
      new Date("2002-01-01T00:00:00.000Z"),
    );
    utimesSync(indexPath, oldDate, oldDate);

    await checkMergePreflight({ repoRoot, baseBranch: "main", featureBranch });

    expect(Math.trunc(statSync(indexPath).mtimeMs)).toBe(oldDate.getTime());
  });

  test("rejects a dirty working tree without modifying the repo", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/preflight-dirty";
    await createFeatureWithCommit(repoRoot, featureBranch, "clean.txt", "clean\n");
    const headBefore = await getHeadSha(repoRoot);
    writeFileSync(join(repoRoot, "dirty.txt"), "dirty\n", "utf-8");

    await expect(
      checkMergePreflight({ repoRoot, baseBranch: "main", featureBranch }),
    ).rejects.toMatchObject({ name: "GitError", code: "DIRTY_WORKING_TREE" });

    expect(await getHeadSha(repoRoot)).toBe(headBefore);
    expect(existsSync(join(repoRoot, "dirty.txt"))).toBe(true);
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
  });

  test("rejects an in-progress merge marker even when the tree is clean", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/preflight-in-progress";
    await createFeatureWithCommit(repoRoot, featureBranch, "README.md", "# Feature\n");
    await commitFile(repoRoot, "README.md", "# Main\n", "main edit");
    const baseBefore = await getHeadSha(repoRoot);

    await runGit(["merge", "--no-ff", featureBranch, "-m", "user merge"], repoRoot);
    writeFileSync(join(repoRoot, "README.md"), "# Main\n", "utf-8");
    await runGit(["add", "README.md"], repoRoot);

    const mergeHeadPath = join(repoRoot, ".git", "MERGE_HEAD");
    expect(existsSync(mergeHeadPath)).toBe(true);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);

    await expect(
      checkMergePreflight({ repoRoot, baseBranch: "main", featureBranch }),
    ).rejects.toMatchObject({ name: "GitError", code: "DIRTY_WORKING_TREE" });

    expect(existsSync(mergeHeadPath)).toBe(true);
    expect(await getHeadSha(repoRoot)).toBe(baseBefore);
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
  });

  test("rejects a missing base branch with BRANCH_NOT_FOUND", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/preflight-missing-base";
    await createFeatureWithCommit(repoRoot, featureBranch, "f.txt", "f\n");
    const headBefore = await getHeadSha(repoRoot);

    await expect(
      checkMergePreflight({ repoRoot, baseBranch: "no-such-base", featureBranch }),
    ).rejects.toMatchObject({ name: "GitError", code: "BRANCH_NOT_FOUND" });

    expect(await getHeadSha(repoRoot)).toBe(headBefore);
    expect(await getCurrentBranch(repoRoot)).toBe("main");
  });

  test("rejects a missing feature branch with BRANCH_NOT_FOUND", async () => {
    const { repoRoot } = await initTempRepo();
    const headBefore = await getHeadSha(repoRoot);

    await expect(
      checkMergePreflight({
        repoRoot,
        baseBranch: "main",
        featureBranch: "feat/preflight-missing-feature",
      }),
    ).rejects.toMatchObject({ name: "GitError", code: "BRANCH_NOT_FOUND" });

    expect(await getHeadSha(repoRoot)).toBe(headBefore);
    expect(await getCurrentBranch(repoRoot)).toBe("main");
  });
});

describe("cleanupRunRefs", () => {
  test("removes linked task worktrees and run refs without touching unrelated branches or refs", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    mkdirSync(worktreeRoot, { recursive: true });
    const runId = "20261227-120000-cleanup";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");

    // Unrelated branch, ref, and linked worktree must survive cleanup.
    await runGit(["branch", "unrelated-branch"], repoRoot);
    await runGit(["branch", "loom/other-run/t1"], repoRoot);
    await runGit(["update-ref", "refs/loom/other-run/t1", "HEAD"], repoRoot);
    const unrelatedWorktree = join(worktreeRoot, "unrelated-wt");
    await runGit(["worktree", "add", unrelatedWorktree, "unrelated-branch"], repoRoot);

    const wt1 = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });
    const wt2 = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t2",
      featureBranch,
    });
    await runGit(["update-ref", `refs/loom/${runId}/t1`, "HEAD"], repoRoot);
    await runGit(["update-ref", `refs/loom/${runId}/t2`, "HEAD"], repoRoot);

    const result = await cleanupRunRefs(repoRoot, runId);
    expect(result).toEqual({ removedWorktrees: 2, deletedRefs: 4 });

    expect(existsSync(wt1.path)).toBe(false);
    expect(existsSync(wt2.path)).toBe(false);
    expect(existsSync(unrelatedWorktree)).toBe(true);

    expect(await branchExists(repoRoot, `loom/${runId}/t1`)).toBe(false);
    expect(await branchExists(repoRoot, `loom/${runId}/t2`)).toBe(false);
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
    expect(await branchExists(repoRoot, "unrelated-branch")).toBe(true);
    expect(await branchExists(repoRoot, "loom/other-run/t1")).toBe(true);

    const runRefs = await runGit(
      [
        "for-each-ref",
        "--format=%(refname)",
        `refs/loom/${runId}`,
        `refs/heads/loom/${runId}`,
      ],
      repoRoot,
    );
    expect(runRefs.stdout.trim()).toBe("");

    const otherRef = await runGit(
      ["show-ref", "--verify", "refs/loom/other-run/t1"],
      repoRoot,
    );
    expect(otherRef.exitCode).toBe(0);

    const worktreeList = await runGit(["worktree", "list", "--porcelain"], repoRoot);
    // Git reports canonical worktree paths (e.g. /private/var on macOS while
    // tmpdir() may return /var), so compare against the resolved path.
    expect(worktreeList.stdout).toContain(realpathSync(unrelatedWorktree));
    expect(worktreeList.stdout).toContain("branch refs/heads/unrelated-branch");
    expect(worktreeList.stdout).not.toContain(`${runId}-t1`);
    expect(worktreeList.stdout).not.toContain(`${runId}-t2`);
  });

  test("removes linked worktrees whose paths require C-quoting", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const runId = "20261227-120000-quoted";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");

    const weirdWorktreeRoot = join(worktreeRoot, 'wéird "dir"-日本語');
    const wt = await createWorktree({
      repoRoot,
      worktreeRoot: weirdWorktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });

    const result = await cleanupRunRefs(repoRoot, runId);
    expect(result).toEqual({ removedWorktrees: 1, deletedRefs: 1 });
    expect(existsSync(wt.path)).toBe(false);
    expect(await branchExists(repoRoot, wt.branch)).toBe(false);
    const worktreeList = await runGit(["worktree", "list", "--porcelain"], repoRoot);
    expect(worktreeList.stdout).not.toContain(runId);
  });

  test("removes locked linked worktrees via Git instead of leaving registrations behind", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const runId = "20261227-120000-locked";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    const wt = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });
    await runGit(
      ["worktree", "lock", "--reason", "cleanup test", wt.path],
      repoRoot,
    );
    const canonicalWtPath = realpathSync(wt.path);

    const result = await cleanupRunRefs(repoRoot, runId);
    expect(result).toEqual({ removedWorktrees: 1, deletedRefs: 1 });
    expect(existsSync(wt.path)).toBe(false);
    expect(await branchExists(repoRoot, wt.branch)).toBe(false);
    const worktreeList = await runGit(["worktree", "list", "--porcelain"], repoRoot);
    expect(worktreeList.stdout).not.toContain(canonicalWtPath);
  });

  test("cleans up when repoRoot itself is a matching linked worktree", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const runId = "20261227-120000-linked-root";
    const featureBranch = `feat/${runId}`;
    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    const wt1 = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });
    const wt2 = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t2",
      featureBranch,
    });
    await runGit(["update-ref", `refs/loom/${runId}/t1`, "HEAD"], repoRoot);

    const result = await cleanupRunRefs(wt1.path, runId);
    expect(result).toEqual({ removedWorktrees: 2, deletedRefs: 3 });
    expect(existsSync(wt1.path)).toBe(false);
    expect(existsSync(wt2.path)).toBe(false);
    expect(existsSync(repoRoot)).toBe(true);
    expect(await branchExists(repoRoot, wt1.branch)).toBe(false);
    expect(await branchExists(repoRoot, wt2.branch)).toBe(false);
    const otherRef = await runGit(
      ["show-ref", "--verify", `refs/loom/${runId}/t1`],
      repoRoot,
    );
    expect(otherRef.exitCode).not.toBe(0);
  });

  test("deletes symbolic run refs without dereferencing unrelated target branches", async () => {
    const { repoRoot } = await initTempRepo();
    const runId = "20261227-120000-symbolic";
    await runGit(["branch", "unrelated-target"], repoRoot);
    await runGit(
      ["symbolic-ref", `refs/loom/${runId}/sym`, "refs/heads/unrelated-target"],
      repoRoot,
    );

    const result = await cleanupRunRefs(repoRoot, runId);
    expect(result).toEqual({ removedWorktrees: 0, deletedRefs: 1 });
    expect(await branchExists(repoRoot, "unrelated-target")).toBe(true);
    const symRes = await runGit(
      ["symbolic-ref", "-q", `refs/loom/${runId}/sym`],
      repoRoot,
    );
    expect(symRes.exitCode).not.toBe(0);
  });
});

describe("mergeFeatureBranch", () => {
  test("performs a standard --no-ff merge, deletes feature branch with -d, and checks out base branch", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-standard";
    await createFeatureWithCommit(repoRoot, featureBranch, "feature.txt", "hello\n");
    const featureSha = (await runGit(["rev-parse", featureBranch], repoRoot)).stdout.trim();
    const baseBefore = await getHeadSha(repoRoot);

    // Leave a different branch checked out to verify checkout of baseBranch
    await runGit(["checkout", featureBranch], repoRoot);

    const result = await mergeFeatureBranch({
      repoRoot,
      baseBranch: "main",
      featureBranch,
      message: "Merge feature branch",
    });

    expect(result.branchDeleted).toBe(true);
    expect(await branchExists(repoRoot, featureBranch)).toBe(false);
    expect(await getCurrentBranch(repoRoot)).toBe("main");
    expect(await getHeadSha(repoRoot)).toBe(result.mergeCommit);
    expect(result.mergeCommit).not.toBe(baseBefore);
    expect(result.mergeCommit).not.toBe(featureSha);

    const parentsRes = await runGit(
      ["rev-list", "--parents", "-n", "1", result.mergeCommit],
      repoRoot,
    );
    const parents = parentsRes.stdout.trim().split(/\s+/);
    expect(parents).toHaveLength(3);
    expect(parents[1]).toBe(baseBefore);
    expect(parents[2]).toBe(featureSha);

    const subjectRes = await runGit(["log", "-1", "--pretty=%s"], repoRoot);
    expect(subjectRes.stdout.trim()).toBe("Merge feature branch");
    expect(readFileSync(join(repoRoot, "feature.txt"), "utf-8")).toBe("hello\n");
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
  });

  test("performs a squash merge + commit and deletes feature branch with -D", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-squash";
    await createFeatureWithCommit(repoRoot, featureBranch, "a.txt", "a\n", "commit a");
    await runGit(["checkout", featureBranch], repoRoot);
    await commitFile(repoRoot, "b.txt", "b\n", "commit b");
    await runGit(["checkout", "main"], repoRoot);
    const baseBefore = await getHeadSha(repoRoot);
    const featureSha = (await runGit(["rev-parse", featureBranch], repoRoot)).stdout.trim();

    const result = await mergeFeatureBranch({
      repoRoot,
      baseBranch: "main",
      featureBranch,
      message: "Squashed feature",
      squash: true,
    });

    expect(result.branchDeleted).toBe(true);
    expect(await branchExists(repoRoot, featureBranch)).toBe(false);
    expect(await getHeadSha(repoRoot)).toBe(result.mergeCommit);
    expect(result.mergeCommit).not.toBe(baseBefore);
    expect(result.mergeCommit).not.toBe(featureSha);

    // Single parent on base branch (no merge commit)
    const parentsRes = await runGit(
      ["rev-list", "--parents", "-n", "1", result.mergeCommit],
      repoRoot,
    );
    expect(parentsRes.stdout.trim().split(/\s+/)).toHaveLength(2);

    const countRes = await runGit(["rev-list", "--count", "main"], repoRoot);
    expect(countRes.stdout.trim()).toBe("2");

    const subjectRes = await runGit(["log", "-1", "--pretty=%s"], repoRoot);
    expect(subjectRes.stdout.trim()).toBe("Squashed feature");
    expect(readFileSync(join(repoRoot, "a.txt"), "utf-8")).toBe("a\n");
    expect(readFileSync(join(repoRoot, "b.txt"), "utf-8")).toBe("b\n");
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
  });

  test("preserves the feature branch when keepBranch is true", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-keep";
    await createFeatureWithCommit(repoRoot, featureBranch, "kept.txt", "kept\n");

    const result = await mergeFeatureBranch({
      repoRoot,
      baseBranch: "main",
      featureBranch,
      message: "Merge and keep branch",
      keepBranch: true,
    });

    expect(result.branchDeleted).toBe(false);
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
    expect(readFileSync(join(repoRoot, "kept.txt"), "utf-8")).toBe("kept\n");
  });

  test("rejects a dirty working tree with DIRTY_WORKING_TREE", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-dirty";
    await createFeatureWithCommit(repoRoot, featureBranch, "clean.txt", "clean\n");
    const featureSha = (await runGit(["rev-parse", featureBranch], repoRoot)).stdout.trim();

    writeFileSync(join(repoRoot, "dirty.txt"), "dirty\n", "utf-8");

    await expect(
      mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch,
        message: "Should not merge",
      }),
    ).rejects.toMatchObject({ name: "GitError", code: "DIRTY_WORKING_TREE" });

    // Feature branch untouched and not merged
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
    expect((await runGit(["rev-parse", featureBranch], repoRoot)).stdout.trim()).toBe(featureSha);
    expect(existsSync(join(repoRoot, "clean.txt"))).toBe(false);
  });

  test("rejects missing feature or base branch with BRANCH_NOT_FOUND", async () => {
    const { repoRoot } = await initTempRepo();

    await expect(
      mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch: "feat/does-not-exist",
        message: "merge",
      }),
    ).rejects.toMatchObject({ name: "GitError", code: "BRANCH_NOT_FOUND" });

    const featureBranch = "feat/run-base-missing";
    await createFeatureWithCommit(repoRoot, featureBranch, "x.txt", "x\n");

    await expect(
      mergeFeatureBranch({
        repoRoot,
        baseBranch: "no-such-base",
        featureBranch,
        message: "merge",
      }),
    ).rejects.toMatchObject({ name: "GitError", code: "BRANCH_NOT_FOUND" });
  });

  test("rolls back cleanly on a standard merge conflict", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-conflict";
    await createFeatureWithCommit(repoRoot, featureBranch, "README.md", "# Feature version\n");
    await commitFile(repoRoot, "README.md", "# Main version\n", "main edit");
    const baseBefore = await getHeadSha(repoRoot);

    let caught: unknown;
    try {
      await mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch,
        message: "Conflicting merge",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("MERGE_CONFLICT");

    expect(await getHeadSha(repoRoot)).toBe(baseBefore);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    expect(existsSync(join(repoRoot, ".git", "MERGE_HEAD"))).toBe(false);
    expect(readFileSync(join(repoRoot, "README.md"), "utf-8")).toBe("# Main version\n");
    // Feature branch is not deleted on failure
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
  });

  test("rolls back cleanly on a squash merge conflict", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-squash-conflict";
    await createFeatureWithCommit(repoRoot, featureBranch, "README.md", "# Squash feature\n");
    await commitFile(repoRoot, "README.md", "# Main squash version\n", "main edit");
    const baseBefore = await getHeadSha(repoRoot);

    let caught: unknown;
    try {
      await mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch,
        message: "Conflicting squash merge",
        squash: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("MERGE_CONFLICT");

    expect(await getHeadSha(repoRoot)).toBe(baseBefore);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    expect(existsSync(join(repoRoot, ".git", "MERGE_HEAD"))).toBe(false);
    expect(existsSync(join(repoRoot, ".git", "SQUASH_MSG"))).toBe(false);
    expect(readFileSync(join(repoRoot, "README.md"), "utf-8")).toBe("# Main squash version\n");
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
  });

  test("merges the verified local branch ref even when a same-named tag exists", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-tagged";
    const baseBefore = await getHeadSha(repoRoot);
    await createFeatureWithCommit(repoRoot, featureBranch, "branch-only.txt", "from branch\n");
    // Same-named tag points at base, so merging the tag instead of refs/heads
    // would produce no feature changes.
    await runGit(["tag", featureBranch, baseBefore], repoRoot);

    const result = await mergeFeatureBranch({
      repoRoot,
      baseBranch: "main",
      featureBranch,
      message: "Squash merge branch not tag",
      squash: true,
    });

    expect(result.branchDeleted).toBe(true);
    expect(await branchExists(repoRoot, featureBranch)).toBe(false);
    expect(readFileSync(join(repoRoot, "branch-only.txt"), "utf-8")).toBe("from branch\n");
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
  });

  test("preserves a file ignored only by the feature branch instead of deleting it on rollback", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-feature-only-ignore";

    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    // Diverge main so a merge would conflict.
    await commitFile(repoRoot, "README.md", "# Main README\n", "conflicting main edit");

    await runGit(["checkout", featureBranch], repoRoot);
    // Only the feature branch ignores .env; main does not.
    await commitFile(repoRoot, ".gitignore", "ignored.log\n.env\n", "ignore env on feature");
    await commitFile(repoRoot, "README.md", "# Feature README\n", "conflicting feature edit");
    writeFileSync(join(repoRoot, ".env"), "LOCAL_SECRET=1\n", "utf-8");

    let caught: unknown;
    try {
      await mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch,
        message: "Should not delete local file",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("DIRTY_WORKING_TREE");
    expect(existsSync(join(repoRoot, ".env"))).toBe(true);
    expect(readFileSync(join(repoRoot, ".env"), "utf-8")).toBe("LOCAL_SECRET=1\n");
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
    expect(await getCurrentBranch(repoRoot)).toBe(featureBranch);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
  });

  test("preserves files ignored by both branches across a conflict rollback", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-common-ignore";
    await commitFile(repoRoot, ".gitignore", "ignored.log\n.env\n", "ignore env on main");
    await createFeatureWithCommit(repoRoot, featureBranch, "README.md", "# Feature README\n");
    await commitFile(repoRoot, "README.md", "# Main README\n", "conflicting main edit");
    const baseBefore = await getHeadSha(repoRoot);
    writeFileSync(join(repoRoot, ".env"), "LOCAL_SECRET=1\n", "utf-8");

    let caught: unknown;
    try {
      await mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch,
        message: "Conflicting merge",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("MERGE_CONFLICT");
    expect(await getHeadSha(repoRoot)).toBe(baseBefore);
    expect(existsSync(join(repoRoot, ".env"))).toBe(true);
    expect(readFileSync(join(repoRoot, ".env"), "utf-8")).toBe("LOCAL_SECRET=1\n");
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    expect(existsSync(join(repoRoot, ".git", "MERGE_HEAD"))).toBe(false);
  });

  test("commits a standard merge even when branch.<base>.mergeOptions includes --no-commit", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-no-commit-config";
    await createFeatureWithCommit(repoRoot, featureBranch, "configured.txt", "configured\n");
    const baseBefore = await getHeadSha(repoRoot);
    await runGit(["config", "branch.main.mergeOptions", "--no-commit"], repoRoot);

    const result = await mergeFeatureBranch({
      repoRoot,
      baseBranch: "main",
      featureBranch,
      message: "Explicit commit overrides config",
      keepBranch: true,
    });

    expect(result.branchDeleted).toBe(false);
    expect(result.mergeCommit).not.toBe(baseBefore);
    expect(await getHeadSha(repoRoot)).toBe(result.mergeCommit);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    expect(existsSync(join(repoRoot, ".git", "MERGE_HEAD"))).toBe(false);
    expect(readFileSync(join(repoRoot, "configured.txt"), "utf-8")).toBe("configured\n");
  });

  test("does not overwrite an ignored local file when checking out the base branch", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-ignored-file";

    await commitFile(repoRoot, ".gitignore", "ignored.log\n.env\n", "ignore env");
    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    writeFileSync(join(repoRoot, ".env"), "BASE_ENV=1\n", "utf-8");
    await runGit(["add", "-f", ".env"], repoRoot);
    await runGit(["commit", "-m", "track base env"], repoRoot);

    await runGit(["checkout", featureBranch], repoRoot);
    writeFileSync(join(repoRoot, ".env"), "LOCAL_SECRET=1\n", "utf-8");

    let caught: unknown;
    try {
      await mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch,
        message: "Should not overwrite ignored file",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect(readFileSync(join(repoRoot, ".env"), "utf-8")).toBe("LOCAL_SECRET=1\n");
    expect(await getCurrentBranch(repoRoot)).toBe(featureBranch);
  });

  test("rolls back cleanly on a non-conflict squash commit hook failure", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-hook-failure";
    await createFeatureWithCommit(repoRoot, featureBranch, "hook.txt", "hook\n");
    const baseBefore = await getHeadSha(repoRoot);

    const hooksDir = join(repoRoot, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const hookPath = join(hooksDir, "pre-commit");
    writeFileSync(
      hookPath,
      "#!/bin/sh\necho hook-output > hook-output.tmp\nexit 1\n",
      "utf-8",
    );
    chmodSync(hookPath, 0o755);

    let caught: unknown;
    try {
      await mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch,
        message: "Hook fails",
        squash: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("MERGE_FAILED");
    expect(await getHeadSha(repoRoot)).toBe(baseBefore);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    expect(existsSync(join(repoRoot, "hook-output.tmp"))).toBe(false);
    expect(existsSync(join(repoRoot, ".git", "SQUASH_MSG"))).toBe(false);
    expect(existsSync(join(repoRoot, ".git", "MERGE_HEAD"))).toBe(false);
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
  });

  test("rejects an in-progress merge with a clean status without aborting it", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-in-progress-merge";
    await createFeatureWithCommit(repoRoot, featureBranch, "README.md", "# Feature version\n");
    await commitFile(repoRoot, "README.md", "# Main version\n", "main edit");

    const baseBefore = await getHeadSha(repoRoot);
    const featureSha = (await runGit(["rev-parse", featureBranch], repoRoot)).stdout.trim();

    // Start a merge that conflicts, then resolve it to the base branch's version.
    // `git status --porcelain` is empty, but MERGE_HEAD still marks the pending merge.
    await runGit(["merge", "--no-ff", featureBranch, "-m", "user merge"], repoRoot);
    writeFileSync(join(repoRoot, "README.md"), "# Main version\n", "utf-8");
    await runGit(["add", "README.md"], repoRoot);

    const mergeHeadPath = join(repoRoot, ".git", "MERGE_HEAD");
    expect(existsSync(mergeHeadPath)).toBe(true);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    const mergeHeadBefore = readFileSync(mergeHeadPath, "utf-8");

    let caught: unknown;
    try {
      await mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch,
        message: "Should not start a merge",
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("DIRTY_WORKING_TREE");

    // The pre-existing merge state is left exactly as it was.
    expect(existsSync(mergeHeadPath)).toBe(true);
    expect(readFileSync(mergeHeadPath, "utf-8")).toBe(mergeHeadBefore);
    expect(existsSync(join(repoRoot, ".git", "SQUASH_MSG"))).toBe(false);
    expect(await getHeadSha(repoRoot)).toBe(baseBefore);
    expect(await getCurrentBranch(repoRoot)).toBe("main");
    expect(readFileSync(join(repoRoot, "README.md"), "utf-8")).toBe("# Main version\n");
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
    expect((await runGit(["rev-parse", featureBranch], repoRoot)).stdout.trim()).toBe(featureSha);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
  });

  test("rejects a pending squash merge without resetting it", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-pending-squash";
    await createFeatureWithCommit(repoRoot, featureBranch, "README.md", "# Squash feature\n");
    await commitFile(repoRoot, "README.md", "# Main squash version\n", "main edit");

    const baseBefore = await getHeadSha(repoRoot);
    const featureSha = (await runGit(["rev-parse", featureBranch], repoRoot)).stdout.trim();

    // Start a conflicting squash merge and resolve it to the base version so the
    // working tree is clean while SQUASH_MSG remains pending.
    await runGit(["merge", "--squash", featureBranch], repoRoot);
    writeFileSync(join(repoRoot, "README.md"), "# Main squash version\n", "utf-8");
    await runGit(["add", "README.md"], repoRoot);

    const squashMsgPath = join(repoRoot, ".git", "SQUASH_MSG");
    expect(existsSync(squashMsgPath)).toBe(true);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    const squashMsgBefore = readFileSync(squashMsgPath, "utf-8");

    let caught: unknown;
    try {
      await mergeFeatureBranch({
        repoRoot,
        baseBranch: "main",
        featureBranch,
        message: "Should not start a squash merge",
        squash: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(GitError);
    expect((caught as GitError).code).toBe("DIRTY_WORKING_TREE");

    // Pending squash state is preserved and no new merge was started.
    expect(existsSync(squashMsgPath)).toBe(true);
    expect(readFileSync(squashMsgPath, "utf-8")).toBe(squashMsgBefore);
    expect(existsSync(join(repoRoot, ".git", "MERGE_HEAD"))).toBe(false);
    expect(await getHeadSha(repoRoot)).toBe(baseBefore);
    expect(await getCurrentBranch(repoRoot)).toBe("main");
    expect(readFileSync(join(repoRoot, "README.md"), "utf-8")).toBe("# Main squash version\n");
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
    expect((await runGit(["rev-parse", featureBranch], repoRoot)).stdout.trim()).toBe(featureSha);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
  });

  test("reports branch deletion failure without hiding the successful merge", async () => {
    const { repoRoot } = await initTempRepo();
    const featureBranch = "feat/run-checked-out-elsewhere";
    await createFeatureWithCommit(repoRoot, featureBranch, "merged.txt", "merged\n");
    const baseBefore = await getHeadSha(repoRoot);

    const worktreeParent = makeTempDir("loom-git-other-worktree-");
    const otherWorktree = join(worktreeParent, "feature-wt");
    await runGit(["worktree", "add", otherWorktree, featureBranch], repoRoot);

    const result = await mergeFeatureBranch({
      repoRoot,
      baseBranch: "main",
      featureBranch,
      message: "Merge while branch checked out elsewhere",
    });

    expect(result.mergeCommit).not.toBe(baseBefore);
    expect(await getHeadSha(repoRoot)).toBe(result.mergeCommit);
    expect(result.branchDeleted).toBe(false);
    expect(result.branchDeleteError).toBeDefined();
    expect(result.branchDeleteError).toContain(featureBranch);
    expect(await branchExists(repoRoot, featureBranch)).toBe(true);
    expect(await isWorkingTreeClean(repoRoot)).toBe(true);
    expect(readFileSync(join(repoRoot, "merged.txt"), "utf-8")).toBe("merged\n");
  });
});
