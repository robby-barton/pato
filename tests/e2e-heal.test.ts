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
import { AdapterRegistry, type AgentRunOptions } from "../src/engine/adapters/index.ts";
import { type RunRepoE2eHealOptions, runRepoE2eHeal } from "../src/engine/e2e-heal.ts";
import {
  branchExists,
  createWorktree,
  getE2eHealBranchName,
  getHeadSha,
  listGitWorktrees,
  listLocalBranchesByPrefix,
  listRunnerRefsByPrefix,
  MergeLock,
  runGit,
} from "../src/engine/git.ts";
import { getE2eRepoKey } from "../src/engine/logs-discovery.ts";
import { Semaphore } from "../src/engine/runner.ts";
import type { E2eHealingState, PatoConfig } from "../src/schemas.ts";

const RUN_ID = "20270101-000000-heal";
const REPO_KEY = getE2eRepoKey("default");
const APPROVE = '{"approved": true, "issues": []}';
const reject = (issue: string) => JSON.stringify({ approved: false, issues: [issue] });
const investigation = (action: "steer" | "block") =>
  JSON.stringify({ action, root_cause: "missing-marker", guidance: "create fixed.txt" });

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, cwd);
  if (res.exitCode !== 0) {
    throw new Error(res.stderr);
  }
  return res.stdout.trim();
}

function write(dir: string, file: string, content = `${file}\n`): void {
  writeFileSync(join(dir, file), content, "utf-8");
}

/** A repo checked out on `main`, with `feat` one commit ahead. */
async function initRepo() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pato-e2e-heal-")));
  tempDirs.push(base);
  const repoRoot = join(base, "repo");
  mkdirSync(repoRoot);
  await git(repoRoot, "init", "-b", "main");
  await git(repoRoot, "config", "user.name", "Pato Test");
  await git(repoRoot, "config", "user.email", "pato@example.com");
  write(repoRoot, "README.md");
  await git(repoRoot, "add", "-A");
  await git(repoRoot, "commit", "-m", "initial");
  await git(repoRoot, "checkout", "-b", "feat");
  write(repoRoot, "feature.txt");
  await git(repoRoot, "add", "-A");
  await git(repoRoot, "commit", "-m", "feature");
  const pinned = await getHeadSha(repoRoot);
  await git(repoRoot, "checkout", "main");
  return { base, repoRoot, pinned, runDir: join(base, "run") };
}

type Repo = Awaited<ReturnType<typeof initRepo>>;

type Role = "builder" | "reviewer" | "investigator";
type Script = (call: number, opts: AgentRunOptions) => unknown;

interface Scenario {
  builder?: Script;
  reviewer?: Script;
  investigator?: Script;
  gates?: Record<string, string[]>;
  e2eGates?: string[];
  worktreeSetup?: string[];
  maxRetries?: number;
  maxSteered?: number;
  options?: Partial<RunRepoE2eHealOptions>;
}

const fix: Script = (_call, { cwd }) => write(cwd, "fixed.txt");

function makeConfig(base: string, scenario: Scenario): PatoConfig {
  const role = (model: string) => ({
    harness: "mock",
    model,
    tools: [],
    mcp_tools: [],
    max_turns: 5,
    idle_timeout_sec: 30,
  });
  return {
    engine: {
      max_concurrent_agents: 1,
      max_concurrent_gates: 1,
      worktree_root: join(base, "worktrees"),
      auto_approve: false,
      auto_pr: false,
      e2e_auto_heal: true,
    },
    defaults: { harness: "mock", max_turns: 5, idle_timeout_sec: 30, context_files: [] },
    roles: {
      planner: role("mock/planner"),
      builder: { ...role("mock/builder"), max_retries: scenario.maxRetries ?? 1 },
      investigator: {
        ...role("mock/investigator"),
        max_steered_attempts: scenario.maxSteered ?? 1,
      },
      reviewer: role("mock/reviewer"),
    },
    worktree_setup: scenario.worktreeSetup ?? [],
    gates: scenario.gates ?? {},
    e2e_gates: scenario.e2eGates ?? ["test -f fixed.txt"],
  };
}

