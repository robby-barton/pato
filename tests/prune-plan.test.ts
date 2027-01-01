import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/engine/git.ts";
import {
  buildPrunePlan,
  canonicalizePath,
  classifyRunForPrune,
  makeBranchKey,
  measureDirectoryBytes,
  type PruneOptions,
  type PrunePlan,
  parseDurationMs,
  parseKeepCount,
} from "../src/engine/prune-plan.ts";
import { formatShortIds } from "../src/engine/run-id.ts";
import { type RunStatus, type StateFile, StateFileSchema } from "../src/schemas.ts";

const NOW = new Date("2026-06-30T12:00:00.000Z");
const DAY = 86_400_000;

const tempDirs: string[] = [];
let runsRoot = "";

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  runsRoot = makeTempDir("pato-prune-plan-runs-");
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

async function initRepo(): Promise<{ repo: string; worktrees: string }> {
  const base = makeTempDir("pato-prune-plan-git-");
  const repo = join(base, "repo");
  const worktrees = join(base, "worktrees");
  mkdirSync(repo);
  mkdirSync(worktrees);
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
  writeFileSync(join(repo, "README.md"), "# Test\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-m", "initial");
  return { repo, worktrees };
}

async function addWorktree(repo: string, path: string, branch: string): Promise<string> {
  await git(repo, "worktree", "add", "-b", branch, path);
  return path;
}

/** Creates `branch` with one commit that is not reachable from `main`. */
async function createUnmergedBranch(repo: string, branch: string): Promise<void> {
  await git(repo, "checkout", "-b", branch);
  await git(repo, "commit", "--allow-empty", "-m", `work on ${branch}`);
  await git(repo, "checkout", "main");
}

interface RunSpec {
  status: RunStatus;
  runId?: string;
  /** Age in days of every recorded timestamp. */
  ageDays?: number;
  merged?: boolean;
  /** Explicit timestamps overriding the `ageDays` default. */
  startedAt?: string;
  updatedAt?: string;
  mergedAt?: string;
  pid?: number | null;
  repoRoot?: string;
  repos?: StateFile["repos"];
  /** Recorded task worktrees; use the object form to record the task's repo alias. */
  worktrees?: Record<string, string | null | { path: string; repo: string }>;
  baseBranch?: string;
  featureBranch?: string;
  e2eGates?: StateFile["e2e_gates"];
}

function daysAgo(days: number): string {
  return new Date(NOW.getTime() - days * DAY).toISOString();
}

function writeRun(dirName: string, spec: RunSpec): string {
  const runId = spec.runId ?? dirName;
  const at = daysAgo(spec.ageDays ?? 10);
  const runDir = join(runsRoot, dirName);
  mkdirSync(runDir, { recursive: true });
  const tasks = Object.fromEntries(
    Object.entries(spec.worktrees ?? {}).map(([id, worktree]) => [
      id,
      {
        status: "blocked",
        attempts: 1,
        investigated: false,
        ...(typeof worktree === "object" && worktree !== null
          ? { repo: worktree.repo, worktree: worktree.path }
          : { worktree }),
        commit_sha: null,
        last_error: null,
      },
    ]),
  );
  const state = {
    run_id: runId,
    status: spec.status,
    pid: spec.pid ?? null,
    started_at: spec.startedAt ?? at,
    updated_at: spec.updatedAt ?? at,
    merged_at: spec.mergedAt ?? (spec.merged ? at : null),
    ...(spec.repoRoot !== undefined ? { repo_root: spec.repoRoot } : {}),
    ...(spec.repos !== undefined ? { repos: spec.repos } : {}),
    ...(spec.e2eGates !== undefined ? { e2e_gates: spec.e2eGates } : {}),
    tasks,
  };
  StateFileSchema.parse(state);
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state));
  writeFileSync(
    join(runDir, "tasks.json"),
    JSON.stringify({
      run_id: runId,
      base_branch: spec.baseBranch ?? "main",
      feature_branch: spec.featureBranch ?? `feat/${runId}`,
      tasks: [],
    }),
  );
  return runDir;
}

