import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runCli } from "../src/cli.ts";
import { loadConfig } from "../src/config.ts";
import {
  AdapterRegistry,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
} from "../src/engine/adapters/index.ts";
import { branchExists, getCurrentBranch, getHeadSha, runGit } from "../src/engine/git.ts";
import { defaultPrCommandRunner, type PrCommandRunner } from "../src/engine/pr.ts";
import {
  createInitialTaskState,
  type RunOrchestratorOptions,
  readStateFile,
  runOrchestrator,
  writeStateAtomic,
} from "../src/engine/runner.ts";
import type {
  ReposMap,
  RunStatus,
  StateFileInput,
  Task,
  TaskState,
  TasksFile,
} from "../src/schemas.ts";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const originalPatoRunsDir = process.env.PATO_RUNS_DIR;
const originalPatoGlobalConfig = process.env.PATO_GLOBAL_CONFIG;
const originalPatoGatesConfig = process.env.PATO_GATES_CONFIG;

let runsDir = "";
let configDir = "";
let globalConfigPath = "";
let gatesConfigPath = "";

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

beforeEach(() => {
  runsDir = createTempDir("pato-multi-exec-runs-");
  configDir = createTempDir("pato-multi-exec-config-");
  globalConfigPath = join(configDir, "config.yaml");
  gatesConfigPath = join(configDir, "gates.yaml");
  // An empty gates file keeps plan's primary-repo config resolution isolated from the host.
  writeFileSync(gatesConfigPath, "gates: {}\n", "utf-8");
  process.env.PATO_RUNS_DIR = runsDir;
  process.env.PATO_GLOBAL_CONFIG = globalConfigPath;
  process.env.PATO_GATES_CONFIG = gatesConfigPath;
});

afterEach(() => {
  if (originalPatoRunsDir === undefined) {
    delete process.env.PATO_RUNS_DIR;
  } else {
    process.env.PATO_RUNS_DIR = originalPatoRunsDir;
  }
  if (originalPatoGlobalConfig === undefined) {
    delete process.env.PATO_GLOBAL_CONFIG;
  } else {
    process.env.PATO_GLOBAL_CONFIG = originalPatoGlobalConfig;
  }
  if (originalPatoGatesConfig === undefined) {
    delete process.env.PATO_GATES_CONFIG;
  } else {
    process.env.PATO_GATES_CONFIG = originalPatoGatesConfig;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeGlobalConfig(worktreeRoot: string): void {
  writeFileSync(
    globalConfigPath,
    [
      "engine:",
      `  worktree_root: ${JSON.stringify(worktreeRoot)}`,
      "  max_concurrent_agents: 4",
      "  max_concurrent_gates: 4",
      "defaults:",
      '  harness: "mock"',
      "  context_files: []",
      "roles:",
      "  builder:",
      "    max_retries: 1",
      "  investigator:",
      "    max_steered_attempts: 0",
      "",
    ].join("\n"),
    "utf-8",
  );
}

async function initGitRepoAt(dir: string, branch: string): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const init = await runGit(["init", "-b", branch], dir);
  expect(init.exitCode).toBe(0);
  await runGit(["config", "user.email", "pato-test@example.com"], dir);
  await runGit(["config", "user.name", "Pato Test"], dir);
  writeFileSync(join(dir, "README.md"), `# ${branch} repo\n`, "utf-8");
  // Ignore repo-local config so writing `.pato/gates.yaml` never dirties the tree.
  writeFileSync(join(dir, ".gitignore"), ".pato/\n", "utf-8");
  await runGit(["add", "-A"], dir);
  const commit = await runGit(["commit", "-m", "initial commit"], dir);
  expect(commit.exitCode).toBe(0);
  return realpathSync(dir);
}

async function createRepo(branch: string): Promise<string> {
  return initGitRepoAt(createTempDir("pato-multi-exec-repo-"), branch);
}

function writeRepoGatesFile(
  repoRoot: string,
  config: {
    gates?: Record<string, string[]>;
    e2e_gates?: string[];
    e2e_auto_heal?: boolean;
    auto_pr?: boolean;
  },
): void {
  const lines: string[] = [];
  const gates = config.gates ?? {};
  const gateEntries = Object.entries(gates);
  if (gateEntries.length === 0) {
    lines.push("gates: {}");
  } else {
    lines.push("gates:");
    for (const [pattern, commands] of gateEntries) {
      lines.push(`  ${JSON.stringify(pattern)}:`);
      for (const command of commands) {
        lines.push(`    - ${JSON.stringify(command)}`);
      }
    }
  }
  const e2eGates = config.e2e_gates ?? [];
  if (e2eGates.length === 0) {
    lines.push("e2e_gates: []");
  } else {
    lines.push("e2e_gates:");
    for (const command of e2eGates) {
      lines.push(`  - ${JSON.stringify(command)}`);
    }
  }
  const engine = (["e2e_auto_heal", "auto_pr"] as const).filter((key) => config[key] !== undefined);
  if (engine.length > 0) {
    lines.push("engine:", ...engine.map((key) => `  ${key}: ${config[key]}`));
  }
  mkdirSync(join(repoRoot, ".pato"), { recursive: true });
  writeFileSync(join(repoRoot, ".pato", "gates.yaml"), `${lines.join("\n")}\n`, "utf-8");
}

function createMockAdapter(
  handler: (opts: AgentRunOptions) => AgentRunResult | Promise<AgentRunResult>,
): AdapterRegistry {
  const adapter: AgentAdapter = {
    name: "mock",
    async run(opts) {
      return await handler(opts);
    },
  };
  return new AdapterRegistry([adapter]);
}

function detectRoleFromLogPath(logPath: string): {
  taskId: string;
  role: "builder" | "investigator" | "reviewer";
  attempt: number;
} | null {
  const filename = logPath.split("/").pop() ?? "";
  const match = filename.match(/^(.+)\.(builder|investigator|reviewer)\.(\d+)\.jsonl$/);
  if (!match) {
    return null;
  }
  return {
    taskId: match[1]!,
    role: match[2] as "builder" | "investigator" | "reviewer",
    attempt: Number(match[3]),
  };
}

interface MockTaskSpec {
  id: string;
  title: string;
  repo: string;
  depends_on?: string[];
  files?: string[];
  instructions?: string;
  acceptance_criteria?: string[];
}

function plannerResult(tasks: MockTaskSpec[]): AgentRunResult {
  return {
    rawOutput: JSON.stringify({
      run_id: "planner-ignored",
      base_branch: "main",
      feature_branch: "feat/planner-ignored",
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        repo: task.repo,
        depends_on: task.depends_on ?? [],
        files: task.files ?? [`${task.id}.txt`],
        instructions: task.instructions ?? `Implement ${task.title}`,
        acceptance_criteria: task.acceptance_criteria ?? ["It works"],
      })),
    }),
    exitCode: 0,
    timedOut: false,
  };
}

function extractRunId(output: string): string {
  // Supports both `Run ID: <short-id> (<full-run-id>)` and `Run ID: <full-run-id>`.
  const match = output.match(/Run ID:\s+(?:[0-9a-f]{7,}\s+\((\S+)\)|(\S+))/);
  expect(match).not.toBeNull();
  return (match![1] ?? match![2])!;
}

async function runPlan(
  adapters: AdapterRegistry,
  apiRepo: string,
  webRepo: string,
  cwd: string,
): Promise<string> {
  const io = createIoCapture();
  const code = await runCli(
    [
      "plan",
      "Multi-repo execution plan",
      "--foreground",
      "--repo",
      `api=${apiRepo}`,
      "--repo",
      `web=${webRepo}`,
    ],
    {
      cwd,
      adapters,
      stdout: io.stdout,
      stderr: io.stderr,
    },
  );
  expect(code).toBe(0);
  return extractRunId(io.getOut());
}

