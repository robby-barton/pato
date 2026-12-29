import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  branchExists,
  deleteLocalBranch,
  deleteRunnerRef,
  GitError,
  isBranchMerged,
  listGitWorktrees,
  listLocalBranchesByPrefix,
  listRunnerRefsByPrefix,
  removeLinkedWorktreeCleanly,
  runGit,
} from "../src/engine/git.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

async function initTempRepo(): Promise<{ repoRoot: string; worktreeRoot: string }> {
  const base = makeTempDir("pato-git-prune-test-");
  const repoRoot = join(base, "repo");
  const worktreeRoot = join(base, "work trees");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });

  await git(repoRoot, "init", "-b", "main");
  await git(repoRoot, "config", "user.name", "Pato Test");
  await git(repoRoot, "config", "user.email", "pato@example.com");

  writeFileSync(join(repoRoot, "README.md"), "# Test Repo\n", "utf-8");
  await git(repoRoot, "add", "-A");
  await git(repoRoot, "commit", "-m", "initial commit");

  return { repoRoot, worktreeRoot };
}

async function addWorktree(
  repoRoot: string,
  worktreeRoot: string,
  name: string,
  branch = `pato/r1/${name.replaceAll(" ", "-")}`,
): Promise<string> {
  const path = join(worktreeRoot, name);
  await git(repoRoot, "worktree", "add", "-b", branch, path);
  return path;
}

/** Creates `branch` with one commit that is not reachable from `main`. */
async function createUnmergedBranch(repoRoot: string, branch: string): Promise<void> {
  await git(repoRoot, "checkout", "-b", branch);
  await git(repoRoot, "commit", "--allow-empty", "-m", `work on ${branch}`);
  await git(repoRoot, "checkout", "main");
}

async function registeredPaths(repoRoot: string): Promise<string[]> {
  return (await listGitWorktrees(repoRoot)).map((entry) => entry.path);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("listGitWorktrees", () => {
  test("lists the primary checkout first and reports linked worktree flags", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const onBranch = await addWorktree(repoRoot, worktreeRoot, "on branch");
    const detached = join(worktreeRoot, "detached");
    await git(repoRoot, "worktree", "add", "--detach", detached);
    const locked = await addWorktree(repoRoot, worktreeRoot, "locked");
    await git(repoRoot, "worktree", "lock", locked);
    const lockedReason = await addWorktree(repoRoot, worktreeRoot, "locked-reason");
    await git(repoRoot, "worktree", "lock", "--reason", "keep me", lockedReason);
    const missing = await addWorktree(repoRoot, worktreeRoot, "missing");
    rmSync(missing, { recursive: true, force: true });

    const entries = await listGitWorktrees(repoRoot);
    expect(entries[0]?.path).toBe(realpathSync(repoRoot));
    expect(entries[0]?.branch).toBe("refs/heads/main");

    const byName = new Map(entries.map((e) => [e.path.split("/").pop()!, e]));
    const flags = { detached: false, locked: false, prunable: false };
    expect(byName.get("on branch")).toEqual({
      path: realpathSync(onBranch),
      branch: "refs/heads/pato/r1/on-branch",
      ...flags,
    });
    expect(byName.get("detached")).toMatchObject({ ...flags, branch: null, detached: true });
    expect(byName.get("locked")).toMatchObject({ ...flags, locked: true });
    expect(byName.get("locked-reason")).toMatchObject({ ...flags, locked: true });
    expect(byName.get("missing")).toMatchObject({ ...flags, prunable: true });
  });
});