async function heal(repo: Repo, scenario: Scenario = {}) {
  const prompts: Record<Role, string[]> = { builder: [], reviewer: [], investigator: [] };
  const scripts: Record<Role, Script> = {
    builder: scenario.builder ?? fix,
    reviewer: scenario.reviewer ?? (() => APPROVE),
    investigator: scenario.investigator ?? (() => investigation("block")),
  };
  const adapters = new AdapterRegistry([
    {
      name: "mock",
      async run(opts) {
        const role = opts.model.replace("mock/", "") as Role;
        // Repair turns are answered by the same script but are not new calls.
        if (!opts.logPath.endsWith(".repair.jsonl")) {
          prompts[role].push(opts.prompt);
        }
        writeFileSync(opts.logPath, "", "utf-8");
        const output = await scripts[role](prompts[role].length, opts);
        return {
          rawOutput: typeof output === "string" ? output : "done",
          exitCode: 0,
          timedOut: false,
        };
      },
    },
  ]);
  const states: E2eHealingState[] = [];
  const result = await runRepoE2eHeal({
    repoRoot: repo.repoRoot,
    runDir: repo.runDir,
    runId: RUN_ID,
    repoAlias: "default",
    featureBranch: "feat",
    pinnedHeadSha: repo.pinned,
    repoConfig: makeConfig(repo.base, scenario),
    plan: {
      spec: "# Spec",
      targetRepoAlias: "default",
      repos: { default: { path: repo.repoRoot, base_branch: "main", feature_branch: "feat" } },
      tasks: [],
      targetRepoDiff: { repoAlias: "default", diff: "" },
    },
    baselineFailure: "baseline-boom",
    adapters,
    agentSem: new Semaphore(1),
    gateSem: new Semaphore(1),
    mergeLock: new MergeLock(),
    onStateChange: ({ healing }) => states.push(healing),
    ...scenario.options,
  });
  return { result, prompts, states };
}

const featureHead = (repo: Repo) => git(repo.repoRoot, "rev-parse", "refs/heads/feat");

const logNames = (repo: Repo) => readdirSync(join(repo.runDir, "logs")).sort();

const readLogs = (repo: Repo, role: string) =>
  logNames(repo)
    .filter((name) => name.includes(`.${role}.`))
    .map((name) => readFileSync(join(repo.runDir, "logs", name), "utf-8"));

async function expectCleanedUp(repo: Repo, healing: E2eHealingState): Promise<void> {
  expect(healing.worktree).toBeUndefined();
  expect(await listGitWorktrees(repo.repoRoot)).toHaveLength(1);
  expect(await listLocalBranchesByPrefix(repo.repoRoot, `pato/${RUN_ID}/`)).toEqual([]);
  expect(await listRunnerRefsByPrefix(repo.repoRoot, `refs/pato/${RUN_ID}/e2e-review-`)).toEqual(
    [],
  );
}

