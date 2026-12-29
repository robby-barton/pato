import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  branchExists,
  createWorktree,
  ensureBranchUpToDateWithRemote,
  ensureFeatureBranch,
  getCurrentBranch,
  getHeadSha,
  runGit,
} from "../src/engine/git.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

async function configureUser(repo: string): Promise<void> {
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
}

async function commitFile(repo: string, file: string, content: string): Promise<string> {
  writeFileSync(join(repo, file), content, "utf-8");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-m", `update ${file}`);
  return getHeadSha(repo);
}

async function initRepo() {
  const base = mkdtempSync(join(tmpdir(), "pato-remote-sync-"));
  tempDirs.push(base);
  const repoRoot = join(base, "repo");
  mkdirSync(repoRoot);
  await git(repoRoot, "init", "-b", "main");
  await configureUser(repoRoot);
  const initialSha = await commitFile(repoRoot, "README.md", "# Test Repo\n");
  return { base, repoRoot, worktreeRoot: join(base, "worktrees"), initialSha };
}

/** Adds a bare remote holding local `main`, plus a second clone used to advance it. */
async function addRemote(base: string, repoRoot: string, name = "origin") {
  const bare = join(base, `${name}.git`);
  const publisher = join(base, `${name}-publisher`);
  await git(base, "init", "--bare", "-b", "main", bare);
  await git(repoRoot, "remote", "add", name, bare);
  await git(repoRoot, "push", name, "main");
  await git(base, "clone", bare, publisher);
  await configureUser(publisher);

  /** Commits `file` on the remote's `branch` and returns the new remote SHA. */
  const publish = async (branch: string, file: string, content = `${file}\n`) => {
    await git(publisher, "fetch", "origin");
    const exists = await runGit(["rev-parse", "--verify", `origin/${branch}`], publisher);
    await git(
      publisher,
      "checkout",
      "-B",
      branch,
      exists.exitCode === 0 ? `origin/${branch}` : "origin/main",
    );
    const sha = await commitFile(publisher, file, content);
    await git(publisher, "push", "origin", branch);
    return sha;
  };

  return { bare, publish };
}

async function initRepoWithRemote() {
  const repo = await initRepo();
  return { ...repo, ...(await addRemote(repo.base, repo.repoRoot)) };
}

function refSha(repoRoot: string, branch: string): Promise<string> {
  return git(repoRoot, "rev-parse", `refs/heads/${branch}`);
}