function plan(overrides: Partial<PruneOptions> = {}): Promise<PrunePlan> {
  return buildPrunePlan({ runsRoot, now: NOW, isPidAlive: () => false, ...overrides });
}

const runIds = (result: PrunePlan) => result.runs.map((run) => run.runId).sort();
const branchNames = (result: PrunePlan) =>
  result.runs.flatMap((run) => run.branches.map((b) => b.branch)).sort();
const worktreePaths = (result: PrunePlan) =>
  result.runs.flatMap((run) => run.worktrees.map((w) => w.path)).sort();

function writeAllStatuses(): void {
  writeRun("merged", { status: "completed", merged: true });
  writeRun("aborted", { status: "aborted" });
  writeRun("planning", { status: "planning" });
  writeRun("approval", { status: "awaiting_approval" });
  writeRun("running", { status: "running" });
  writeRun("unmerged", { status: "completed" });
  writeRun("planfail", { status: "planning_failed" });
  writeRun("partial", { status: "partial_failure" });
  writeRun("live-merged", { status: "completed", merged: true, pid: 111 });
  writeRun("live-aborted", { status: "aborted", pid: 111 });
  writeRun("live-failed", { status: "partial_failure", pid: 111 });
}

describe("parseDurationMs", () => {
  test("parses every unit, case-insensitively", () => {
    expect(parseDurationMs("45s")).toBe(45_000);
    expect(parseDurationMs("30m")).toBe(1_800_000);
    expect(parseDurationMs("24h")).toBe(DAY);
    expect(parseDurationMs("7d")).toBe(7 * DAY);
    expect(parseDurationMs("4W")).toBe(28 * DAY);
  });

  test.each([
    "0d",
    "-1h",
    "1.5d",
    "7",
    "7x",
    "",
    "d",
    "7 d",
    "1h30m",
    "99999999999999999999s",
    "9999999999999w",
  ])("rejects %p", (raw) => {
    expect(() => parseDurationMs(raw)).toThrow(/Invalid duration/);
  });
});

describe("parseKeepCount", () => {
  test("accepts zero and positive integers", () => {
    expect(parseKeepCount("0")).toBe(0);
    expect(parseKeepCount("1")).toBe(1);
    expect(parseKeepCount("25")).toBe(25);
  });

  test.each(["-1", "1.5", "", " ", "abc", "2x", "1e3", "99999999999999999999"])(
    "rejects %p",
    (raw) => {
      expect(() => parseKeepCount(raw)).toThrow(/Invalid keep count/);
    },
  );
});

describe("path and size helpers", () => {
  test("canonicalizePath and makeBranchKey follow symlinks", () => {
    const base = makeTempDir("pato-prune-plan-path-");
    mkdirSync(join(base, "real"));
    symlinkSync(join(base, "real"), join(base, "link"));
    expect(canonicalizePath(join(base, "link"))).toBe(join(base, "real"));
    expect(canonicalizePath(join(base, "missing"))).toBe(join(base, "missing"));
    expect(makeBranchKey(join(base, "link"), "pato/r/t1")).toBe(`${join(base, "real")}\0pato/r/t1`);
  });

  test("measureDirectoryBytes sums recursively without following symlinks", () => {
    const base = makeTempDir("pato-prune-plan-size-");
    const outside = makeTempDir("pato-prune-plan-outside-");
    writeFileSync(join(outside, "big"), "x".repeat(10_000));
    mkdirSync(join(base, "nested"));
    writeFileSync(join(base, "a"), "12345");
    writeFileSync(join(base, "nested", "b"), "1234567");
    symlinkSync(outside, join(base, "link"));
    expect(measureDirectoryBytes(base)).toBe(12 + lstatSync(join(base, "link")).size);
    expect(measureDirectoryBytes(join(base, "nope"))).toBe(0);
  });
});

