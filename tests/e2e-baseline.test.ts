import { afterEach, describe, expect, test } from "bun:test";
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
import { join } from "node:path";
import {
  collectE2ePlanContext,
  computeE2eGateFingerprint,
  createE2eInfrastructureFailure,
  reclaimStaleE2eWorktree,
  recordE2eGateResults,
  runDetachedE2eBaseline,
  writeE2eGateLog,
} from "../src/engine/e2e-baseline.ts";
import {
  branchExists,
  getCurrentBranch,
  getHeadSha,
  listGitWorktrees,
  runGit,
} from "../src/engine/git.ts";
import { createInitialState } from "../src/engine/runner.ts";
import type { TasksFile } from "../src/schemas.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pato-e2e-baseline-")));
  tempDirs.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr);
  }
}

async function commitFile(repoRoot: string, file: string, content: string): Promise<string> {
  writeFileSync(join(repoRoot, file), content, "utf-8");
  await git(repoRoot, "add", "-A");
  await git(repoRoot, "commit", "-m", `add ${file}`);
  return getHeadSha(repoRoot);
}

/** A repo left checked out on `feat`, one commit ahead of `main`. */
async function initRepo(featureFile = "feature.txt") {
  const base = makeTempDir();
  const repoRoot = join(base, "repo");
  mkdirSync(repoRoot);
  await git(repoRoot, "init", "-b", "main");
  await git(repoRoot, "config", "user.name", "Pato Test");
  await git(repoRoot, "config", "user.email", "pato@example.com");
  await commitFile(repoRoot, "README.md", "# repo\n");
  await git(repoRoot, "checkout", "-b", "feat");
  const featureSha = await commitFile(repoRoot, featureFile, `content of ${featureFile}\n`);
  return { base, repoRoot, featureSha, worktreeRoot: join(base, "worktrees") };
}

describe("computeE2eGateFingerprint", () => {
  test("is deterministic and sensitive to content, order, and which list a command is in", () => {
    const fingerprint = computeE2eGateFingerprint(["a", "b"], ["c", "d"]);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(computeE2eGateFingerprint(["a", "b"], ["c", "d"])).toBe(fingerprint);
    const variants = [
      computeE2eGateFingerprint(["b", "a"], ["c", "d"]),
      computeE2eGateFingerprint(["a", "b"], ["d", "c"]),
      computeE2eGateFingerprint(["a", "x"], ["c", "d"]),
      computeE2eGateFingerprint(["a", "b"], ["c", "x"]),
      computeE2eGateFingerprint(["a"], ["b", "c", "d"]),
    ];
    expect(new Set([fingerprint, ...variants]).size).toBe(variants.length + 1);
  });
});

describe("result formatting", () => {
  test("combines streams, marks timeouts, and truncates long output", () => {
    const base = { passed: false, durationMs: 1, timedOut: false, stderr: "" };
    const recorded = recordE2eGateResults({
      passed: false,
      matchedGroups: [],
      results: [
        { ...base, command: "one", exitCode: 2, stdout: " out \n", stderr: "err\n" },
        { ...base, command: "two", exitCode: 143, stdout: "", timedOut: true },
        { ...base, command: "three", exitCode: 3, stdout: "x".repeat(5_000) },
      ],
    });
    expect(recorded[0]).toEqual({ command: "one", exit_code: 2, output: "out\nerr" });
    expect(recorded[1]).toEqual({ command: "two", exit_code: 143, output: "[timed out]" });
    expect(recorded[2]?.output).toHaveLength(4_000);
    expect(recorded[2]?.output.endsWith("\n...[truncated]")).toBe(true);
  });

  test("represents an infrastructure error as one failed command", () => {
    const result = createE2eInfrastructureFailure("setup repo", new Error("disk gone"));
    expect(result.passed).toBe(false);
    expect(recordE2eGateResults(result)).toEqual([
      { command: "setup repo", exit_code: 1, output: "disk gone" },
    ]);
  });
});