describe("ensureBranchUpToDateWithRemote", () => {
  test("reports no_remote and leaves branch and worktree creation unchanged", async () => {
    const { repoRoot, worktreeRoot, initialSha } = await initRepo();

    expect(await ensureBranchUpToDateWithRemote(repoRoot, "main")).toEqual({
      status: "no_remote",
      branch: "main",
      remote: null,
      remoteBranch: null,
      previousSha: initialSha,
      currentSha: initialSha,
    });
    await ensureFeatureBranch(repoRoot, "feat/x", "main");
    const wt = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId: "run",
      taskId: "t1",
      featureBranch: "feat/x",
    });
    expect(await getHeadSha(wt.path)).toBe(initialSha);
  });

  test("throws BRANCH_NOT_FOUND for a missing local branch", async () => {
    const { repoRoot } = await initRepo();
    await expect(ensureBranchUpToDateWithRemote(repoRoot, "nope")).rejects.toMatchObject({
      code: "BRANCH_NOT_FOUND",
    });
  });

  test("fast-forwards a checked-out branch including its working tree", async () => {
    const { repoRoot, initialSha, publish } = await initRepoWithRemote();
    const remoteSha = await publish("main", "remote.txt");

    expect(await ensureBranchUpToDateWithRemote(repoRoot, "main")).toEqual({
      status: "updated",
      branch: "main",
      remote: "origin",
      remoteBranch: "main",
      previousSha: initialSha,
      currentSha: remoteSha,
    });
    expect(await getHeadSha(repoRoot)).toBe(remoteSha);
    expect(readFileSync(join(repoRoot, "remote.txt"), "utf-8")).toBe("remote.txt\n");
    expect(await git(repoRoot, "status", "--porcelain")).toBe("");
  });

  test("fast-forwards a branch checked out in a linked worktree", async () => {
    const { base, repoRoot, publish } = await initRepoWithRemote();
    const linked = join(base, "linked");
    await git(repoRoot, "worktree", "add", "-b", "dev", linked, "main");
    await git(repoRoot, "push", "origin", "dev");
    const remoteSha = await publish("dev", "dev.txt");

    expect((await ensureBranchUpToDateWithRemote(repoRoot, "dev")).status).toBe("updated");
    expect(await getHeadSha(linked)).toBe(remoteSha);
    expect(existsSync(join(linked, "dev.txt"))).toBe(true);
    expect(existsSync(join(repoRoot, "dev.txt"))).toBe(false);
  });

  test("updates a branch that is not checked out without touching the checkout", async () => {
    const { repoRoot, initialSha, publish } = await initRepoWithRemote();
    await git(repoRoot, "checkout", "-b", "other");
    const remoteSha = await publish("main", "remote.txt");

    expect((await ensureBranchUpToDateWithRemote(repoRoot, "main")).status).toBe("updated");
    expect(await refSha(repoRoot, "main")).toBe(remoteSha);
    expect(await getCurrentBranch(repoRoot)).toBe("other");
    expect(await getHeadSha(repoRoot)).toBe(initialSha);
    expect(existsSync(join(repoRoot, "remote.txt"))).toBe(false);
  });

  test("reports up_to_date without fetching", async () => {
    const { repoRoot } = await initRepoWithRemote();
    await git(repoRoot, "update-ref", "-d", "refs/remotes/origin/main");

    expect((await ensureBranchUpToDateWithRemote(repoRoot, "main")).status).toBe("up_to_date");
    const tracking = await runGit(["rev-parse", "--verify", "origin/main"], repoRoot);
    expect(tracking.exitCode).not.toBe(0);
  });

  test("reports ahead and preserves local commits", async () => {
    const { repoRoot } = await initRepoWithRemote();
    const localSha = await commitFile(repoRoot, "local.txt", "local\n");

    expect((await ensureBranchUpToDateWithRemote(repoRoot, "main")).status).toBe("ahead");
    expect(await refSha(repoRoot, "main")).toBe(localSha);
  });

  test("reports no_remote_branch when the remote lacks the branch", async () => {
    const { repoRoot } = await initRepoWithRemote();
    await git(repoRoot, "branch", "local-only");

    expect(await ensureBranchUpToDateWithRemote(repoRoot, "local-only")).toMatchObject({
      status: "no_remote_branch",
      remote: "origin",
      remoteBranch: "local-only",
    });
  });

  test("uses the sole remote when it is not named origin", async () => {
    const { base, repoRoot } = await initRepo();
    const { publish } = await addRemote(base, repoRoot, "upstream");
    const remoteSha = await publish("main", "remote.txt");

    expect(await ensureBranchUpToDateWithRemote(repoRoot, "main")).toMatchObject({
      status: "updated",
      remote: "upstream",
      currentSha: remoteSha,
    });
  });

  test("prefers origin, and returns no_remote for ambiguous remotes", async () => {
    const { base, repoRoot, publish } = await initRepoWithRemote();
    const other = await addRemote(base, repoRoot, "aaa");
    await other.publish("main", "aaa.txt");
    const originSha = await publish("main", "origin.txt");

    expect(await ensureBranchUpToDateWithRemote(repoRoot, "main")).toMatchObject({
      remote: "origin",
      currentSha: originSha,
    });

    await git(repoRoot, "remote", "rename", "origin", "zzz");
    expect((await ensureBranchUpToDateWithRemote(repoRoot, "main")).status).toBe("no_remote");
  });

  test("honors the configured upstream remote and branch name over origin", async () => {
    const { base, repoRoot, publish } = await initRepoWithRemote();
    const fork = await addRemote(base, repoRoot, "fork");
    await publish("main", "origin.txt");
    const forkSha = await fork.publish("trunk", "fork.txt");
    await git(repoRoot, "config", "branch.main.remote", "fork");
    await git(repoRoot, "config", "branch.main.merge", "refs/heads/trunk");

    expect(await ensureBranchUpToDateWithRemote(repoRoot, "main")).toMatchObject({
      status: "updated",
      remote: "fork",
      remoteBranch: "trunk",
      currentSha: forkSha,
    });
    expect(await refSha(repoRoot, "main")).toBe(forkSha);
  });

  test("throws REMOTE_DIVERGED without moving refs or creating branches and worktrees", async () => {
    const { repoRoot, worktreeRoot, publish } = await initRepoWithRemote();
    await publish("main", "remote.txt");
    const localSha = await commitFile(repoRoot, "local.txt", "local\n");

    await expect(ensureBranchUpToDateWithRemote(repoRoot, "main")).rejects.toMatchObject({
      code: "REMOTE_DIVERGED",
    });
    await expect(ensureFeatureBranch(repoRoot, "feat/x", "main")).rejects.toMatchObject({
      code: "REMOTE_DIVERGED",
    });
    await expect(
      createWorktree({ repoRoot, worktreeRoot, runId: "run", taskId: "t1", featureBranch: "main" }),
    ).rejects.toMatchObject({ code: "REMOTE_DIVERGED" });

    expect(await refSha(repoRoot, "main")).toBe(localSha);
    expect(await branchExists(repoRoot, "feat/x")).toBe(false);
    expect(await branchExists(repoRoot, "pato/run/t1")).toBe(false);
    expect(existsSync(join(worktreeRoot, "run-t1"))).toBe(false);
  });

  test("throws REMOTE_SYNC_FAILED when the remote is unreachable", async () => {
    const { repoRoot, worktreeRoot, bare } = await initRepoWithRemote();
    rmSync(bare, { recursive: true, force: true });

    await expect(ensureFeatureBranch(repoRoot, "feat/x", "main")).rejects.toMatchObject({
      code: "REMOTE_SYNC_FAILED",
    });
    await expect(
      createWorktree({ repoRoot, worktreeRoot, runId: "run", taskId: "t1", featureBranch: "main" }),
    ).rejects.toMatchObject({ code: "REMOTE_SYNC_FAILED" });
    expect(await branchExists(repoRoot, "feat/x")).toBe(false);
    expect(existsSync(join(worktreeRoot, "run-t1"))).toBe(false);
  });

  test("throws REMOTE_SYNC_FAILED and keeps a conflicting dirty file", async () => {
    const { repoRoot, initialSha, publish } = await initRepoWithRemote();
    await publish("main", "README.md", "# Remote\n");
    writeFileSync(join(repoRoot, "README.md"), "# Dirty\n", "utf-8");

    await expect(ensureFeatureBranch(repoRoot, "feat/x", "main")).rejects.toMatchObject({
      code: "REMOTE_SYNC_FAILED",
    });
    expect(await getHeadSha(repoRoot)).toBe(initialSha);
    expect(readFileSync(join(repoRoot, "README.md"), "utf-8")).toBe("# Dirty\n");
    expect(await branchExists(repoRoot, "feat/x")).toBe(false);
  });

  test("throws DIRTY_WORKING_TREE when the checkout has a git operation in progress", async () => {
    const { repoRoot, initialSha, publish } = await initRepoWithRemote();
    await publish("main", "remote.txt");
    writeFileSync(join(repoRoot, ".git", "MERGE_HEAD"), `${initialSha}\n`, "utf-8");

    await expect(ensureFeatureBranch(repoRoot, "feat/x", "main")).rejects.toMatchObject({
      code: "DIRTY_WORKING_TREE",
    });
    expect(await getHeadSha(repoRoot)).toBe(initialSha);
    expect(await branchExists(repoRoot, "feat/x")).toBe(false);
  });

  test("throws REMOTE_SYNC_FAILED when the branch's checkout directory is missing", async () => {
    const { base, repoRoot, initialSha, publish } = await initRepoWithRemote();
    const linked = join(base, "linked");
    await git(repoRoot, "worktree", "add", "-b", "dev", linked, "main");
    await git(repoRoot, "push", "origin", "dev");
    await publish("dev", "dev.txt");
    rmSync(linked, { recursive: true, force: true });

    await expect(ensureBranchUpToDateWithRemote(repoRoot, "dev")).rejects.toMatchObject({
      code: "REMOTE_SYNC_FAILED",
      message: expect.stringContaining("git worktree prune"),
    });
    expect(await refSha(repoRoot, "dev")).toBe(initialSha);
  });
});