describe("runRepoE2eHeal publication", () => {
  const builders: Array<[string, Script]> = [
    ["untracked", fix],
    [
      "staged",
      async (_call, { cwd }) => {
        write(cwd, "fixed.txt");
        await git(cwd, "add", "fixed.txt");
      },
    ],
    [
      "unstaged",
      (_call, { cwd }) => {
        write(cwd, "feature.txt", "patched\n");
        write(cwd, "fixed.txt");
      },
    ],
    [
      "self-committed",
      async (_call, { cwd }) => {
        write(cwd, "fixed.txt");
        await git(cwd, "add", "-A");
        await git(cwd, "commit", "-m", "builder commit");
      },
    ],
  ];

  test.each(builders)("verifies, reviews, and publishes a %s fix", async (kind, builder) => {
    const repo = await initRepo();
    const { result, prompts, states } = await heal(repo, { builder });

    const head = await featureHead(repo);
    expect(head).not.toBe(repo.pinned);
    expect(result).toMatchObject({ healed: true, published: true, verifiedHead: head });
    expect(result.passingResults?.results.map((r) => r.command)).toEqual(["test -f fixed.txt"]);
    expect(result.healing).toMatchObject({ phase: "healed", fix_commit: head, attempts: 1 });
    expect(await git(repo.repoRoot, "log", "-1", "--format=%s", "feat")).toBe(
      kind === "self-committed" ? "builder commit" : "fix(e2e): heal failing E2E gates in default",
    );
    expect(prompts.builder[0]).toContain("baseline-boom");
    expect(prompts.reviewer).toHaveLength(1);
    expect(states.map((s) => s.phase)).toContain("merging");
    expect(states.some((s) => s.worktree?.branch.startsWith(`pato/${RUN_ID}/e2e-heal-`))).toBe(
      true,
    );
    await expectCleanedUp(repo, result.healing);
  });

  test("fast-forwards a clean primary checkout on the feature branch", async () => {
    const repo = await initRepo();
    await git(repo.repoRoot, "checkout", "feat");
    const { result } = await heal(repo);

    expect(result.published).toBe(true);
    expect(await getHeadSha(repo.repoRoot)).toBe(result.healing.fix_commit!);
    expect(existsSync(join(repo.repoRoot, "fixed.txt"))).toBe(true);
  });

  test("fails publication on a dirty primary checkout", async () => {
    const repo = await initRepo();
    await git(repo.repoRoot, "checkout", "feat");
    write(repo.repoRoot, "wip.txt");
    const { result } = await heal(repo);

    expect(result).toMatchObject({ healed: false, published: false });
    expect(result.healing.phase).toBe("exhausted");
    expect(result.healing.last_error).toContain("uncommitted");
    expect(result.healing.fix_commit).toBeUndefined();
    expect(await featureHead(repo)).toBe(repo.pinned);
    expect(readLogs(repo, "gate").join()).toContain("stage: publication");
    await expectCleanedUp(repo, result.healing);
  });

  test("fails publication when the feature branch tip drifted", async () => {
    const repo = await initRepo();
    let drifted = "";
    const { result, prompts } = await heal(repo, {
      reviewer: async () => {
        drifted = await git(
          repo.repoRoot,
          "commit-tree",
          `${repo.pinned}^{tree}`,
          "-p",
          repo.pinned,
          "-m",
          "drift",
        );
        await git(repo.repoRoot, "update-ref", "refs/heads/feat", drifted);
        return APPROVE;
      },
    });

    expect(result.healed).toBe(false);
    expect(result.healing.last_error).toContain("moved");
    expect(await featureHead(repo)).toBe(drifted);
    expect(prompts.builder).toHaveLength(1);
    await expectCleanedUp(repo, result.healing);
  });
});