describe("writeE2eGateLog", () => {
  test("numbers logs monotonically per repo and records results and errors", () => {
    const logsDir = join(makeTempDir(), "logs");
    const first = writeE2eGateLog({
      logsDir,
      repoKey: "aaa",
      checkType: "scoped",
      result: {
        passed: false,
        matchedGroups: [],
        results: [
          {
            command: "bun run check",
            exitCode: 7,
            stdout: "the stdout",
            stderr: "the stderr",
            passed: false,
            durationMs: 42,
            timedOut: true,
          },
        ],
      },
    });
    const second = writeE2eGateLog({
      logsDir,
      repoKey: "aaa",
      checkType: "e2e",
      infrastructureError: { stage: "setup", command: "bun install", message: "no network" },
    });
    const other = writeE2eGateLog({ logsDir, repoKey: "bbb", checkType: "baseline" });

    expect(first).toEqual({
      filename: "e2e.aaa.gate.a1.log",
      path: join(logsDir, "e2e.aaa.gate.a1.log"),
    });
    expect(second.filename).toBe("e2e.aaa.gate.a2.log");
    expect(other.filename).toBe("e2e.bbb.gate.a1.log");

    const firstLog = readFileSync(first.path, "utf-8");
    for (const expected of [
      "check_type: scoped",
      "timestamp: ",
      "command: bun run check",
      "exit_code: 7",
      "timed_out: true",
      "duration_ms: 42",
      "the stdout",
      "the stderr",
    ]) {
      expect(firstLog).toContain(expected);
    }
    const secondLog = readFileSync(second.path, "utf-8");
    expect(secondLog).toContain("check_type: e2e");
    expect(secondLog).toContain("stage: setup\ncommand: bun install\nmessage: no network");
  });
});

describe("runDetachedE2eBaseline", () => {
  async function setup() {
    const repo = await initRepo();
    const logsDir = join(repo.base, "logs");
    let permits = 0;
    const run = (overrides: { e2eGates?: string[]; worktreeSetup?: string[]; branch?: string }) =>
      runDetachedE2eBaseline({
        repoRoot: repo.repoRoot,
        worktreeRoot: repo.worktreeRoot,
        runId: "run1",
        repoAlias: "api",
        repoKey: "k1",
        featureBranch: overrides.branch ?? "feat",
        worktreeSetup: overrides.worktreeSetup ?? [],
        e2eGates: overrides.e2eGates ?? ["true"],
        logsDir,
        runWithGatePermit: (fn) => {
          permits += 1;
          return fn();
        },
      });
    const worktreePath = join(repo.worktreeRoot, "run1-e2e-k1");
    return { ...repo, logsDir, run, worktreePath, permits: () => permits };
  }

  test("runs setup and gates in a detached worktree, even with feat checked out", async () => {
    const ctx = await setup();
    // Uncommitted primary content must be invisible to the run.
    writeFileSync(join(ctx.repoRoot, "dirty.txt"), "dirty\n", "utf-8");
    const outcome = await ctx.run({
      worktreeSetup: ["pwd > setup-marker && pwd"],
      e2eGates: [
        "test -f setup-marker && test ! -e dirty.txt && pwd && git rev-parse HEAD && ! git symbolic-ref -q HEAD",
      ],
    });

    expect(outcome.kind).toBe("passed");
    expect(outcome.errorMessage).toBeUndefined();
    expect(outcome.pinnedHeadSha).toBe(ctx.featureSha);
    expect(outcome.recordedResults[0]?.output).toBe(`${ctx.worktreePath}\n${ctx.featureSha}`);
    expect(outcome.gateFingerprint).toBe(
      computeE2eGateFingerprint(
        [outcome.result.results[0]!.command],
        ["pwd > setup-marker && pwd"],
      ),
    );
    expect(ctx.permits()).toBe(1);
    expect(existsSync(join(ctx.repoRoot, "setup-marker"))).toBe(false);
    expect(existsSync(ctx.worktreePath)).toBe(false);
    expect(await listGitWorktrees(ctx.repoRoot)).toHaveLength(1);
    expect(outcome.logFilename).toBe("e2e.k1.gate.a1.log");
    expect(readFileSync(outcome.logPath, "utf-8")).toContain("check_type: baseline");
  });

  test("reports failing gate commands as gate_failed and cleans up", async () => {
    const ctx = await setup();
    const outcome = await ctx.run({ e2eGates: ["echo boom >&2; exit 5", "echo later"] });

    expect(outcome.kind).toBe("gate_failed");
    expect(outcome.recordedResults.map((r) => r.exit_code)).toEqual([5, 0]);
    expect(outcome.errorMessage).toContain("boom");
    expect(existsSync(ctx.worktreePath)).toBe(false);
    const log = readFileSync(outcome.logPath, "utf-8");
    expect(log).toContain("exit_code: 5");
    expect(log).not.toContain("infrastructure_error");
  });

  test("reports setup failure as infra_failed without running gates", async () => {
    const ctx = await setup();
    const marker = join(ctx.base, "gate-ran");
    const outcome = await ctx.run({
      worktreeSetup: ["echo no-deps >&2; exit 9"],
      e2eGates: [`touch ${marker}`],
    });

    expect(outcome.kind).toBe("infra_failed");
    expect(outcome.recordedResults).toEqual([
      { command: "echo no-deps >&2; exit 9", exit_code: 9, output: "no-deps" },
    ]);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(ctx.worktreePath)).toBe(false);
    expect(readFileSync(outcome.logPath, "utf-8")).toContain("stage: setup");
  });

  test("reports a gate that cannot be spawned as infra_failed", async () => {
    const ctx = await setup();
    const outcome = await ctx.run({ e2eGates: ['rm -rf "$PWD"', "true"] });

    expect(outcome.kind).toBe("infra_failed");
    expect(readFileSync(outcome.logPath, "utf-8")).toContain("stage: gates");
    expect(await listGitWorktrees(ctx.repoRoot)).toHaveLength(1);
  });

  test("reports a missing feature branch as infra_failed", async () => {
    const ctx = await setup();
    const outcome = await ctx.run({ branch: "nope" });

    expect(outcome.kind).toBe("infra_failed");
    expect(outcome.pinnedHeadSha).toBeNull();
    expect(outcome.errorMessage).toContain("refs/heads/nope");
    expect(ctx.permits()).toBe(0);
    expect(readFileSync(outcome.logPath, "utf-8")).toContain("stage: git");
  });

  test("refuses to overwrite a foreign path", async () => {
    const ctx = await setup();
    mkdirSync(ctx.worktreePath, { recursive: true });
    writeFileSync(join(ctx.worktreePath, "keep.txt"), "mine\n", "utf-8");
    const outcome = await ctx.run({});

    expect(outcome.kind).toBe("infra_failed");
    expect(outcome.errorMessage).toContain("Refusing to overwrite");
    expect(readFileSync(join(ctx.worktreePath, "keep.txt"), "utf-8")).toBe("mine\n");
  });

  test("recovers a stale registered worktree left at its path", async () => {
    const ctx = await setup();
    await git(ctx.repoRoot, "worktree", "add", "--detach", ctx.worktreePath, "main");
    const outcome = await ctx.run({ e2eGates: ["test -f feature.txt"] });

    expect(outcome.kind).toBe("passed");
    expect(existsSync(ctx.worktreePath)).toBe(false);
  });
});