describe("ensureFeatureBranch remote sync", () => {
  test("fast-forwards the base branch before creating the feature branch", async () => {
    const { repoRoot, publish } = await initRepoWithRemote();
    const remoteSha = await publish("main", "remote.txt");
    const messages: string[] = [];

    await ensureFeatureBranch(repoRoot, "feat/x", "main", { log: (m) => messages.push(m) });

    expect(await refSha(repoRoot, "main")).toBe(remoteSha);
    expect(await refSha(repoRoot, "feat/x")).toBe(remoteSha);
    expect(messages).toEqual(['Fast-forwarded "main" from origin/main']);
  });

  test("fast-forwards an existing feature branch tracked on the remote", async () => {
    const { repoRoot, initialSha, publish } = await initRepoWithRemote();
    await git(repoRoot, "branch", "feat/x");
    const featureSha = await publish("feat/x", "feature.txt");
    await publish("main", "main.txt");
    const messages: string[] = [];

    await ensureFeatureBranch(repoRoot, "feat/x", "main", { log: (m) => messages.push(m) });

    expect(await refSha(repoRoot, "feat/x")).toBe(featureSha);
    expect(await refSha(repoRoot, "main")).toBe(initialSha);
    expect(messages).toEqual(['Fast-forwarded "feat/x" from origin/feat/x']);
  });

  test("skips the remote when syncRemote is false", async () => {
    const { repoRoot, initialSha, publish } = await initRepoWithRemote();
    await publish("main", "remote.txt");

    await ensureFeatureBranch(repoRoot, "feat/x", "main", { syncRemote: false });

    expect(await refSha(repoRoot, "feat/x")).toBe(initialSha);
    expect(await refSha(repoRoot, "main")).toBe(initialSha);
  });

  test("does not make a feature branch track a remote-tracking base", async () => {
    const { repoRoot, publish } = await initRepoWithRemote();

    await ensureFeatureBranch(repoRoot, "feat/x", "origin/main");
    await publish("main", "remote.txt");

    expect(await ensureBranchUpToDateWithRemote(repoRoot, "feat/x")).toMatchObject({
      status: "no_remote_branch",
      remoteBranch: "feat/x",
    });
  });
});

describe("createWorktree remote sync", () => {
  test("fast-forwards the feature branch unless syncRemote is false", async () => {
    const { repoRoot, worktreeRoot, initialSha, publish } = await initRepoWithRemote();
    await git(repoRoot, "branch", "feat/x");
    const remoteSha = await publish("feat/x", "feature.txt");
    const options = { repoRoot, worktreeRoot, runId: "run", featureBranch: "feat/x" };

    const stale = await createWorktree({ ...options, taskId: "t1", syncRemote: false });
    expect(await getHeadSha(stale.path)).toBe(initialSha);

    const synced = await createWorktree({ ...options, taskId: "t2" });
    expect(await getHeadSha(synced.path)).toBe(remoteSha);
    expect(await refSha(repoRoot, "feat/x")).toBe(remoteSha);
  });
});