describe("runRepoE2eHeal verification and review", () => {
  test("short-circuits E2E gates on a scoped failure and feeds it back", async () => {
    const repo = await initRepo();
    const e2eRuns = join(repo.base, "e2e-runs");
    const { result, prompts } = await heal(repo, {
      gates: { "*.txt": ["test -f scoped.txt || { echo scoped-boom; exit 1; }"] },
      e2eGates: [`echo run >> '${e2eRuns}'`],
      builder: (call, { cwd }) => write(cwd, call === 1 ? "fixed.txt" : "scoped.txt"),
    });

    expect(result.published).toBe(true);
    expect(readFileSync(e2eRuns, "utf-8")).toBe("run\n");
    expect(prompts.builder[1]).toContain("scoped-boom");
    const gateLogs = readLogs(repo, "gate");
    expect(gateLogs.map((log) => log.split("\n")[0])).toEqual([
      "check_type: scoped",
      "check_type: scoped",
      "check_type: e2e",
    ]);
  });

  test("feeds review issues back and re-reviews the delta", async () => {
    const repo = await initRepo();
    const { result, prompts } = await heal(repo, {
      builder: (call, { cwd }) => write(cwd, call === 1 ? "fixed.txt" : "second.txt"),
      reviewer: (call) => (call === 1 ? reject("add-second-file") : APPROVE),
    });

    expect(result.published).toBe(true);
    expect(prompts.builder[1]).toContain("add-second-file");
    const delta = prompts.reviewer[1]!.split("## Incremental Delta Diff")[1]!;
    expect(delta).toContain("second.txt");
    expect(delta.split("## Full Fix Diff Reference")[0]).not.toContain("fixed.txt");
    expect(result.healing.review_history?.map((r) => [r.attempt, r.approved])).toEqual([
      [1, false],
      [2, true],
    ]);
    await expectCleanedUp(repo, result.healing);
  });

  test("falls back to the full diff when the previous snapshot is unavailable", async () => {
    const repo = await initRepo();
    // A directory/file ref conflict makes anchoring the first snapshot fail.
    await git(
      repo.repoRoot,
      "update-ref",
      `refs/pato/${RUN_ID}/e2e-review-${REPO_KEY}-1/block`,
      repo.pinned,
    );
    const { result, prompts } = await heal(repo, {
      reviewer: (call) => (call === 1 ? reject("again") : APPROVE),
    });

    expect(result.published).toBe(true);
    expect(prompts.reviewer[1]).toContain("## Delta Diff Unavailable");
    expect(prompts.reviewer[1]).toContain("fixed.txt");
    expect(result.healing.review_history?.[0]?.snapshot_failed).toBe(true);
  });

  test("skips the reviewer with skipReview", async () => {
    const repo = await initRepo();
    const { result, prompts } = await heal(repo, { options: { skipReview: true } });

    expect(result.published).toBe(true);
    expect(prompts.reviewer).toHaveLength(0);
    expect(result.healing.skip_review).toBe(true);
  });

  test("passes a transient flake without review or publication", async () => {
    const repo = await initRepo();
    const { result, prompts } = await heal(repo, {
      e2eGates: ["true"],
      builder: () => {},
    });

    expect(result).toMatchObject({
      healed: true,
      published: false,
      transientPass: true,
      verifiedHead: repo.pinned,
    });
    expect(result.healing.phase).toBe("healed");
    expect(result.healing.fix_commit).toBeUndefined();
    expect(prompts.reviewer).toHaveLength(0);
    expect(await featureHead(repo)).toBe(repo.pinned);
    await expectCleanedUp(repo, result.healing);
  });

  const mutations: Array<[string, string]> = [
    ["leaves files behind", "echo junk > junk.txt"],
    ["moves HEAD", "git commit --allow-empty -qm sneaky"],
  ];

  test.each(mutations)("rejects verification that %s", async (_name, command) => {
    const repo = await initRepo();
    const once = join(repo.base, "mutated");
    const { result, prompts } = await heal(repo, {
      e2eGates: [`test -f '${once}' || { touch '${once}'; ${command}; }`],
    });

    expect(prompts.builder[1]).toContain("Verification changed the candidate HEAD");
    expect(prompts.reviewer).toHaveLength(1);
    expect(result.published).toBe(true);
    expect(await git(repo.repoRoot, "ls-tree", "--name-only", "feat")).not.toContain("junk.txt");
    expect(await git(repo.repoRoot, "log", "--format=%s", "feat")).not.toContain("sneaky");
  });

  test("rejects a review that mutates the working tree", async () => {
    const repo = await initRepo();
    const { result, prompts } = await heal(repo, {
      reviewer: (call, { cwd }) => {
        if (call === 1) {
          write(cwd, "reviewer-edit.txt");
        }
        return APPROVE;
      },
    });

    expect(prompts.builder[1]).toContain("Review changed the candidate HEAD");
    expect(result.published).toBe(true);
    expect(await git(repo.repoRoot, "ls-tree", "--name-only", "feat")).not.toContain(
      "reviewer-edit.txt",
    );
  });
});