async function runApproveForeground(
  runId: string,
  adapters: AdapterRegistry,
  cwd: string,
): Promise<{ io: ReturnType<typeof createIoCapture>; code: number }> {
  const io = createIoCapture();
  const code = await runCli(["approve", runId, "--foreground"], {
    cwd,
    adapters,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  return { io, code };
}

async function commitFeatureChanges(
  repoRoot: string,
  baseBranch: string,
  featureBranch: string,
  commits: Array<{ files: Record<string, string>; message: string }>,
): Promise<void> {
  expect((await runGit(["checkout", baseBranch], repoRoot)).exitCode).toBe(0);
  expect((await runGit(["checkout", "-b", featureBranch], repoRoot)).exitCode).toBe(0);
  for (const commit of commits) {
    for (const [name, content] of Object.entries(commit.files)) {
      const fullPath = join(repoRoot, name);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, content, "utf-8");
    }
    expect((await runGit(["add", "-A"], repoRoot)).exitCode).toBe(0);
    expect((await runGit(["commit", "-m", commit.message], repoRoot)).exitCode).toBe(0);
  }
  expect((await runGit(["checkout", baseBranch], repoRoot)).exitCode).toBe(0);
}

function makeTask(id: string, title: string, repo: string, files: string[] = []): Task {
  return {
    id,
    title,
    repo,
    depends_on: [],
    files,
    instructions: `Implement ${title}`,
    acceptance_criteria: ["It works"],
  };
}

interface MultiRepoFixture {
  statePath: string;
  featureBranch: string;
  repos: ReposMap;
}

function writeMultiRepoRunFixture(options: {
  runId: string;
  apiRepo: string;
  webRepo: string;
  featureBranch?: string;
  status?: RunStatus;
  tasks?: Task[];
}): MultiRepoFixture {
  const featureBranch = options.featureBranch ?? `feat/${options.runId}`;
  const repos: ReposMap = {
    api: {
      path: options.apiRepo,
      base_branch: "main",
      feature_branch: featureBranch,
    },
    web: {
      path: options.webRepo,
      base_branch: "develop",
      feature_branch: featureBranch,
    },
  };
  const runDir = join(runsDir, options.runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(
    join(runDir, "spec.md"),
    "# Multi-repo merge\n\nMerge both repositories.\n",
    "utf-8",
  );
  const tasks: Task[] = options.tasks ?? [
    makeTask("t1", "API work", "api", ["api-feature.txt"]),
    makeTask("t2", "Web work", "web", ["web-feature.txt"]),
  ];
  const tasksFile: TasksFile = {
    run_id: options.runId,
    base_branch: "main",
    feature_branch: featureBranch,
    repos,
    tasks,
  };
  writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");
  const statePath = join(runDir, "state.json");
  const startedAt = "2026-12-28T00:00:00.000Z";
  const state: StateFileInput = {
    run_id: options.runId,
    repos,
    status: options.status ?? "completed",
    stage: "done",
    error: null,
    pid: null,
    started_at: startedAt,
    updated_at: startedAt,
    tasks: {},
  };
  writeStateAtomic(statePath, state);
  return { statePath, featureBranch, repos };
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

async function createTwoRepoFeatureFixture(runId: string): Promise<{
  apiRepo: string;
  webRepo: string;
  featureBranch: string;
  statePath: string;
  apiBaseBefore: string;
  webBaseBefore: string;
}> {
  const apiRepo = await createRepo("main");
  const webRepo = await createRepo("develop");
  const featureBranch = `feat/${runId}`;
  await commitFeatureChanges(apiRepo, "main", featureBranch, [
    {
      files: { "api-feature.txt": `api feature for ${runId}\n` },
      message: "add api feature",
    },
  ]);
  await commitFeatureChanges(webRepo, "develop", featureBranch, [
    {
      files: { "web-feature.txt": `web feature for ${runId}\n` },
      message: "add web feature",
    },
  ]);
  const fixture = writeMultiRepoRunFixture({ runId, apiRepo, webRepo, featureBranch });
  const apiBaseBefore = await getHeadSha(apiRepo);
  const webBaseBefore = await getHeadSha(webRepo);
  return {
    apiRepo,
    webRepo,
    featureBranch,
    statePath: fixture.statePath,
    apiBaseBefore,
    webBaseBefore,
  };
}

async function listFeatureCommitSubjects(
  repoRoot: string,
  baseRef: string,
  featureBranch: string,
): Promise<string[]> {
  const res = await runGit(["log", "--format=%s", `${baseRef}..${featureBranch}`], repoRoot);
  expect(res.exitCode).toBe(0);
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function listTreeFiles(repoRoot: string, ref: string): Promise<string[]> {
  const res = await runGit(["ls-tree", "-r", "--name-only", ref], repoRoot);
  expect(res.exitCode).toBe(0);
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function parseRecordedRefs(filePath: string): Record<string, string> {
  const recorded: Record<string, string> = {};
  for (const line of readFileSync(filePath, "utf-8").trim().split(/\r?\n/)) {
    if (line.length === 0) {
      continue;
    }
    const separatorIndex = line.indexOf("=");
    if (separatorIndex <= 0) {
      continue;
    }
    recorded[line.slice(0, separatorIndex)] = line.slice(separatorIndex + 1);
  }
  return recorded;
}

describe("multi-repo DAG execution and cross-repo diffs", () => {
  test("runs a 2-repo DAG, isolates commits per repo, and passes the upstream api diff to the downstream web builder", async () => {
    const apiRepo = await createRepo("main");
    const webRepo = await createRepo("develop");
    const worktreeRoot = createTempDir("pato-multi-exec-wt-");
    writeGlobalConfig(worktreeRoot);
    const elsewhere = createTempDir("pato-multi-exec-cwd-");

    const apiBaseBefore = await getHeadSha(apiRepo);
    const webBaseBefore = await getHeadSha(webRepo);

    const apiContractSource = [
      "export const API_CONTRACT_VERSION = 2;",
      "export interface ContractShape {",
      "  endpoint: string;",
      "}",
      "",
    ].join("\n");

    const builderPrompts = new Map<string, string[]>();
    let activeBuilders = 0;
    let maxActiveBuilders = 0;
    let resolveT1Started!: () => void;
    let resolveT3Started!: () => void;
    const t1Started = new Promise<void>((resolvePromise) => {
      resolveT1Started = resolvePromise;
    });
    const t3Started = new Promise<void>((resolvePromise) => {
      resolveT3Started = resolvePromise;
    });

    const adapters = createMockAdapter(async (opts) => {
      const role = detectRoleFromLogPath(opts.logPath);
      if (role === null) {
        return plannerResult([
          {
            id: "t1",
            title: "Add API contract",
            repo: "api",
            files: ["api-contract.ts"],
            instructions: "Create api-contract.ts exporting API_CONTRACT_VERSION = 2",
            acceptance_criteria: ["api-contract.ts exports the contract version"],
          },
          {
            id: "t2",
            title: "Consume API in web",
            repo: "web",
            depends_on: ["t1"],
            files: ["web-usage.ts"],
            instructions: "Create web-usage.ts using the upstream api contract",
            acceptance_criteria: ["web-usage.ts uses the upstream contract"],
          },
          {
            id: "t3",
            title: "Add web theme",
            repo: "web",
            files: ["web-theme.css"],
            instructions: "Create web-theme.css for the web app",
            acceptance_criteria: ["web-theme.css exists"],
          },
        ]);
      }

      if (role.role === "builder") {
        const prompts = builderPrompts.get(role.taskId) ?? [];
        prompts.push(opts.prompt);
        builderPrompts.set(role.taskId, prompts);
        activeBuilders++;
        maxActiveBuilders = Math.max(maxActiveBuilders, activeBuilders);
        try {
          if (role.taskId === "t1") {
            writeFileSync(join(opts.cwd, "api-contract.ts"), apiContractSource, "utf-8");
            resolveT1Started();
            await t3Started;
          } else if (role.taskId === "t3") {
            writeFileSync(join(opts.cwd, "web-theme.css"), "body { color: teal; }\n", "utf-8");
            resolveT3Started();
            await t1Started;
          } else if (role.taskId === "t2") {
            writeFileSync(
              join(opts.cwd, "web-usage.ts"),
              'export const usedContract = "API_CONTRACT_VERSION";\n',
              "utf-8",
            );
          } else {
            throw new Error(`Unexpected task ${role.taskId}`);
          }
        } finally {
          activeBuilders--;
        }
        return { rawOutput: "implemented", exitCode: 0, timedOut: false };
      }

      if (role.role === "reviewer") {
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      }

      throw new Error(`Unexpected role ${role.role}`);
    });

    const runId = await runPlan(adapters, apiRepo, webRepo, elsewhere);
    const featureBranch = `feat/${runId}`;

    const { io: approveIo, code: approveCode } = await runApproveForeground(
      runId,
      adapters,
      elsewhere,
    );
    expect(approveCode).toBe(0);
    expect(approveIo.getErr()).not.toContain("failed");
    expect(approveIo.getOut()).toContain("completed");

    const state = readStateFile(join(runsDir, runId, "state.json"));
    expect(state.status).toBe("completed");
    expect(state.stage).toBe("done");
    expect(state.repos).toEqual({
      api: { path: apiRepo, base_branch: "main", feature_branch: featureBranch },
      web: { path: webRepo, base_branch: "develop", feature_branch: featureBranch },
    });
    expect(state.repo_root).toBeUndefined();
    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t2?.status).toBe("merged");
    expect(state.tasks.t3?.status).toBe("merged");
    expect(state.tasks.t1?.worktree).toBeNull();
    expect(state.tasks.t2?.worktree).toBeNull();
    expect(state.tasks.t3?.worktree).toBeNull();

    // Verify the two independent cross-repo builders actually ran concurrently.
    expect(maxActiveBuilders).toBeGreaterThanOrEqual(2);

    // Each repo initialized its own feat/<run-id> from its own base branch.
    expect(await branchExists(apiRepo, featureBranch)).toBe(true);
    expect(await branchExists(webRepo, featureBranch)).toBe(true);
    expect(
      (await runGit(["merge-base", "--is-ancestor", apiBaseBefore, featureBranch], apiRepo))
        .exitCode,
    ).toBe(0);
    expect(
      (await runGit(["merge-base", "--is-ancestor", webBaseBefore, featureBranch], webRepo))
        .exitCode,
    ).toBe(0);

    // Base branches were not modified by runner execution.
    expect(await getHeadSha(apiRepo)).toBe(apiBaseBefore);
    expect(await getHeadSha(webRepo)).toBe(webBaseBefore);
    expect(await getCurrentBranch(apiRepo)).toBe("main");
    expect(await getCurrentBranch(webRepo)).toBe("develop");

    // Each repo receives only its own tasks' commits and files.
    expect(await listFeatureCommitSubjects(apiRepo, apiBaseBefore, featureBranch)).toEqual([
      "feat(t1): Add API contract",
    ]);
    const webSubjects = await listFeatureCommitSubjects(webRepo, webBaseBefore, featureBranch);
    expect(webSubjects.sort()).toEqual(
      ["feat(t2): Consume API in web", "feat(t3): Add web theme"].sort(),
    );

    const apiFiles = await listTreeFiles(apiRepo, featureBranch);
    expect(apiFiles).toContain("api-contract.ts");
    expect(apiFiles).not.toContain("web-usage.ts");
    expect(apiFiles).not.toContain("web-theme.css");

    const webFiles = await listTreeFiles(webRepo, featureBranch);
    expect(webFiles).toContain("web-usage.ts");
    expect(webFiles).toContain("web-theme.css");
    expect(webFiles).not.toContain("api-contract.ts");

    expect((await runGit(["show", `${featureBranch}:api-contract.ts`], apiRepo)).stdout).toBe(
      apiContractSource,
    );
    expect((await runGit(["show", `${featureBranch}:web-usage.ts`], webRepo)).stdout).toContain(
      "API_CONTRACT_VERSION",
    );

    // Downstream t2 prompt includes the exact upstream api commit diff inside the
    // Cross-Repo Upstream Changes section, labeled with the upstream task and repo.
    const t1Sha = state.tasks.t1?.commit_sha;
    expect(t1Sha).toBeTruthy();
    const t1Stat = (
      await runGit(["show", "--stat", "--format=", "--no-color", t1Sha!], apiRepo)
    ).stdout.trimEnd();
    const t1Patch = (
      await runGit(["show", "--patch", "--format=", "--no-color", t1Sha!], apiRepo)
    ).stdout.trimEnd();
    expect(t1Patch).toContain("diff --git a/api-contract.ts b/api-contract.ts");
    expect(t1Patch).toContain("+export const API_CONTRACT_VERSION = 2;");
    const expectedUpstreamDiff = `${t1Stat}\n${t1Patch}`;
    const expectedUpstreamEntry = [
      `### Upstream Task: t1 (repo: \`api\`, commit: \`${t1Sha!.slice(0, 7)}\`) — Add API contract`,
      "",
      "```diff",
      expectedUpstreamDiff,
      "```",
    ].join("\n");

    const t2Prompt = builderPrompts.get("t2")?.[0] ?? "";
    const crossRepoHeading = "## Cross-Repo Upstream Changes";
    const crossRepoStart = t2Prompt.indexOf(crossRepoHeading);
    expect(crossRepoStart).toBeGreaterThanOrEqual(0);
    const nextSectionStart = t2Prompt.indexOf("\n## ", crossRepoStart + crossRepoHeading.length);
    const crossRepoSection =
      nextSectionStart === -1
        ? t2Prompt.slice(crossRepoStart)
        : t2Prompt.slice(crossRepoStart, nextSectionStart);
    expect(crossRepoSection).toContain(expectedUpstreamEntry);
    expect(crossRepoSection).not.toContain("Upstream Task: t3");
    // The labeled t1/api entry and its exact patch appear once, inside the section.
    expect(t2Prompt.split(crossRepoHeading)).toHaveLength(2);
    expect(t2Prompt.split(t1Patch)).toHaveLength(2);
    expect(crossRepoSection.split(expectedUpstreamEntry)).toHaveLength(2);

    const t1Prompt = builderPrompts.get("t1")?.[0] ?? "";
    const t3Prompt = builderPrompts.get("t3")?.[0] ?? "";
    expect(t1Prompt).not.toContain("## Cross-Repo Upstream Changes");
    expect(t3Prompt).not.toContain("## Cross-Repo Upstream Changes");
  });

  test("uses distinct per-repo merge locks for concurrent cross-repo merges while serializing same-repo merges", async () => {
    const apiRepo = await createRepo("main");
    const webRepo = await createRepo("develop");
    const worktreeRoot = createTempDir("pato-multi-exec-lock-wt-");
    writeGlobalConfig(worktreeRoot);
    const config = loadConfig({
      repoRoot: apiRepo,
      globalConfigPath,
      gatesConfigPath,
      warn: () => {},
    });

    const runId = "20261228-124000-multi-lock";
    const featureBranch = `feat/${runId}`;
    expect((await runGit(["branch", featureBranch, "main"], apiRepo)).exitCode).toBe(0);
    expect((await runGit(["branch", featureBranch, "develop"], webRepo)).exitCode).toBe(0);

    const repos: ReposMap = {
      api: { path: apiRepo, base_branch: "main", feature_branch: featureBranch },
      web: { path: webRepo, base_branch: "develop", feature_branch: featureBranch },
    };
    const tasks: Task[] = [
      makeTask("a1", "API task one", "api", ["a1.txt"]),
      makeTask("a2", "API task two", "api", ["a2.txt"]),
      makeTask("w1", "Web task one", "web", ["w1.txt"]),
    ];
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "spec.md"), "# Lock concurrency\n", "utf-8");
    writeFileSync(
      join(runDir, "tasks.json"),
      `${JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: featureBranch,
          repos,
          tasks,
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );

    // Reference-transaction hooks synchronize the first feature-branch update in each
    // repo. With per-repo merge locks both hooks enter concurrently; a single global
    // lock would force the first hook to time out before the other repo could enter.
    const syncDir = createTempDir("pato-multi-exec-lock-sync-");
    const buildHook = (own: "api" | "web", other: "api" | "web"): string => {
      const resultPath = JSON.stringify(join(syncDir, `${own}.result`));
      const ownEntered = JSON.stringify(join(syncDir, `${own}.entered`));
      const otherEntered = JSON.stringify(join(syncDir, `${other}.entered`));
      return `#!/bin/sh
state="$1"
[ "$state" = "prepared" ] || exit 0
while read old new ref; do
  case "$ref" in
    refs/heads/feat/*)
      case "$old" in
        0000000000000000000000000000000000000000) ;;
        *)
          if [ ! -f ${resultPath} ]; then
            : > ${ownEntered}
            i=0
            while [ ! -f ${otherEntered} ] && [ "$i" -lt 200 ]; do
              sleep 0.01
              i=$((i + 1))
            done
            if [ -f ${otherEntered} ]; then
              printf concurrent > ${resultPath}
            else
              printf serial > ${resultPath}
              rm -f ${ownEntered}
            fi
          fi
          ;;
      esac
      ;;
  esac
done
exit 0
`;
    };
    for (const [repo, own, other] of [
      [apiRepo, "api", "web"],
      [webRepo, "web", "api"],
    ] as const) {
      const hooksDir = join(repo, ".git", "hooks");
      const hookPath = join(hooksDir, "reference-transaction");
      mkdirSync(hooksDir, { recursive: true });
      writeFileSync(hookPath, buildHook(own, other), "utf-8");
      chmodSync(hookPath, 0o755);
      // A user-level core.hooksPath would bypass the fixture hook, so pin the
      // repository-local hooks path to this repo's own hooks directory.
      expect((await runGit(["config", "core.hooksPath", hooksDir], repo)).exitCode).toBe(0);
      expect((await runGit(["config", "--get", "core.hooksPath"], repo)).stdout.trim()).toBe(
        hooksDir,
      );
    }

    let startedBuilders = 0;
    let maxConcurrentBuilders = 0;
    let resolveAllStarted!: () => void;
    const allStarted = new Promise<void>((resolvePromise) => {
      resolveAllStarted = resolvePromise;
    });
    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const role = detectRoleFromLogPath(opts.logPath);
        if (role === null) {
          throw new Error(`Unexpected planner call: ${opts.logPath}`);
        }
        if (role.role === "builder") {
          startedBuilders++;
          maxConcurrentBuilders = Math.max(maxConcurrentBuilders, startedBuilders);
          if (startedBuilders === tasks.length) {
            resolveAllStarted();
          }
          await allStarted;
          writeFileSync(join(opts.cwd, `${role.taskId}.txt`), `${role.taskId}\n`, "utf-8");
          startedBuilders--;
          return { rawOutput: "implemented", exitCode: 0, timedOut: false };
        }
        if (role.role === "reviewer") {
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role.role}`);
      },
    };

    const { state } = await runOrchestrator({
      repoRoot: apiRepo,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.status).toBe("completed");
    expect(maxConcurrentBuilders).toBeGreaterThanOrEqual(3);
    expect(state.tasks.a1?.status).toBe("merged");
    expect(state.tasks.a2?.status).toBe("merged");
    expect(state.tasks.w1?.status).toBe("merged");

    expect(readFileSync(join(syncDir, "api.result"), "utf-8").trim()).toBe("concurrent");
    expect(readFileSync(join(syncDir, "web.result"), "utf-8").trim()).toBe("concurrent");

    // Same-repo tasks serialize their merges into a linear feature branch without losing commits.
    const apiFiles = await listTreeFiles(apiRepo, featureBranch);
    expect(apiFiles).toContain("a1.txt");
    expect(apiFiles).toContain("a2.txt");
    expect(apiFiles).not.toContain("w1.txt");
    const apiLog = await listFeatureCommitSubjects(apiRepo, "main", featureBranch);
    expect(apiLog.sort()).toEqual(["feat(a1): API task one", "feat(a2): API task two"].sort());
    expect(
      (await runGit(["rev-list", "--merges", `main..${featureBranch}`], apiRepo)).stdout.trim(),
    ).toBe("");

    const webFiles = await listTreeFiles(webRepo, featureBranch);
    expect(webFiles).toContain("w1.txt");
    expect(webFiles).not.toContain("a1.txt");
    expect(webFiles).not.toContain("a2.txt");
  });
});

describe("per-repo gates and E2E gates", () => {
  test("runs each repo's own .pato/gates.yaml task gates (with retry) and per-repo E2E gates", async () => {
    const apiRepo = await createRepo("main");
    const webRepo = await createRepo("develop");
    const worktreeRoot = createTempDir("pato-multi-exec-gates-wt-");
    const markerDir = createTempDir("pato-multi-exec-gates-markers-");
    writeGlobalConfig(worktreeRoot);
    const elsewhere = createTempDir("pato-multi-exec-gates-cwd-");

    const apiTaskMarker = join(markerDir, "api-task.marker");
    const webTaskMarker = join(markerDir, "web-task.marker");
    const apiE2eMarker = join(markerDir, "api-e2e.marker");
    const webE2eMarker = join(markerDir, "web-e2e.marker");
    const apiE2eRefsRecord = join(markerDir, "api-e2e.refs");
    const webE2eRefsRecord = join(markerDir, "web-e2e.refs");

    const apiGateCommand = `test "$(cat api-contract.ts)" = "v2" && printf api >> ${JSON.stringify(apiTaskMarker)}`;
    const webGateCommand = `test -f web-usage.ts && grep -q "API_CONTRACT_VERSION" web-usage.ts && test ! -f api-contract.ts && printf web >> ${JSON.stringify(webTaskMarker)}`;

    const builderPrompts = new Map<string, string[]>();
    const adapters = createMockAdapter((opts) => {
      const role = detectRoleFromLogPath(opts.logPath);
      if (role === null) {
        return plannerResult([
          {
            id: "t1",
            title: "Write API contract",
            repo: "api",
            files: ["api-contract.ts"],
            instructions: "Write api-contract.ts; first attempt v1, then v2",
            acceptance_criteria: ["api-contract.ts contains v2"],
          },
          {
            id: "t2",
            title: "Write web usage",
            repo: "web",
            files: ["web-usage.ts"],
            instructions: "Write web-usage.ts referencing API_CONTRACT_VERSION",
            acceptance_criteria: ["web-usage.ts references API_CONTRACT_VERSION"],
          },
        ]);
      }
      if (role.role === "builder") {
        const prompts = builderPrompts.get(role.taskId) ?? [];
        prompts.push(opts.prompt);
        builderPrompts.set(role.taskId, prompts);
        if (role.taskId === "t1") {
          writeFileSync(
            join(opts.cwd, "api-contract.ts"),
            role.attempt === 1 ? "v1\n" : "v2\n",
            "utf-8",
          );
        } else if (role.taskId === "t2") {
          writeFileSync(
            join(opts.cwd, "web-usage.ts"),
            'export const usedContract = "API_CONTRACT_VERSION";\n',
            "utf-8",
          );
        } else {
          throw new Error(`Unexpected task ${role.taskId}`);
        }
        return { rawOutput: "implemented", exitCode: 0, timedOut: false };
      }
      if (role.role === "reviewer") {
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      }
      throw new Error(`Unexpected role ${role.role}`);
    });

    const runId = await runPlan(adapters, apiRepo, webRepo, elsewhere);
    const featureBranch = `feat/${runId}`;

    const quotedApiRepo = JSON.stringify(apiRepo);
    const quotedWebRepo = JSON.stringify(webRepo);
    const quotedFeatureRef = JSON.stringify(`refs/heads/${featureBranch}`);
    const recordRefs = (recordPath: string): string =>
      `printf 'HEAD=%s\\nAPI=%s\\nWEB=%s\\n' "$(git rev-parse HEAD)" "$(git -C ${quotedApiRepo} rev-parse ${quotedFeatureRef})" "$(git -C ${quotedWebRepo} rev-parse ${quotedFeatureRef})" > ${JSON.stringify(recordPath)}`;
    const apiE2eCommand = `test "$(cat api-contract.ts)" = "v2" && test ! -f web-usage.ts && ${recordRefs(apiE2eRefsRecord)} && printf api-e2e >> ${JSON.stringify(apiE2eMarker)}`;
    const webE2eCommand = `test -f web-usage.ts && grep -q "API_CONTRACT_VERSION" web-usage.ts && test ! -f api-contract.ts && ${recordRefs(webE2eRefsRecord)} && printf web-e2e >> ${JSON.stringify(webE2eMarker)}`;

    writeRepoGatesFile(apiRepo, {
      gates: { "*.ts": [apiGateCommand] },
      e2e_gates: [apiE2eCommand],
    });
    writeRepoGatesFile(webRepo, {
      gates: { "*.ts": [webGateCommand] },
      e2e_gates: [webE2eCommand],
    });

    const { io, code } = await runApproveForeground(runId, adapters, elsewhere);
    expect(code).toBe(0);
    expect(io.getOut()).toContain("completed");

    const state = readStateFile(join(runsDir, runId, "state.json"));
    expect(state.status).toBe("completed");
    expect(state.tasks.t1?.status).toBe("merged");
    // The failing api task gate forced one retry, then succeeded on attempt 2.
    expect(state.tasks.t1?.attempts).toBe(2);
    expect(state.tasks.t2?.status).toBe("merged");
    expect(state.tasks.t2?.attempts).toBe(1);

    const t1Prompts = builderPrompts.get("t1") ?? [];
    expect(t1Prompts).toHaveLength(2);
    expect(t1Prompts[1]).toContain("## Previous Attempt Failure Output");
    expect(t1Prompts[1]).toContain(apiGateCommand);

    expect((await runGit(["show", `${featureBranch}:api-contract.ts`], apiRepo)).stdout).toBe(
      "v2\n",
    );
    expect((await runGit(["show", `${featureBranch}:web-usage.ts`], webRepo)).stdout).toContain(
      "API_CONTRACT_VERSION",
    );

    const t1ShaValue = state.tasks.t1?.commit_sha;
    const t2ShaValue = state.tasks.t2?.commit_sha;
    expect(t1ShaValue).toBeTruthy();
    expect(t2ShaValue).toBeTruthy();
    const t1Sha = t1ShaValue!;
    const t2Sha = t2ShaValue!;

    // Each repo's feature branch tip is the final merged task commit for that repo.
    const apiFeatureTip = (
      await runGit(["rev-parse", `refs/heads/${featureBranch}`], apiRepo)
    ).stdout.trim();
    const webFeatureTip = (
      await runGit(["rev-parse", `refs/heads/${featureBranch}`], webRepo)
    ).stdout.trim();
    expect(apiFeatureTip).toBe(t1Sha);
    expect(webFeatureTip).toBe(t2Sha);

    // Each E2E gate recorded its checkout HEAD and both repos' feature refs at
    // execution time. Both repos had merged their task commits before either gate
    // started, and each checkout sat at its own repo's feature tip.
    const apiE2eRefs = parseRecordedRefs(apiE2eRefsRecord);
    const webE2eRefs = parseRecordedRefs(webE2eRefsRecord);
    expect(apiE2eRefs).toEqual({ HEAD: t1Sha, API: t1Sha, WEB: t2Sha });
    expect(webE2eRefs).toEqual({ HEAD: t2Sha, API: t1Sha, WEB: t2Sha });

    // Each repo executed only its own task gates.
    expect(readFileSync(apiTaskMarker, "utf-8")).toBe("api");
    expect(readFileSync(webTaskMarker, "utf-8")).toBe("web");

    // Each repo executed its own E2E gates against its own feature branch.
    expect(state.e2e_gates.status).toBe("passed");
    expect(state.e2e_gates.repos).toBeDefined();
    expect(state.e2e_gates.repos?.api?.status).toBe("passed");
    expect(state.e2e_gates.repos?.web?.status).toBe("passed");
    expect(state.e2e_gates.repos?.api?.results).toEqual([
      {
        command: apiE2eCommand,
        exit_code: 0,
        output: "",
      },
    ]);
    expect(state.e2e_gates.repos?.web?.results).toEqual([
      {
        command: webE2eCommand,
        exit_code: 0,
        output: "",
      },
    ]);
    expect(state.e2e_gates.results.map((result) => result.repo).sort()).toEqual(["api", "web"]);
    expect(readFileSync(apiE2eMarker, "utf-8")).toBe("api-e2e");
    expect(readFileSync(webE2eMarker, "utf-8")).toBe("web-e2e");

    // E2E worktrees are cleaned up in both repos.
    for (const repo of [apiRepo, webRepo]) {
      const worktreeList = (await runGit(["worktree", "list", "--porcelain"], repo)).stdout;
      expect(worktreeList).not.toContain(`${runId}-e2e`);
    }
  });

  test("records per-repo E2E results and partial_failure when web E2E fails while api passes", async () => {
    const apiRepo = await createRepo("main");
    const webRepo = await createRepo("develop");
    const worktreeRoot = createTempDir("pato-multi-exec-e2e-wt-");
    const markerDir = createTempDir("pato-multi-exec-e2e-markers-");
    writeGlobalConfig(worktreeRoot);
    const elsewhere = createTempDir("pato-multi-exec-e2e-cwd-");

    const apiTaskMarker = join(markerDir, "api-task.marker");
    const webTaskMarker = join(markerDir, "web-task.marker");
    const apiE2eMarker = join(markerDir, "api-e2e.marker");
    const webE2eMarker = join(markerDir, "web-e2e-attempt.marker");

    const apiGateCommand = `test -f api-contract.txt && printf api >> ${JSON.stringify(apiTaskMarker)}`;
    const webGateCommand = `test -f web-usage.txt && printf web >> ${JSON.stringify(webTaskMarker)}`;
    const apiE2eCommand = `test -f api-contract.txt && printf api-e2e >> ${JSON.stringify(apiE2eMarker)}`;
    const webE2eCommand = `test -f web-usage.txt && printf web-e2e-attempt >> ${JSON.stringify(webE2eMarker)} && test -f e2e-expected.txt`;

    writeRepoGatesFile(apiRepo, {
      gates: { "*.txt": [apiGateCommand] },
      e2e_gates: [apiE2eCommand],
    });
    writeRepoGatesFile(webRepo, {
      gates: { "*.txt": [webGateCommand] },
      e2e_gates: [webE2eCommand],
      e2e_auto_heal: false,
    });

    const adapters = createMockAdapter((opts) => {
      const role = detectRoleFromLogPath(opts.logPath);
      if (role === null) {
        return plannerResult([
          {
            id: "t1",
            title: "Write API contract",
            repo: "api",
            files: ["api-contract.txt"],
            instructions: "Write api-contract.txt",
            acceptance_criteria: ["api-contract.txt exists"],
          },
          {
            id: "t2",
            title: "Write web usage",
            repo: "web",
            files: ["web-usage.txt"],
            instructions: "Write web-usage.txt",
            acceptance_criteria: ["web-usage.txt exists"],
          },
        ]);
      }
      if (role.role === "builder") {
        if (role.taskId === "t1") {
          writeFileSync(join(opts.cwd, "api-contract.txt"), "api contract\n", "utf-8");
        } else if (role.taskId === "t2") {
          writeFileSync(join(opts.cwd, "web-usage.txt"), "web usage\n", "utf-8");
        } else {
          throw new Error(`Unexpected task ${role.taskId}`);
        }
        return { rawOutput: "implemented", exitCode: 0, timedOut: false };
      }
      if (role.role === "reviewer") {
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      }
      throw new Error(`Unexpected role ${role.role}`);
    });

    const runId = await runPlan(adapters, apiRepo, webRepo, elsewhere);
    const { io, code } = await runApproveForeground(runId, adapters, elsewhere);
    expect(code).toBe(0);
    expect(io.getOut()).toContain("partial_failure");

    const state = readStateFile(join(runsDir, runId, "state.json"));
    expect(state.status).toBe("partial_failure");
    expect(state.stage).toBe("done");
    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t2?.status).toBe("merged");
    expect(state.e2e_gates.status).toBe("failed");
    expect(state.e2e_gates.repos?.api?.status).toBe("passed");
    expect(state.e2e_gates.repos?.web?.status).toBe("failed");
    expect(state.e2e_gates.repos?.api?.results[0]?.exit_code).toBe(0);
    expect(state.e2e_gates.repos?.api?.results[0]?.command).toBe(apiE2eCommand);
    expect(state.e2e_gates.repos?.web?.results[0]?.exit_code).not.toBe(0);
    expect(state.e2e_gates.repos?.web?.results[0]?.command).toBe(webE2eCommand);
    expect(state.error).toContain('Repo "web" E2E gates failed');

    const apiAggregate = state.e2e_gates.results.find((result) => result.repo === "api");
    const webAggregate = state.e2e_gates.results.find((result) => result.repo === "web");
    expect(apiAggregate?.exit_code).toBe(0);
    expect(webAggregate?.exit_code).not.toBe(0);

    expect(readFileSync(apiTaskMarker, "utf-8")).toBe("api");
    expect(readFileSync(webTaskMarker, "utf-8")).toBe("web");
    expect(readFileSync(apiE2eMarker, "utf-8")).toBe("api-e2e");
    expect(readFileSync(webE2eMarker, "utf-8")).toBe("web-e2e-attempt");
  });
});

describe("multi-repo final E2E auto-heal and retry", () => {
  /** Two repos with merged tasks, and an orchestrator run whose builder writes `fixed.txt`. */
  async function createMergedFixture(runId: string) {
    const fixture = await createTwoRepoFeatureFixture(runId);
    writeGlobalConfig(createTempDir("pato-multi-exec-heal-wt-"));
    const state = readStateFile(fixture.statePath);
    state.tasks = {
      t1: { ...createInitialTaskState("api"), status: "merged" },
      t2: { ...createInitialTaskState("web"), status: "merged" },
    };
    writeStateAtomic(fixture.statePath, state);
    const markerDir = createTempDir("pato-multi-exec-heal-markers-");
    const apiMarker = join(markerDir, "api.marker");
    const base = loadConfig({ repoRoot: fixture.apiRepo, globalConfigPath });

    const run = async (
      gates: { api: string[]; web: string[] },
      options: Partial<RunOrchestratorOptions> = {},
    ) => {
      const calls: string[] = [];
      const adapters = createMockAdapter((opts) => {
        const role = /\.(builder|reviewer|investigator)\.a\d+\.jsonl$/.exec(opts.logPath)![1]!;
        calls.push(role);
        if (role === "builder") {
          writeFileSync(join(opts.cwd, "fixed.txt"), "fixed\n", "utf-8");
        }
        const rawOutput =
          role === "investigator"
            ? JSON.stringify({ action: "block", root_cause: "unfixable-api", guidance: "none" })
            : JSON.stringify({ approved: true, issues: [] });
        return { rawOutput, exitCode: 0, timedOut: false };
      });
      const result = await runOrchestrator({
        runDir: dirname(fixture.statePath),
        config: base,
        repoConfigs: {
          api: { ...base, e2e_gates: gates.api },
          web: { ...base, e2e_gates: gates.web },
        },
        adapters,
        ...options,
      });
      return { ...result, calls };
    };
    const apiPassing = `test -f api-feature.txt && printf x >> ${JSON.stringify(apiMarker)}`;
    const apiRuns = () => readFileSync(apiMarker, "utf-8").length;
    return { ...fixture, run, apiPassing, apiRuns };
  }

  const webGate = "test -f web-feature.txt && test -f fixed.txt";

  test("continues past an unhealable repo and heals the next one", async () => {
    const fixture = await createMergedFixture("20261228-090000-heal");
    const apiFailing = "test -f never.txt";

    const { state, e2eResultsByRepo, calls } = await fixture.run({
      api: [apiFailing],
      web: [webGate],
    });

    // api: two builder attempts, then the investigator blocks. web: one fix and review.
    expect(calls).toEqual(["builder", "builder", "investigator", "builder", "reviewer"]);
    expect(state.status).toBe("partial_failure");
    expect(state.stage).toBe("done");
    expect(state.e2e_gates.status).toBe("failed");
    expect(state.e2e_gates.repos?.api?.status).toBe("failed");
    expect(state.e2e_gates.repos?.api?.healing?.phase).toBe("exhausted");
    expect(state.e2e_gates.repos?.web?.status).toBe("passed");
    expect(state.e2e_gates.repos?.web?.healing?.fix_commit).toBe(
      (await runGit(["rev-parse", fixture.featureBranch], fixture.webRepo)).stdout.trim(),
    );
    expect(state.e2e_gates.results.map((r) => [r.repo, r.command, r.exit_code === 0])).toEqual([
      ["api", apiFailing, false],
      ["web", webGate, true],
    ]);
    expect(state.error).toContain('Repo "api" E2E gates failed');
    expect(state.error).toContain("unfixable-api");
    expect(state.error).not.toContain('Repo "web"');
    expect(e2eResultsByRepo?.api?.passed).toBe(false);
    expect(e2eResultsByRepo?.web?.passed).toBe(true);
  });

  test("retry keeps unchanged verified passes and rechecks legacy or failed repos", async () => {
    const fixture = await createMergedFixture("20261228-091000-retry");
    const gates = { api: [fixture.apiPassing], web: [webGate] };
    const retry = { e2eRetry: { skipReview: false } };
    const first = await fixture.run(gates, { cliOverrides: { e2eAutoHeal: false } });
    expect(first.calls).toEqual([]);
    expect(first.state.e2e_gates.repos?.web?.status).toBe("failed");
    expect(fixture.apiRuns()).toBe(1);

    const removed = await fixture.run({ api: gates.api, web: [] }, retry);
    expect(removed.state.status).toBe("partial_failure");
    expect(removed.state.e2e_gates.repos?.web).toEqual(first.state.e2e_gates.repos!.web!);
    expect(removed.state.error).toContain('Repo "web" E2E gates failed');
    expect(removed.state.error).toContain("no longer configured");

    const healed = await fixture.run(gates, retry);
    expect(healed.calls).toEqual(["builder", "reviewer"]);
    expect(healed.state.status).toBe("completed");
    expect(healed.state.e2e_gates.repos?.api).toEqual(first.state.e2e_gates.repos!.api!);
    expect(healed.state.e2e_gates.results.map((r) => r.repo)).toEqual(["api", "web"]);
    expect(healed.state.tasks).toEqual(first.state.tasks);
    expect(fixture.apiRuns()).toBe(1);

    const legacy = readStateFile(fixture.statePath);
    delete legacy.e2e_gates.repos!.api!.verified_head;
    writeStateAtomic(fixture.statePath, legacy);
    const rechecked = await fixture.run(gates, retry);
    expect(rechecked.state.e2e_gates.repos?.api?.verified_head).toBeDefined();
    expect(fixture.apiRuns()).toBe(2);

    // A changed gate configuration invalidates the recorded pass.
    await fixture.run({ api: [fixture.apiPassing, "true"], web: gates.web }, retry);
    expect(fixture.apiRuns()).toBe(3);
  });
});

describe("multi-repo auto-PR", () => {
  const urls = {
    api: "https://github.com/acme/api/pull/11",
    web: "https://github.com/acme/web/pull/22",
  };

  /**
   * Two repos with merged tasks and a bare `origin` each. Real git runs (including pushes), `gh`
   * is faked, and only the `github` aliases report a GitHub push URL.
   */
  async function createPrFixture(
    runId: string,
    options: { github: Array<"api" | "web">; autoPr: { api: boolean; web: boolean } },
  ) {
    const fixture = await createTwoRepoFeatureFixture(runId);
    writeGlobalConfig(createTempDir("pato-multi-exec-pr-wt-"));
    const state = readStateFile(fixture.statePath);
    state.tasks = {
      t1: { ...createInitialTaskState("api"), status: "merged" },
      t2: { ...createInitialTaskState("web"), status: "merged" },
    };
    writeStateAtomic(fixture.statePath, state);

    const paths = { api: fixture.apiRepo, web: fixture.webRepo };
    for (const alias of ["api", "web"] as const) {
      const bare = join(createTempDir("pato-multi-exec-pr-origin-"), `${alias}.git`);
      expect((await runGit(["init", "--bare", bare], dirname(bare))).exitCode).toBe(0);
      await runGit(["remote", "add", "origin", bare], paths[alias]);
      writeRepoGatesFile(paths[alias], { auto_pr: options.autoPr[alias] });
    }

    const created: string[] = [];
    let failCreateFor: string | null = null;
    const aliasOf = (cwd: string) => (cwd === fixture.apiRepo ? "api" : "web");
    const prRunner: PrCommandRunner = {
      async runGit(args, cwd) {
        const res = await defaultPrCommandRunner.runGit(args, cwd);
        const isPushUrl = args.join(" ") === "remote get-url --push origin";
        if (isPushUrl && options.github.includes(aliasOf(cwd))) {
          return { ...res, stdout: `https://github.com/acme/${aliasOf(cwd)}.git\n` };
        }
        return res;
      },
      async runGh(args, cwd) {
        const command = args.slice(0, 2).join(" ");
        const alias = aliasOf(cwd);
        if (command === "pr create") {
          if (alias === failCreateFor) {
            return { exitCode: 1, stdout: "", stderr: "GraphQL: rate limited" };
          }
          created.push(alias);
          return { exitCode: 0, stdout: `${urls[alias]}\n`, stderr: "" };
        }
        if (command === "pr view") {
          return { exitCode: 1, stdout: "", stderr: "no pull requests found" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const logs: string[] = [];
    const run = (overrides: Partial<RunOrchestratorOptions> = {}) =>
      runOrchestrator({
        runDir: dirname(fixture.statePath),
        config: loadConfig({ repoRoot: fixture.apiRepo, globalConfigPath }),
        prRunner,
        log: (message) => logs.push(message),
        ...overrides,
      });
    const failCreate = (alias: "api" | "web") => {
      failCreateFor = alias;
    };
    return { ...fixture, run, created, logs, failCreate };
  }

  test("opens a PR only for the repo with a GitHub remote", async () => {
    const fixture = await createPrFixture("20261228-092000-mixed", {
      github: ["api"],
      autoPr: { api: true, web: true },
    });

    const { state } = await fixture.run();

    expect(fixture.created).toEqual(["api"]);
    expect(fixture.logs).toContain(
      '[auto-pr] Skipping repo "web": git remote "origin" is not a GitHub remote',
    );
    const persisted = readStateFile(fixture.statePath);
    expect(persisted.status).toBe("completed");
    expect(persisted.error).toBeNull();
    expect(persisted.pr_urls).toEqual({ api: urls.api });
    expect(persisted.prs).toEqual({ api: { url: urls.api, number: 11, state: "open" } });
    expect(state.pr_urls).toEqual(persisted.pr_urls);
  });

  test("honors each repo's engine.auto_pr unless the plan or CLI overrides it", async () => {
    const cases = [
      { plan: undefined, cli: undefined, expected: ["web"] },
      { plan: true, cli: undefined, expected: ["api", "web"] },
      { plan: false, cli: undefined, expected: [] },
      { plan: false, cli: true, expected: ["api", "web"] },
      { plan: true, cli: false, expected: [] },
    ];
    for (const [index, { plan, cli, expected }] of cases.entries()) {
      const fixture = await createPrFixture(`20261228-09300${index}-precedence`, {
        github: ["api", "web"],
        autoPr: { api: false, web: true },
      });
      if (plan !== undefined) {
        writeStateAtomic(fixture.statePath, {
          ...readStateFile(fixture.statePath),
          auto_pr: plan,
        });
      }

      const { state } = await fixture.run({ cliOverrides: { autoPr: cli } });

      expect(state.status).toBe("completed");
      expect(fixture.created).toEqual(expected);
      expect(Object.keys(state.pr_urls ?? {})).toEqual(expected);
    }
  });

  test("keeps successful PR URLs when another repo fails", async () => {
    const fixture = await createPrFixture("20261228-094000-failure", {
      github: ["api", "web"],
      autoPr: { api: true, web: true },
    });
    fixture.failCreate("web");

    await fixture.run();

    const persisted = readStateFile(fixture.statePath);
    expect(persisted.status).toBe("completed");
    expect(persisted.pid).toBeNull();
    expect(persisted.pr_urls).toEqual({ api: urls.api });
    expect(persisted.pr_url).toBe(urls.api);
    expect(persisted.error).toContain('Repo "web": gh pr create failed');
    expect(persisted.error).not.toContain('Repo "api"');
  });
});

describe("multi-repo pato merge", () => {
  test("standard --no-ff merge merges both base branches, supports --keep-branch and --message, and records merge_commits", async () => {
    for (const keepBranch of [false, true]) {
      const runId = `20261228-1200${keepBranch ? "1" : "0"}-merge-standard-${keepBranch ? "keep" : "delete"}`;
      const fixture = await createTwoRepoFeatureFixture(runId);
      const customMessage = `Merge run ${runId}\n\nMerged api and web together.`;
      const flags = ["--message", customMessage];
      if (keepBranch) {
        flags.push("--keep-branch");
      }

      const result = await merge(runId, flags, createTempDir("pato-multi-exec-merge-cwd-"));
      expect(result.code).toBe(0);
      expect(result.out).toContain("across 2 repositories");
      expect(result.out).toContain("no-ff merge");
      if (keepBranch) {
        expect(result.out).toContain("kept (--keep-branch)");
      }

      const apiHead = await getHeadSha(fixture.apiRepo);
      const webHead = await getHeadSha(fixture.webRepo);
      expect(apiHead).not.toBe(fixture.apiBaseBefore);
      expect(webHead).not.toBe(fixture.webBaseBefore);

      for (const [repo, baseBefore, baseBranch, featureFile] of [
        [fixture.apiRepo, fixture.apiBaseBefore, "main", "api-feature.txt"],
        [fixture.webRepo, fixture.webBaseBefore, "develop", "web-feature.txt"],
      ] as const) {
        expect(await getCurrentBranch(repo)).toBe(baseBranch);
        const parents = (await runGit(["log", "-1", "--pretty=%P"], repo)).stdout
          .trim()
          .split(/\s+/);
        expect(parents).toHaveLength(2);
        expect(parents).toContain(baseBefore);
        expect((await runGit(["log", "-1", "--pretty=%B"], repo)).stdout.trim()).toBe(
          customMessage,
        );
        expect(readFileSync(join(repo, featureFile), "utf-8")).toContain(`feature for ${runId}`);
        expect(await branchExists(repo, fixture.featureBranch)).toBe(keepBranch);
      }

      const state = readStateFile(fixture.statePath);
      expect(state.status).toBe("completed");
      expect(state.merged_at).not.toBeNull();
      expect(state.merge_commit).toBe(apiHead);
      expect(state.merge_commits).toEqual({ api: apiHead, web: webHead });
    }
  });

  test("--squash merge creates a single squashed commit on each base branch and deletes both feature branches", async () => {
    const runId = "20261228-120200-merge-squash-multi";
    const apiRepo = await createRepo("main");
    const webRepo = await createRepo("develop");
    const featureBranch = `feat/${runId}`;

    await commitFeatureChanges(apiRepo, "main", featureBranch, [
      { files: { "api-one.txt": "one\n" }, message: "api commit one" },
      { files: { "api-two.txt": "two\n" }, message: "api commit two" },
    ]);
    await commitFeatureChanges(webRepo, "develop", featureBranch, [
      { files: { "web-one.txt": "one\n" }, message: "web commit one" },
      { files: { "web-two.txt": "two\n" }, message: "web commit two" },
    ]);

    const fixture = writeMultiRepoRunFixture({
      runId,
      apiRepo,
      webRepo,
      featureBranch,
    });
    const apiBaseBefore = await getHeadSha(apiRepo);
    const webBaseBefore = await getHeadSha(webRepo);

    const result = await merge(runId, ["--squash"], createTempDir("pato-multi-exec-squash-cwd-"));
    expect(result.code).toBe(0);
    expect(result.out).toContain("squash merge");
    expect(result.out).toContain("across 2 repositories");

    const apiHead = await getHeadSha(apiRepo);
    const webHead = await getHeadSha(webRepo);
    expect(apiHead).not.toBe(apiBaseBefore);
    expect(webHead).not.toBe(webBaseBefore);

    for (const [repo, baseBefore, baseBranch, expectedFiles] of [
      [apiRepo, apiBaseBefore, "main", ["api-one.txt", "api-two.txt"]],
      [webRepo, webBaseBefore, "develop", ["web-one.txt", "web-two.txt"]],
    ] as const) {
      expect(await getCurrentBranch(repo)).toBe(baseBranch);
      const parents = (await runGit(["log", "-1", "--pretty=%P"], repo)).stdout.trim();
      expect(parents).toBe(baseBefore);
      expect(
        (await runGit(["rev-list", "--count", `${baseBefore}..HEAD`], repo)).stdout.trim(),
      ).toBe("1");
      for (const file of expectedFiles) {
        expect(existsSync(join(repo, file))).toBe(true);
      }
      expect(await branchExists(repo, featureBranch)).toBe(false);
    }

    const state = readStateFile(fixture.statePath);
    expect(state.status).toBe("completed");
    expect(state.merged_at).not.toBeNull();
    expect(state.merge_commits).toEqual({ api: apiHead, web: webHead });
  });

  test("pre-flight rejects a dirty web working tree without touching api or state", async () => {
    const runId = "20261228-120300-merge-preflight-dirty";
    const fixture = await createTwoRepoFeatureFixture(runId);
    const apiHeadBefore = await getHeadSha(fixture.apiRepo);
    const webHeadBefore = await getHeadSha(fixture.webRepo);
    const apiFeatureHeadBefore = (
      await runGit(["rev-parse", fixture.featureBranch], fixture.apiRepo)
    ).stdout.trim();

    // Dirty only web; api stays clean.
    writeFileSync(
      join(fixture.webRepo, "README.md"),
      "# develop repo\n\ndirty local change\n",
      "utf-8",
    );
    expect((await runGit(["status", "--porcelain"], fixture.apiRepo)).stdout.trim()).toBe("");
    expect((await runGit(["status", "--porcelain"], fixture.webRepo)).stdout.trim()).not.toBe("");

    const result = await merge(runId, [], createTempDir("pato-multi-exec-dirty-cwd-"));
    expect(result.code).toBe(1);
    expect(result.err).toContain('repository "web" failed pre-flight checks');
    expect(result.err).toContain("not clean");

    // api was left completely untouched.
    expect(await getHeadSha(fixture.apiRepo)).toBe(apiHeadBefore);
    expect(await getCurrentBranch(fixture.apiRepo)).toBe("main");
    expect(await branchExists(fixture.apiRepo, fixture.featureBranch)).toBe(true);
    expect(
      (await runGit(["rev-parse", fixture.featureBranch], fixture.apiRepo)).stdout.trim(),
    ).toBe(apiFeatureHeadBefore);
    expect((await runGit(["status", "--porcelain"], fixture.apiRepo)).stdout.trim()).toBe("");
    expect((await runGit(["show", `main:api-feature.txt`], fixture.apiRepo)).exitCode).not.toBe(0);

    // web was not merged either, and the user's dirty change was preserved.
    expect(await getHeadSha(fixture.webRepo)).toBe(webHeadBefore);
    expect(await branchExists(fixture.webRepo, fixture.featureBranch)).toBe(true);
    expect(readFileSync(join(fixture.webRepo, "README.md"), "utf-8")).toContain(
      "dirty local change",
    );

    const state = readStateFile(fixture.statePath);
    expect(state.merged_at).toBeNull();
    expect(state.merge_commit).toBeNull();
    expect(state.merge_commits).toBeUndefined();
  });

  test("mid-merge conflict in web rolls back web cleanly while reporting api as already merged", async () => {
    const runId = "20261228-120400-merge-partial-conflict";
    const apiRepo = await createRepo("main");
    const webRepo = await createRepo("develop");
    const featureBranch = `feat/${runId}`;

    await commitFeatureChanges(apiRepo, "main", featureBranch, [
      { files: { "api-feature.txt": "api change\n" }, message: "api feature commit" },
    ]);

    // web feature branch conflicts with a new commit on develop.
    writeFileSync(join(webRepo, "shared.txt"), "base\n", "utf-8");
    expect((await runGit(["add", "-A"], webRepo)).exitCode).toBe(0);
    expect((await runGit(["commit", "-m", "add shared base"], webRepo)).exitCode).toBe(0);
    expect((await runGit(["checkout", "-b", featureBranch], webRepo)).exitCode).toBe(0);
    writeFileSync(join(webRepo, "shared.txt"), "feature change\n", "utf-8");
    expect((await runGit(["add", "-A"], webRepo)).exitCode).toBe(0);
    expect((await runGit(["commit", "-m", "web feature conflict"], webRepo)).exitCode).toBe(0);
    expect((await runGit(["checkout", "develop"], webRepo)).exitCode).toBe(0);
    writeFileSync(join(webRepo, "shared.txt"), "develop change\n", "utf-8");
    expect((await runGit(["add", "-A"], webRepo)).exitCode).toBe(0);
    expect((await runGit(["commit", "-m", "develop conflicting change"], webRepo)).exitCode).toBe(
      0,
    );

    const fixture = writeMultiRepoRunFixture({
      runId,
      apiRepo,
      webRepo,
      featureBranch,
    });
    const apiHeadBefore = await getHeadSha(apiRepo);
    const webHeadBefore = await getHeadSha(webRepo);
    const mergeHeadPath = resolve(
      webRepo,
      (await runGit(["rev-parse", "--git-path", "MERGE_HEAD"], webRepo)).stdout.trim(),
    );
    expect(existsSync(mergeHeadPath)).toBe(false);

    const result = await merge(runId, [], createTempDir("pato-multi-exec-conflict-cwd-"));
    expect(result.code).toBe(1);
    expect(result.err).toContain("Failed to merge run");
    expect(result.err).toContain('repository "web"');
    expect(result.err).toContain("CONFLICT");
    expect(result.err).toContain("Already merged repositories: api (");
    expect(result.err).toContain("Failed repository: web");

    // api merged cleanly.
    const apiHeadAfter = await getHeadSha(apiRepo);
    expect(apiHeadAfter).not.toBe(apiHeadBefore);
    expect(result.err).toContain(`api (${apiHeadAfter})`);
    expect(await getCurrentBranch(apiRepo)).toBe("main");
    const apiParents = (await runGit(["log", "-1", "--pretty=%P"], apiRepo)).stdout
      .trim()
      .split(/\s+/);
    expect(apiParents).toHaveLength(2);
    expect(apiParents).toContain(apiHeadBefore);
    expect(existsSync(join(apiRepo, "api-feature.txt"))).toBe(true);
    expect(await branchExists(apiRepo, featureBranch)).toBe(false);

    // web was rolled back to its exact pre-merge state with no in-progress merge artifacts.
    expect(await getHeadSha(webRepo)).toBe(webHeadBefore);
    expect(await getCurrentBranch(webRepo)).toBe("develop");
    expect((await runGit(["status", "--porcelain"], webRepo)).stdout.trim()).toBe("");
    expect(existsSync(mergeHeadPath)).toBe(false);
    expect(readFileSync(join(webRepo, "shared.txt"), "utf-8")).toBe("develop change\n");
    expect(await branchExists(webRepo, featureBranch)).toBe(true);
    expect((await runGit(["show", `${featureBranch}:shared.txt`], webRepo)).stdout).toBe(
      "feature change\n",
    );

    const state = readStateFile(fixture.statePath);
    expect(state.merged_at).toBeNull();
    expect(state.merge_commit).toBeNull();
    expect(state.merge_commits).toBeUndefined();
  });
});

describe("multi-repo pato abort", () => {
  test("cleans up active worktrees and runner refs across all repos", async () => {
    const apiRepo = await createRepo("main");
    const webRepo = await createRepo("develop");
    const runId = "20261228-123000-multi-abort";
    const featureBranch = `feat/${runId}`;
    const worktreeRoot = createTempDir("pato-multi-exec-abort-wt-");
    const outsideCwd = createTempDir("pato-multi-exec-abort-cwd-");

    expect((await runGit(["branch", featureBranch, "main"], apiRepo)).exitCode).toBe(0);
    expect((await runGit(["branch", featureBranch, "develop"], webRepo)).exitCode).toBe(0);

    const repos: ReposMap = {
      api: { path: apiRepo, base_branch: "main", feature_branch: featureBranch },
      web: { path: webRepo, base_branch: "develop", feature_branch: featureBranch },
    };

    async function setupRepoState(alias: "api" | "web", repo: string, taskId: string) {
      const taskWorktreePath = join(worktreeRoot, `${runId}-${taskId}`);
      expect(
        (
          await runGit(
            ["worktree", "add", "-b", `pato/${runId}/${taskId}`, taskWorktreePath, featureBranch],
            repo,
          )
        ).exitCode,
      ).toBe(0);
      expect(
        (await runGit(["update-ref", `refs/pato/${runId}/${taskId}`, "HEAD"], repo)).exitCode,
      ).toBe(0);

      const orphanWorktreePath = join(worktreeRoot, `${runId}-${alias}-orphan`);
      expect(
        (
          await runGit(
            [
              "worktree",
              "add",
              "-b",
              `pato/${runId}/orphan-${alias}`,
              orphanWorktreePath,
              featureBranch,
            ],
            repo,
          )
        ).exitCode,
      ).toBe(0);
      expect(
        (await runGit(["update-ref", `refs/pato/${runId}/extra-${alias}`, "HEAD"], repo)).exitCode,
      ).toBe(0);
      expect((await runGit(["branch", `keep-${alias}`, featureBranch], repo)).exitCode).toBe(0);

      const refsBefore = (
        await runGit(
          ["for-each-ref", "--format=%(refname)", `refs/heads/pato/${runId}`, `refs/pato/${runId}`],
          repo,
        )
      ).stdout;
      expect(refsBefore).toContain(`refs/heads/pato/${runId}/${taskId}`);
      expect(refsBefore).toContain(`refs/heads/pato/${runId}/orphan-${alias}`);
      expect(refsBefore).toContain(`refs/pato/${runId}/${taskId}`);
      expect(refsBefore).toContain(`refs/pato/${runId}/extra-${alias}`);

      return { taskWorktreePath, orphanWorktreePath };
    }

    const apiPaths = await setupRepoState("api", apiRepo, "t1");
    const webPaths = await setupRepoState("web", webRepo, "t2");

    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "spec.md"), "# Multi-repo abort\n", "utf-8");
    const tasks: Task[] = [
      makeTask("t1", "API abort task", "api", ["api.txt"]),
      makeTask("t2", "Web abort task", "web", ["web.txt"]),
    ];
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: featureBranch,
      repos,
      tasks,
    };
    writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");
    const now = new Date().toISOString();
    const taskState = (repo: string, worktree: string): TaskState => ({
      repo,
      status: "running",
      attempts: 1,
      investigated: false,
      worktree,
      commit_sha: null,
      last_error: null,
      skip_review: false,
    });
    const statePath = join(runDir, "state.json");
    const state: StateFileInput = {
      run_id: runId,
      repos,
      status: "running",
      stage: "executing",
      error: null,
      pid: null,
      started_at: now,
      updated_at: now,
      tasks: {
        t1: taskState("api", apiPaths.taskWorktreePath),
        t2: taskState("web", webPaths.taskWorktreePath),
      },
    };
    writeStateAtomic(statePath, state);

    const io = createIoCapture();
    const code = await runCli(["abort", runId], {
      cwd: outsideCwd,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(io.getOut()).toContain(`Aborted run "${runId}"`);
    expect(io.getOut()).toContain("cleaned up 2 active worktree(s)");
    expect(io.getErr()).not.toContain("Failed");

    const aborted = readStateFile(statePath);
    expect(aborted.status).toBe("aborted");
    expect(aborted.stage).toBe("done");
    expect(aborted.pid).toBeNull();
    expect(aborted.tasks.t1?.worktree).toBeNull();
    expect(aborted.tasks.t2?.worktree).toBeNull();

    for (const [alias, repo, paths] of [
      ["api", apiRepo, apiPaths],
      ["web", webRepo, webPaths],
    ] as const) {
      expect(existsSync(paths.taskWorktreePath)).toBe(false);
      expect(existsSync(paths.orphanWorktreePath)).toBe(false);
      const worktreeList = (await runGit(["worktree", "list", "--porcelain"], repo)).stdout;
      expect(worktreeList).not.toContain(paths.taskWorktreePath);
      expect(worktreeList).not.toContain(paths.orphanWorktreePath);
      expect(
        worktreeList
          .trim()
          .split("\n")
          .filter((line) => line.startsWith("worktree ")),
      ).toHaveLength(1);

      const remainingRefs = (
        await runGit(
          ["for-each-ref", "--format=%(refname)", `refs/heads/pato/${runId}`, `refs/pato/${runId}`],
          repo,
        )
      ).stdout.trim();
      expect(remainingRefs).toBe("");

      const branches = (await runGit(["branch", "--format=%(refname:short)"], repo)).stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      expect(branches.some((branch) => branch.startsWith(`pato/${runId}/`))).toBe(false);
      expect(branches).toContain(`keep-${alias}`);
      expect(await branchExists(repo, featureBranch)).toBe(true);
    }
  });
});