describe("reclaimStaleE2eWorktree", () => {
  const owned = "pato/run1/e2e-heal-k1-abc";

  async function setup(branch: string) {
    const repo = await initRepo();
    const path = join(repo.worktreeRoot, "heal");
    await git(repo.repoRoot, "worktree", "add", "-b", branch, path, "feat");
    const reclaim = (worktree: { path: string; branch: string }) =>
      reclaimStaleE2eWorktree({ repoRoot: repo.repoRoot, runId: "run1", repoKey: "k1", worktree });
    return { ...repo, path, reclaim };
  }

  test("removes an owned worktree and its branch", async () => {
    const ctx = await setup(owned);
    expect(await ctx.reclaim({ path: ctx.path, branch: owned })).toBe(true);
    expect(existsSync(ctx.path)).toBe(false);
    expect(await branchExists(ctx.repoRoot, owned)).toBe(false);
  });

  test("removes an owned worktree left detached", async () => {
    const ctx = await setup(owned);
    await git(ctx.path, "checkout", "--detach");
    expect(await ctx.reclaim({ path: ctx.path, branch: owned })).toBe(true);
    expect(existsSync(ctx.path)).toBe(false);
    expect(await branchExists(ctx.repoRoot, owned)).toBe(false);
  });

  test.each([
    "pato/run2/e2e-heal-k1-abc",
    "pato/run1/e2e-heal-k2-abc",
    "pato/run1/t1",
    "user/topic",
  ])("refuses branch %s not owned by this run and repo", async (branch) => {
    const ctx = await setup(branch);
    expect(await ctx.reclaim({ path: ctx.path, branch })).toBe(false);
    expect(existsSync(ctx.path)).toBe(true);
    expect(await branchExists(ctx.repoRoot, branch)).toBe(true);
  });

  test("refuses a worktree with a different branch checked out", async () => {
    const ctx = await setup("user/topic");
    await git(ctx.repoRoot, "branch", owned, "feat");
    expect(await ctx.reclaim({ path: ctx.path, branch: owned })).toBe(false);
    expect(existsSync(ctx.path)).toBe(true);
    expect(await branchExists(ctx.repoRoot, owned)).toBe(true);
  });

  test("refuses the primary checkout and unregistered directories", async () => {
    const ctx = await setup("user/topic");
    await git(ctx.repoRoot, "checkout", "-b", owned);
    const foreign = join(ctx.base, "foreign");
    mkdirSync(foreign);

    expect(await ctx.reclaim({ path: ctx.repoRoot, branch: owned })).toBe(false);
    expect(await ctx.reclaim({ path: foreign, branch: owned })).toBe(false);
    expect(existsSync(join(ctx.repoRoot, "feature.txt"))).toBe(true);
    expect(await getCurrentBranch(ctx.repoRoot)).toBe(owned);
    expect(existsSync(foreign)).toBe(true);
  });

  test("does nothing without a recorded worktree", async () => {
    const ctx = await setup(owned);
    expect(
      await reclaimStaleE2eWorktree({ repoRoot: ctx.repoRoot, runId: "run1", repoKey: "k1" }),
    ).toBe(false);
    expect(existsSync(ctx.path)).toBe(true);
  });
});