describe("runRepoE2eHeal escalation", () => {
  const idle: Script = () => {};

  test("publishes after the investigator steers", async () => {
    const repo = await initRepo();
    const { result, prompts } = await heal(repo, {
      builder: (call, opts) => (call === 3 ? fix(call, opts) : undefined),
      investigator: () => investigation("steer"),
    });

    expect(result.published).toBe(true);
    expect(result.healing).toMatchObject({ attempts: 3, investigated: true });
    expect(prompts.investigator).toHaveLength(1);
    expect(prompts.builder[2]).toContain("## Investigator Steering Guidance");
    expect(prompts.builder[2]).toContain("create fixed.txt");
  });

  test("exhausts normal plus steered attempts and investigates once", async () => {
    const repo = await initRepo();
    const { result, prompts } = await heal(repo, {
      builder: idle,
      investigator: () => investigation("steer"),
      maxRetries: 2,
      maxSteered: 2,
    });

    expect(result.healed).toBe(false);
    expect(result.healing).toMatchObject({ phase: "exhausted", attempts: 5 });
    expect(result.healing.last_error).toContain("test -f fixed.txt");
    expect(prompts.investigator).toHaveLength(1);
    expect(await featureHead(repo)).toBe(repo.pinned);
    await expectCleanedUp(repo, result.healing);
  });

  const stops: Array<[string, Script, string]> = [
    ["blocks", () => investigation("block"), "missing-marker"],
    ["returns invalid output", () => "not json", "investigator output invalid"],
    [
      "fails",
      () => {
        throw new Error("investigator-crash");
      },
      "investigator-crash",
    ],
  ];

  test.each(stops)("stops when the investigator %s", async (_name, investigator, error) => {
    const repo = await initRepo();
    const { result, prompts } = await heal(repo, { builder: idle, investigator, maxRetries: 0 });

    expect(result.healed).toBe(false);
    expect(result.healing.phase).toBe("exhausted");
    expect(result.healing.last_error).toContain(error);
    expect(prompts.builder).toHaveLength(1);
    await expectCleanedUp(repo, result.healing);
  });

  test("counts agent exit errors against the budget", async () => {
    const repo = await initRepo();
    const adapters = new AdapterRegistry([
      { name: "mock", run: async () => ({ rawOutput: "", exitCode: 7, timedOut: false }) },
    ]);
    const { result } = await heal(repo, { maxRetries: 2, options: { adapters } });

    expect(result.healing).toMatchObject({ phase: "exhausted", attempts: 3, investigated: true });
    expect(result.healing.last_error).toContain("investigator exited with code 7");
  });
});

describe("runRepoE2eHeal worktree lifecycle", () => {
  const setups: Array<[string, string, string]> = [
    ["fails", "echo setup-boom >&2; exit 3", "setup-boom"],
    ["dirties the tree", "echo x > artifact.txt", "left non-ignored"],
  ];

  test.each(setups)("spends no agent calls when setup %s", async (_name, command, error) => {
    const repo = await initRepo();
    const { result, prompts } = await heal(repo, { worktreeSetup: [command] });

    expect(result.healed).toBe(false);
    expect(result.healing).toMatchObject({ phase: "exhausted", attempts: 0 });
    expect(result.healing.last_error).toContain(error);
    expect(Object.values(prompts).flat()).toEqual([]);
    expect(result.lastLog).toBe(`e2e.${REPO_KEY}.gate.a1.log`);
    expect(readLogs(repo, "gate")[0]).toContain("stage: worktree setup");
    expect(await featureHead(repo)).toBe(repo.pinned);
    await expectCleanedUp(repo, result.healing);
  });

  test("reclaims a stale worktree from an interrupted activation", async () => {
    const repo = await initRepo();
    const branch = getE2eHealBranchName(RUN_ID, REPO_KEY, "stale");
    const worktreePath = join(repo.base, "stale");
    await createWorktree({
      repoRoot: repo.repoRoot,
      worktreeRoot: repo.base,
      runId: RUN_ID,
      taskId: "stale",
      featureBranch: "feat",
      branch,
      worktreePath,
      syncRemote: false,
    });
    await heal(repo, { options: { staleWorktree: { path: worktreePath, branch } } });

    expect(existsSync(worktreePath)).toBe(false);
    expect(await branchExists(repo.repoRoot, branch)).toBe(false);
  });
});