describe("removeLinkedWorktreeCleanly", () => {
  test("removes clean, dirty, and locked worktrees but keeps their branches", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const clean = await addWorktree(repoRoot, worktreeRoot, "clean");
    const dirty = await addWorktree(repoRoot, worktreeRoot, "dirty");
    writeFileSync(join(dirty, "untracked.txt"), "dirty\n", "utf-8");
    const locked = await addWorktree(repoRoot, worktreeRoot, "locked");
    writeFileSync(join(locked, "untracked.txt"), "dirty\n", "utf-8");
    await git(repoRoot, "worktree", "lock", locked);

    for (const path of [clean, dirty, locked]) {
      await removeLinkedWorktreeCleanly(repoRoot, path);
      expect(existsSync(path)).toBe(false);
    }

    expect(await registeredPaths(repoRoot)).toEqual([realpathSync(repoRoot)]);
    for (const name of ["clean", "dirty", "locked"]) {
      expect(await branchExists(repoRoot, `pato/r1/${name}`)).toBe(true);
    }
  });

  test("accepts a repo-relative path and a linked worktree as repoRoot", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const relative = await addWorktree(repoRoot, worktreeRoot, "relative");
    await removeLinkedWorktreeCleanly(repoRoot, "../work trees/relative");
    expect(existsSync(relative)).toBe(false);

    const self = await addWorktree(repoRoot, worktreeRoot, "self");
    await removeLinkedWorktreeCleanly(self, self);
    expect(existsSync(self)).toBe(false);
    expect(await registeredPaths(repoRoot)).toEqual([realpathSync(repoRoot)]);
  });

  test("prunes missing registrations, including locked ones reached via a symlink", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const missing = await addWorktree(repoRoot, worktreeRoot, "missing");
    const locked = await addWorktree(repoRoot, worktreeRoot, "locked");
    await git(repoRoot, "worktree", "lock", locked);
    const alias = join(makeTempDir("pato-git-prune-alias-"), "alias");
    symlinkSync(worktreeRoot, alias);
    rmSync(missing, { recursive: true, force: true });
    rmSync(locked, { recursive: true, force: true });

    // `git worktree prune` drops every missing unlocked registration, so the
    // unlocked one goes first; the locked one survives that prune.
    await removeLinkedWorktreeCleanly(repoRoot, join(alias, "missing"));
    expect(await registeredPaths(repoRoot)).toHaveLength(2);
    await removeLinkedWorktreeCleanly(repoRoot, join(alias, "locked"));

    expect(await registeredPaths(repoRoot)).toEqual([realpathSync(repoRoot)]);
    expect(await branchExists(repoRoot, "pato/r1/missing")).toBe(true);
    expect(await branchExists(repoRoot, "pato/r1/locked")).toBe(true);
  });

  test("prunes a stale registration without touching the replacement directory", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();

    for (const locked of [false, true]) {
      const name = locked ? "moved-locked" : "moved";
      const path = await addWorktree(repoRoot, worktreeRoot, name);
      if (locked) {
        await git(repoRoot, "worktree", "lock", path);
      }
      const movedTo = join(worktreeRoot, `${name}-elsewhere`);
      renameSync(path, movedTo);
      mkdirSync(path);
      writeFileSync(join(path, "keep.txt"), "keep\n", "utf-8");

      await removeLinkedWorktreeCleanly(repoRoot, path);

      expect(await registeredPaths(repoRoot)).toEqual([realpathSync(repoRoot)]);
      expect(readdirSync(path)).toEqual(["keep.txt"]);
      expect(existsSync(join(movedTo, "README.md"))).toBe(true);
      expect(await branchExists(repoRoot, `pato/r1/${name}`)).toBe(true);
    }
  });

  test("refuses the primary checkout and unregistered directories", async () => {
    const { repoRoot, worktreeRoot } = await initTempRepo();
    const linked = await addWorktree(repoRoot, worktreeRoot, "linked");
    const stray = join(worktreeRoot, "stray");
    mkdirSync(stray);
    writeFileSync(join(stray, "keep.txt"), "keep\n", "utf-8");

    for (const [root, path] of [
      [repoRoot, repoRoot],
      [linked, repoRoot],
      [repoRoot, "."],
      [repoRoot, stray],
      [repoRoot, join(worktreeRoot, "nope")],
    ] as const) {
      await expect(removeLinkedWorktreeCleanly(root, path)).rejects.toThrow(GitError);
    }

    expect(existsSync(join(repoRoot, "README.md"))).toBe(true);
    expect(existsSync(join(stray, "keep.txt"))).toBe(true);
    expect(existsSync(linked)).toBe(true);
  });
});

describe("listLocalBranchesByPrefix", () => {
  test("returns sorted exact matches without prefix collisions", async () => {
    const { repoRoot } = await initTempRepo();
    for (const branch of ["pato/r1/t2", "pato/r1/t1", "pato/r10/t1", "pato/r1-x"]) {
      await git(repoRoot, "branch", branch);
    }
    // A same-named tag makes the branch's short name ambiguous.
    await git(repoRoot, "tag", "pato/r1/t1");

    const expected = ["pato/r1/t1", "pato/r1/t2"];
    expect(await listLocalBranchesByPrefix(repoRoot, "pato/r1")).toEqual(expected);
    expect(await listLocalBranchesByPrefix(repoRoot, "pato/r1/")).toEqual(expected);
    expect(await listLocalBranchesByPrefix(repoRoot, "pato/r1-x")).toEqual(["pato/r1-x"]);
    expect(await listLocalBranchesByPrefix(repoRoot, "pato/r2")).toEqual([]);
  });
});