describe("collectE2ePlanContext", () => {
  async function setup(rawExtras: Record<string, unknown>) {
    const api = await initRepo("api.txt");
    const web = await initRepo("web.txt");
    const runDir = makeTempDir();
    const repos = {
      api: { path: api.repoRoot, base_branch: "main", feature_branch: "feat" },
      web: { path: web.repoRoot, base_branch: "main", feature_branch: "feat" },
      broken: { path: join(runDir, "missing"), base_branch: "main", feature_branch: "feat" },
    };
    const task = (id: string, repo: string) => ({
      id,
      title: `Task ${id}`,
      repo,
      depends_on: [],
      files: [],
      instructions: "do it",
      acceptance_criteria: [`${id} works`],
    });
    const tasksFile: TasksFile = {
      run_id: "run1",
      base_branch: "main",
      feature_branch: "feat",
      repos,
      tasks: [task("t1", "api"), task("t2", "web"), task("t3", "broken")],
    };
    writeFileSync(join(runDir, "tasks.json"), JSON.stringify({ ...tasksFile, ...rawExtras }));
    const state = createInitialState(tasksFile);
    state.tasks.t1!.commit_sha = "sha-api";
    state.tasks.t2!.commit_sha = "sha-web";
    const collect = () =>
      collectE2ePlanContext({
        runDir,
        tasksFile,
        state,
        spec: "the spec",
        targetRepoAlias: "api",
        repos,
        pinnedTargetSha: api.featureSha,
        contextFiles: [{ path: "AGENTS.md", content: "rules" }],
      });
    return { api, web, runDir, collect };
  }

  test("includes every task and writes full diffs, pinning only the target", async () => {
    const ctx = await setup({ goal: "legacy goal", prompt: "legacy prompt" });
    await commitFile(ctx.api.repoRoot, "api-late.txt", "after pin\n");
    await commitFile(ctx.web.repoRoot, "web-late.txt", "current tip\n");
    const context = await ctx.collect();

    expect(context.spec).toBe("the spec");
    expect(context.legacyGoal).toBe("legacy goal");
    expect(context.contextFiles).toEqual([{ path: "AGENTS.md", content: "rules" }]);
    expect(context.tasks.map((t) => [t.task.id, t.commitSha])).toEqual([
      ["t1", "sha-api"],
      ["t2", "sha-web"],
      ["t3", null],
    ]);

    expect(context.targetRepoDiff.diff).toContain("content of api.txt");
    expect(context.targetRepoDiff.diff).not.toContain("after pin");
    const [webDiff, brokenDiff] = context.otherRepoDiffs!;
    expect(webDiff?.diff).toContain("content of web.txt");
    expect(webDiff?.diff).toContain("current tip");
    expect(brokenDiff?.diff).toStartWith("(diff unavailable:");
    expect(brokenDiff?.fullDiffPath).toBeUndefined();

    for (const repoDiff of [context.targetRepoDiff, webDiff!]) {
      expect(repoDiff.fullDiffPath).toStartWith(join(ctx.runDir, "prompts", "e2e."));
      expect(readFileSync(repoDiff.fullDiffPath!, "utf-8")).toBe(repoDiff.diff);
    }
    expect(readdirSync(join(ctx.runDir, "prompts"))).toHaveLength(2);
  });

  test("falls back to a legacy prompt field, else leaves the goal unset", async () => {
    const withPrompt = await setup({ goal: "  ", prompt: "legacy prompt" });
    expect((await withPrompt.collect()).legacyGoal).toBe("legacy prompt");
    const without = await setup({});
    expect((await without.collect()).legacyGoal).toBeUndefined();
  });
});