describe("classifyRunForPrune", () => {
  const state = (status: RunStatus, merged_at: string | null = null) =>
    ({ status, merged_at }) as StateFile;

  test("maps statuses, with a live PID taking precedence", () => {
    for (const status of ["planning", "awaiting_approval", "running"] as const) {
      expect(classifyRunForPrune(state(status), false)).toBe("active");
    }
    expect(classifyRunForPrune(state("completed", NOW.toISOString()), false)).toBe("merged");
    expect(classifyRunForPrune(state("completed"), false)).toBe("awaiting_merge");
    expect(classifyRunForPrune(state("aborted"), false)).toBe("aborted");
    expect(classifyRunForPrune(state("planning_failed"), false)).toBe("failed");
    expect(classifyRunForPrune(state("partial_failure"), false)).toBe("failed");
    expect(classifyRunForPrune(state("aborted"), true)).toBe("live");
  });
});

describe("buildPrunePlan scope", () => {
  test("defaults to merged and aborted runs and warns about live terminal runs", async () => {
    writeAllStatuses();
    const result = await plan({ isPidAlive: (pid) => pid === 111 });

    expect(runIds(result)).toEqual(["aborted", "merged"]);
    expect(result.runs.find((r) => r.runId === "merged")?.status).toBe("merged");
    for (const id of ["live-merged", "live-aborted", "live-failed"]) {
      expect(result.warnings.some((w) => w.includes(id) && w.includes("111"))).toBe(true);
      expect(result.survivingRunIds.has(id)).toBe(true);
    }
    expect(result.warnings).toHaveLength(3);
    expect(result.survivingRunDirNames.has("running")).toBe(true);
    expect([...result.plannedRunDirNames].sort()).toEqual(["aborted", "merged"]);
    expect(result.orphanDirs).toEqual([]);
    expect(result.orphanWorktrees).toEqual([]);
    expect(result.orphanBranches).toEqual([]);
    expect(result.orphanRefs).toEqual([]);
  });

  test.each([{ includeFailed: true }, { includeAll: true }])(
    "%p also targets failed runs only",
    async (flags) => {
      writeAllStatuses();
      const result = await plan({ ...flags, isPidAlive: (pid) => pid === 111 });
      expect(runIds(result)).toEqual(["aborted", "merged", "partial", "planfail"]);
    },
  );

  test("uses a real PID check by default", async () => {
    writeRun("alive", { status: "aborted", pid: process.pid });
    const result = await buildPrunePlan({ runsRoot });
    expect(result.runs).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  test("skips entries without a valid state.json and tolerates a missing runs root", async () => {
    mkdirSync(join(runsRoot, "empty"));
    mkdirSync(join(runsRoot, "corrupt"));
    writeFileSync(join(runsRoot, "corrupt", "state.json"), "{nope");
    writeFileSync(join(runsRoot, "file"), "x");
    const result = await plan();
    expect(result.runs).toEqual([]);
    expect(result.survivingRunDirNames.size).toBe(0);

    const missing = await plan({ runsRoot: join(runsRoot, "absent") });
    expect(missing.runs).toEqual([]);
    expect(missing.estimatedBytes).toBe(0);
  });

  test("assigns short IDs computed across all stored runs", async () => {
    writeRun("one", { status: "aborted" });
    writeRun("two", { status: "running" });
    const result = await plan();
    expect(result.runs[0]?.shortId).toBe(formatShortIds(["one", "two"]).get("one")!);
  });
});

describe("buildPrunePlan --older-than and --keep", () => {
  test("keeps only runs strictly older than the cutoff", async () => {
    writeRun("old", { status: "aborted", ageDays: 8 });
    writeRun("edge", { status: "aborted", ageDays: 7 });
    writeRun("new", { status: "aborted", ageDays: 1 });
    const result = await plan({ olderThanMs: 7 * DAY });
    expect(runIds(result)).toEqual(["old"]);
    expect(result.runs[0]?.referenceTimeMs).toBe(NOW.getTime() - 8 * DAY);
  });

  test("preserves the N newest matching runs after status and age filters", async () => {
    writeRun("fresh", { status: "aborted", ageDays: 1 });
    writeRun("a", { status: "aborted", ageDays: 10 });
    writeRun("b", { status: "completed", merged: true, ageDays: 20 });
    writeRun("c", { status: "aborted", ageDays: 30 });
    writeRun("failed", { status: "partial_failure", ageDays: 8 });

    const result = await plan({ olderThanMs: 7 * DAY, keep: 1 });

    expect(result.runs.map((r) => r.runId)).toEqual(["b", "c"]);
    for (const id of ["fresh", "a", "failed"]) {
      expect(result.survivingRunIds.has(id)).toBe(true);
    }
    expect((await plan({ keep: 0 })).runs).toHaveLength(4);
    expect((await plan({ keep: 10 })).runs).toHaveLength(0);
  });

  test("breaks reference-time ties by run ID descending", async () => {
    writeRun("a", { status: "aborted" });
    writeRun("b", { status: "aborted" });
    expect(runIds(await plan({ keep: 1 }))).toEqual(["a"]);
  });

  test("measures age from merged_at, then updated_at, then started_at", async () => {
    const at = (days: number) => NOW.getTime() - days * DAY;
    // Started long ago but merged recently: not old enough to prune.
    writeRun("just-merged", {
      status: "completed",
      startedAt: daysAgo(30),
      updatedAt: daysAgo(20),
      mergedAt: daysAgo(1),
    });
    writeRun("merged-old", {
      status: "completed",
      startedAt: daysAgo(30),
      updatedAt: daysAgo(1),
      mergedAt: daysAgo(10),
    });
    writeRun("just-updated", { status: "aborted", startedAt: daysAgo(30), updatedAt: daysAgo(1) });
    writeRun("updated-old", { status: "aborted", startedAt: daysAgo(1), updatedAt: daysAgo(12) });
    writeRun("started-old", { status: "aborted", startedAt: daysAgo(14), updatedAt: "unknown" });

    const result = await plan({ olderThanMs: 7 * DAY });

    expect(Object.fromEntries(result.runs.map((run) => [run.runId, run.referenceTimeMs]))).toEqual({
      "merged-old": at(10),
      "updated-old": at(12),
      "started-old": at(14),
    });
  });

  test("falls back to the run directory mtime without a parseable timestamp", async () => {
    const unknown = { status: "aborted", startedAt: "unknown", updatedAt: "unknown" } as const;
    const oldDir = writeRun("mtime-old", unknown);
    const newDir = writeRun("mtime-new", unknown);
    utimesSync(oldDir, new Date(daysAgo(20)), new Date(daysAgo(20)));
    utimesSync(newDir, new Date(daysAgo(1)), new Date(daysAgo(1)));

    const result = await plan({ olderThanMs: 7 * DAY });

    expect(runIds(result)).toEqual(["mtime-old"]);
    expect(result.runs[0]?.referenceTimeMs).toBe(Date.parse(daysAgo(20)));
  });

  test("orders --keep by reference time, then start time", async () => {
    const tied = { status: "aborted", updatedAt: daysAgo(5) } as const;
    // Run IDs sort opposite to start times so the ID tie-breaker cannot pass this.
    writeRun("a-started-later", { ...tied, startedAt: daysAgo(6) });
    writeRun("z-started-earlier", { ...tied, startedAt: daysAgo(9) });
    expect(runIds(await plan({ keep: 1 }))).toEqual(["z-started-earlier"]);

    // A newer reference time outranks a newer start time.
    writeRun("finished-last", { status: "aborted", startedAt: daysAgo(40), updatedAt: daysAgo(2) });
    expect(runIds(await plan({ keep: 1 }))).toEqual(["a-started-later", "z-started-earlier"]);
  });

  test("registers worktrees and branches of kept runs as protected", async () => {
    const { repo, worktrees } = await initRepo();
    const keptPath = await addWorktree(repo, join(worktrees, "kept"), "pato/kept/t1");
    const oldPath = await addWorktree(repo, join(worktrees, "old"), "pato/old/t1");
    writeRun("kept", {
      status: "aborted",
      ageDays: 1,
      repoRoot: repo,
      worktrees: { t1: keptPath },
    });
    writeRun("old", {
      status: "aborted",
      ageDays: 2,
      repoRoot: repo,
      // A stale record must not override a surviving run's ownership.
      worktrees: { t1: oldPath, t2: keptPath },
    });

    const result = await plan({ keep: 1 });

    expect(runIds(result)).toEqual(["old"]);
    expect(worktreePaths(result)).toEqual([oldPath]);
    expect(branchNames(result)).toEqual(["pato/old/t1"]);
    expect(result.protectedWorktreePaths).toEqual(new Set([keptPath]));
    for (const branch of ["pato/kept/t1", "main", "feat/kept"]) {
      expect(result.protectedBranches.has(branch)).toBe(true);
    }
    expect(result.inspectedRepoRoots).toEqual(new Set([repo]));
  });
});

describe("buildPrunePlan git resources", () => {
  test("plans run-owned worktrees, branches, and refs without touching others", async () => {
    const { repo, worktrees } = await initRepo();
    const byBranch = await addWorktree(repo, join(worktrees, "r1-t1"), "pato/r1/t1");
    const byRecord = join(worktrees, "r1-t2");
    await git(repo, "worktree", "add", "--detach", byRecord);
    // Look-alikes that are not owned by r1.
    await addWorktree(repo, join(worktrees, "r10-t1"), "pato/r10/t1");
    await git(repo, "worktree", "add", "--detach", join(worktrees, "r1-e2e"));
    await git(repo, "branch", "pato/r1/spare");
    await git(repo, "update-ref", "refs/pato/r1/t1", "HEAD");
    await git(repo, "update-ref", "refs/pato/r10/t1", "HEAD");
    writeFileSync(join(byBranch, "data"), "x".repeat(1000));
    const runDir = writeRun("r1", {
      status: "completed",
      merged: true,
      repoRoot: repo,
      // The primary checkout must never be removed, even if recorded.
      worktrees: { t2: byRecord, t3: repo },
    });

    const result = await plan();
    const [run] = result.runs;

    expect(worktreePaths(result)).toEqual([byBranch, byRecord]);
    expect(run?.worktrees.find((w) => w.path === byRecord)?.branch).toBeNull();
    expect(run?.worktrees.find((w) => w.path === byBranch)).toMatchObject({
      repoRoot: repo,
      branch: "pato/r1/t1",
      runId: "r1",
      isOrphan: false,
    });
    expect(branchNames(result)).toEqual(["pato/r1/spare", "pato/r1/t1"]);
    expect(run?.branches.every((b) => b.force)).toBe(true);
    expect(run?.refs).toEqual([
      { repoRoot: repo, ref: "refs/pato/r1/t1", runId: "r1", isOrphan: false },
    ]);
    expect(result.plannedWorktreePaths).toEqual(new Set([byBranch, byRecord]));
    expect(result.plannedBranchKeys.has(makeBranchKey(join(repo, ".git"), "pato/r1/t1"))).toBe(
      true,
    );

    expect(run?.bytes).toBe(measureDirectoryBytes(runDir));
    const worktreeBytes = measureDirectoryBytes(byBranch) + measureDirectoryBytes(byRecord);
    expect(measureDirectoryBytes(byBranch)).toBeGreaterThan(1000);
    expect(result.estimatedBytes).toBe(measureDirectoryBytes(runDir) + worktreeBytes);
  });

  test("skips branches that are checked out in retained worktrees or are base branches", async () => {
    const { repo } = await initRepo();
    await git(repo, "checkout", "-b", "pato/r1/current");
    await git(repo, "branch", "pato/r1/base");
    writeRun("r1", {
      status: "aborted",
      repoRoot: repo,
      baseBranch: "pato/r1/base",
    });

    const result = await plan();

    expect(branchNames(result)).toEqual([]);
    expect(result.skippedBranches.map((s) => s.branch).sort()).toEqual([
      "pato/r1/base",
      "pato/r1/current",
    ]);
  });

  test("applies the unmerged-branch policy to failed runs", async () => {
    const { repo, worktrees } = await initRepo();
    await createUnmergedBranch(repo, "pato/bad/unmerged");
    await git(repo, "branch", "pato/bad/merged");
    await createUnmergedBranch(repo, "pato/gone/unmerged");
    const path = await addWorktree(repo, join(worktrees, "bad-t1"), "pato/bad/t1");
    writeRun("bad", { status: "partial_failure", repoRoot: repo, worktrees: { t1: path } });
    writeRun("gone", { status: "aborted", repoRoot: repo });

    const safe = await plan({ includeFailed: true });
    expect(branchNames(safe)).toEqual(["pato/bad/merged", "pato/bad/t1", "pato/gone/unmerged"]);
    expect(safe.runs.find((r) => r.runId === "bad")?.branches.every((b) => !b.force)).toBe(true);
    expect(safe.skippedBranches).toEqual([
      expect.objectContaining({ branch: "pato/bad/unmerged", runId: "bad", repoRoot: repo }),
    ]);

    const forced = await plan({ includeFailed: true, force: true });
    const badBranches = forced.runs.find((r) => r.runId === "bad")!.branches;
    expect(badBranches.map((b) => b.branch)).toContain("pato/bad/unmerged");
    expect(badBranches.every((b) => b.force)).toBe(true);
    expect(forced.skippedBranches).toEqual([]);

    const kept = await plan({ includeFailed: true, force: true, keepBranches: true });
    expect(kept.keepBranches).toBe(true);
    expect(branchNames(kept)).toEqual([]);
    expect(kept.plannedBranchKeys.size).toBe(0);
    expect(worktreePaths(kept)).toEqual([path]);
  });

  test("handles multi-repo runs", async () => {
    const a = await initRepo();
    const b = await initRepo();
    await git(a.repo, "branch", "pato/multi/t1");
    await git(b.repo, "branch", "pato/multi/t2");
    const target = (path: string) => ({ path, base_branch: "main", feature_branch: "feat/multi" });
    writeRun("multi", { status: "aborted", repos: { a: target(a.repo), b: target(b.repo) } });

    const result = await plan();

    expect(branchNames(result)).toEqual(["pato/multi/t1", "pato/multi/t2"]);
    expect(result.inspectedRepoRoots).toEqual(new Set([a.repo, b.repo]));
  });

  test.each(["a surviving run", "an unrecorded checkout"])(
    "keeps a worktree that contains the worktree of %s",
    async (owner) => {
      const { repo, worktrees } = await initRepo();
      const parent = await addWorktree(repo, join(worktrees, "old-t1"), "pato/old/t1");
      const branch = owner === "a surviving run" ? "pato/kept/t1" : "user/work";
      const nested = await addWorktree(repo, join(parent, "deep", "nested"), branch);
      writeRun("old", { status: "aborted", repoRoot: repo, worktrees: { t1: parent } });
      if (owner === "a surviving run") {
        writeRun("kept", { status: "running", repoRoot: repo, worktrees: { t1: nested } });
      }

      const result = await plan();

      expect(runIds(result)).toEqual(["old"]);
      expect(worktreePaths(result)).toEqual([]);
      expect(result.plannedWorktreePaths.size).toBe(0);
      // The retained parent still has its branch checked out.
      expect(branchNames(result)).toEqual([]);
      expect(result.skippedBranches.map((s) => s.branch)).toEqual(["pato/old/t1"]);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain(parent);
      expect(result.warnings[0]).toContain(nested);
    },
  );

  test("keeps a worktree that contains a recorded repository checkout", async () => {
    const { repo, worktrees } = await initRepo();
    const parent = await addWorktree(repo, join(worktrees, "old-t1"), "pato/old/t1");
    const inner = join(parent, "vendor", "inner");
    mkdirSync(inner, { recursive: true });
    await git(inner, "init", "-b", "main");
    writeRun("old", { status: "aborted", repoRoot: repo });
    writeRun("other", { status: "aborted", repoRoot: inner });

    const result = await plan();

    expect(worktreePaths(result)).toEqual([]);
    expect(result.warnings.some((w) => w.includes(parent) && w.includes(inner))).toBe(true);
  });

  test("removes nested worktrees when all of them belong to pruned runs", async () => {
    const { repo, worktrees } = await initRepo();
    const parent = await addWorktree(repo, join(worktrees, "a-t1"), "pato/a/t1");
    const nested = await addWorktree(repo, join(parent, "nested"), "pato/b/t1");
    writeRun("a", { status: "aborted", repoRoot: repo });
    writeRun("b", { status: "aborted", repoRoot: repo });

    const result = await plan();

    expect(worktreePaths(result)).toEqual([parent, nested]);
    expect(branchNames(result)).toEqual(["pato/a/t1", "pato/b/t1"]);
    expect(result.warnings).toEqual([]);
  });

  test("resolves relative worktree records against the task's repo only", async () => {
    const a = await initRepo();
    const b = await initRepo();
    // Both repos use the same relative layout: ../worktrees/t1
    const inA = join(a.worktrees, "t1");
    const inB = join(b.worktrees, "t1");
    await git(a.repo, "worktree", "add", "--detach", inA);
    await git(b.repo, "worktree", "add", "--detach", inB);
    const target = (path: string) => ({ path, base_branch: "main", feature_branch: "feat/multi" });
    const repos = { a: target(a.repo), b: target(b.repo) };
    const record = "../worktrees/t1";

    writeRun("multi", {
      status: "aborted",
      repos,
      worktrees: { t1: { path: record, repo: "a" } },
    });
    expect(worktreePaths(await plan())).toEqual([inA]);

    // Without a resolvable repo alias the record is ambiguous and owns nothing.
    for (const worktree of [record, { path: record, repo: "unknown" }]) {
      writeRun("multi", { status: "aborted", repos, worktrees: { t1: worktree } });
      expect(worktreePaths(await plan())).toEqual([]);
    }

    // An ambiguous record of a surviving run still protects every possible target.
    writeRun("multi", { status: "aborted", repos, worktrees: { t1: inA, t2: inB } });
    writeRun("survivor", { status: "running", repos, worktrees: { t1: record } });
    const result = await plan();
    expect(worktreePaths(result)).toEqual([]);
    expect(result.protectedWorktreePaths).toEqual(new Set([inA, inB]));
  });

  test("reclaims and protects recorded E2E heal worktrees", async () => {
    const { repo, worktrees } = await initRepo();
    const add = async (name: string) => {
      const path = join(worktrees, name);
      await git(repo, "worktree", "add", "--detach", path);
      return path;
    };
    const healing = (path: string) => ({
      status: "running" as const,
      results: [],
      healing: {
        phase: "building" as const,
        attempts: 1,
        investigated: false,
        worktree: { path, branch: "pato/x/e2e-heal" },
      },
    });
    const prunedTop = await add("pruned-top");
    const prunedRepo = await add("pruned-repo");
    const keptTop = await add("kept-top");
    const keptRepo = await add("kept-repo");
    const repos = { api: { path: repo, base_branch: "main", feature_branch: "feat/x" } };
    writeRun("pruned", {
      status: "aborted",
      repos,
      e2eGates: { ...healing(prunedTop), repos: { api: healing(prunedRepo) } },
    });
    writeRun("survivor", {
      status: "running",
      repos,
      e2eGates: { ...healing(keptTop), repos: { api: healing(keptRepo) } },
    });

    const result = await plan();

    expect(worktreePaths(result)).toEqual([prunedRepo, prunedTop]);
    expect(result.protectedWorktreePaths).toEqual(new Set([keptTop, keptRepo]));
  });

  test("leaves git resources alone when a surviving run shares the run ID", async () => {
    const { repo } = await initRepo();
    await git(repo, "branch", "pato/dup/t1");
    writeRun("dup-old", { runId: "dup", status: "aborted", repoRoot: repo });
    writeRun("dup-active", { runId: "dup", status: "running", repoRoot: repo });

    const result = await plan();

    expect([...result.plannedRunDirNames]).toEqual(["dup-old"]);
    expect(branchNames(result)).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  test.each([
    ["EIO", "readdirSync", ""],
    ["ESTALE", "lstatSync", ".git"],
  ] as const)(
    "keeps a worktree that fails with %s, and its ancestors, without aborting the plan",
    async (code, method, suffix) => {
      const { repo, worktrees } = await initRepo();
      const parent = await addWorktree(repo, join(worktrees, "a-t1"), "pato/a/t1");
      const failing = await addWorktree(repo, join(parent, "nested"), "pato/b/t1");
      const other = await addWorktree(repo, join(worktrees, "c-t1"), "pato/c/t1");
      // The ancestor is planned first, so it must be re-checked after the failure.
      for (const [id, ageDays] of [
        ["a", 1],
        ["b", 2],
        ["c", 3],
      ] as const) {
        writeRun(id, { status: "aborted", repoRoot: repo, ageDays });
      }

      // Let the read made while walking `parent` succeed, then fail measuring `failing`.
      const target = join(failing, suffix);
      const originals = { readdirSync: fs.readdirSync, lstatSync: fs.lstatSync };
      const original = originals[method] as (...args: unknown[]) => unknown;
      let reads = 0;
      const spy = spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
        if (args[0] === target && ++reads === 2) {
          throw Object.assign(new Error(`${code}: simulated failure`), { code });
        }
        return original(...args);
      }) as never);
      let result: PrunePlan;
      try {
        result = await plan();
      } finally {
        spy.mockRestore();
      }

      expect(reads).toBeGreaterThanOrEqual(2);
      // Newest first, so `parent` is measured before the failure is discovered.
      expect(result.runs.map((run) => run.runId)).toEqual(["a", "b", "c"]);
      expect(worktreePaths(result)).toEqual([other]);
      expect(result.plannedWorktreePaths).toEqual(new Set([other]));
      expect(result.protectedWorktreePaths).toEqual(new Set([failing]));
      expect(branchNames(result)).toEqual(["pato/c/t1"]);
      expect(result.warnings).toHaveLength(2);
      expect(result.warnings.some((w) => w.includes(failing) && w.includes(code))).toBe(true);
      expect(result.warnings.some((w) => w.includes(`"${parent}" because it contains`))).toBe(true);
    },
  );

  test("warns about missing and non-git repositories and still plans the state dir", async () => {
    const plain = makeTempDir("pato-prune-plan-plain-");
    const missing = join(plain, "moved-away");
    writeRun("missing", { status: "aborted", repoRoot: missing });
    writeRun("nongit", { status: "aborted", repoRoot: plain });

    const result = await plan();

    expect(runIds(result)).toEqual(["missing", "nongit"]);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.some((w) => w.includes(missing) && w.includes("no longer exists"))).toBe(
      true,
    );
    expect(result.warnings.some((w) => w.includes("not a git repository"))).toBe(true);
    expect(result.inspectedRepoRoots.size).toBe(0);
    expect(result.estimatedBytes).toBe(
      measureDirectoryBytes(join(runsRoot, "missing")) +
        measureDirectoryBytes(join(runsRoot, "nongit")),
    );
  });

  test("performs no filesystem or git mutations", async () => {
    const { repo, worktrees } = await initRepo();
    const path = await addWorktree(repo, join(worktrees, "r1-t1"), "pato/r1/t1");
    const stale = await addWorktree(repo, join(worktrees, "r1-t2"), "pato/r1/t2");
    rmSync(stale, { recursive: true, force: true });
    await git(repo, "update-ref", "refs/pato/r1/t1", "HEAD");
    writeRun("r1", { status: "aborted", repoRoot: repo, worktrees: { t1: path } });

    const snapshot = async () => ({
      files: readdirSync(runsRoot, { recursive: true, encoding: "utf-8" }).sort(),
      state: readFileSync(join(runsRoot, "r1", "state.json"), "utf-8"),
      refs: await git(repo, "for-each-ref"),
      worktrees: await git(repo, "worktree", "list", "--porcelain"),
      worktreeExists: existsSync(path),
    });
    const before = await snapshot();

    const result = await plan({ force: true, includeAll: true });

    expect(result.runs[0]?.worktrees).toHaveLength(2);
    expect(result.runs[0]?.worktrees.find((w) => w.path === stale)?.bytes).toBe(0);
    expect(await snapshot()).toEqual(before);
  });
});