describe("isBranchMerged and deleteLocalBranch", () => {
  test("distinguishes merged from unmerged branches", async () => {
    const { repoRoot } = await initTempRepo();
    await git(repoRoot, "branch", "merged");
    await createUnmergedBranch(repoRoot, "unmerged");

    expect(await isBranchMerged(repoRoot, "merged")).toBe(true);
    expect(await isBranchMerged(repoRoot, "unmerged")).toBe(false);
    expect(await isBranchMerged(repoRoot, "main", "unmerged")).toBe(true);
    expect(await isBranchMerged(repoRoot, "absent")).toBe(false);
  });

  test("deletes unmerged branches only with force", async () => {
    const { repoRoot } = await initTempRepo();
    await git(repoRoot, "branch", "merged");
    await createUnmergedBranch(repoRoot, "unmerged");

    await deleteLocalBranch(repoRoot, "merged", { force: false });
    expect(await branchExists(repoRoot, "merged")).toBe(false);

    await expect(deleteLocalBranch(repoRoot, "unmerged", { force: false })).rejects.toThrow(
      GitError,
    );
    expect(await branchExists(repoRoot, "unmerged")).toBe(true);

    await deleteLocalBranch(repoRoot, "unmerged", { force: true });
    expect(await branchExists(repoRoot, "unmerged")).toBe(false);
  });

  test("requires HEAD to contain the branch even when its upstream does", async () => {
    const { repoRoot } = await initTempRepo();
    await createUnmergedBranch(repoRoot, "feature");
    await git(repoRoot, "branch", "upstream", "feature");
    await git(repoRoot, "branch", "--set-upstream-to=upstream", "feature");

    expect(await isBranchMerged(repoRoot, "feature")).toBe(false);
    await expect(deleteLocalBranch(repoRoot, "feature", { force: false })).rejects.toThrow(
      /not merged into HEAD/,
    );
    expect(await branchExists(repoRoot, "feature")).toBe(true);
  });

  test("does not expand previous-checkout shorthand to a protected branch", async () => {
    const { repoRoot } = await initTempRepo();
    // `@{-1}` now refers to `main`.
    await git(repoRoot, "checkout", "-b", "current");

    for (const force of [false, true]) {
      await expect(deleteLocalBranch(repoRoot, "@{-1}", { force })).rejects.toThrow(GitError);
    }
    expect(await branchExists(repoRoot, "main")).toBe(true);
  });

  test("refuses main, master, and the checked-out branch even with force", async () => {
    const { repoRoot } = await initTempRepo();
    await git(repoRoot, "branch", "master");
    await git(repoRoot, "checkout", "-b", "current");

    for (const branch of ["main", "master", "current"]) {
      await expect(deleteLocalBranch(repoRoot, branch, { force: true })).rejects.toThrow(
        /Refusing to delete/,
      );
      expect(await branchExists(repoRoot, branch)).toBe(true);
    }
  });
});

describe("runner refs", () => {
  test("lists and deletes refs under refs/pato/ without following symrefs", async () => {
    const { repoRoot } = await initTempRepo();
    await git(repoRoot, "update-ref", "refs/pato/r1/t1", "HEAD");
    await git(repoRoot, "update-ref", "refs/pato/r10/t1", "HEAD");
    await git(repoRoot, "symbolic-ref", "refs/pato/r1/sym", "refs/heads/main");

    expect(await listRunnerRefsByPrefix(repoRoot, "refs/pato/r1")).toEqual([
      "refs/pato/r1/sym",
      "refs/pato/r1/t1",
    ]);

    await deleteRunnerRef(repoRoot, "refs/pato/r1/sym");
    await deleteRunnerRef(repoRoot, "refs/pato/r1/t1");
    expect(await listRunnerRefsByPrefix(repoRoot, "refs/pato/")).toEqual(["refs/pato/r10/t1"]);
    expect(await branchExists(repoRoot, "main")).toBe(true);
  });

  test("rejects anything outside refs/pato/", async () => {
    const { repoRoot } = await initTempRepo();
    await git(repoRoot, "branch", "victim");

    for (const ref of [
      "refs/heads/victim",
      "refs/pato",
      "refs/patox/r1",
      "refs/pato/../heads/victim",
      "HEAD",
      "",
    ]) {
      await expect(listRunnerRefsByPrefix(repoRoot, ref)).rejects.toThrow(GitError);
      await expect(deleteRunnerRef(repoRoot, ref)).rejects.toThrow(GitError);
    }
    expect(await branchExists(repoRoot, "victim")).toBe(true);
  });
});
