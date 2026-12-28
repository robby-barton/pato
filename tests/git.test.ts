import { afterEach, describe, expect, test } from "bun:test";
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
import { join } from "node:path";
import {
  GitError,
  MergeLock,
  branchExists,
  commitWorktreeChanges,
  createWorktree,
  ensureFeatureBranch,
  getChangedFiles,
  getDiff,
  getHeadSha,
  getRepoRoot,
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
