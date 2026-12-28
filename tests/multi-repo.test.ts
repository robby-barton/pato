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
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { runCli, type RunSummary } from "../src/cli.ts";
import {
  AdapterRegistry,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
} from "../src/engine/adapters/index.ts";
import { runGit } from "../src/engine/git.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import type {
  ReposMap,
  StateFileInput,
  TasksFile,
} from "../src/schemas.ts";

const tempDirs: string[] = [];
const originalLoomRunsDir = process.env.LOOM_RUNS_DIR;
const originalLoomGlobalConfig = process.env.LOOM_GLOBAL_CONFIG;
const originalLoomGatesConfig = process.env.LOOM_GATES_CONFIG;
let runsDir = "";

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initGitRepoAt(dir: string, branch = "main"): Promise<string> {
  mkdirSync(dir, { recursive: true });
  const init = await runGit(["init", "-b", branch], dir);
  expect(init.exitCode).toBe(0);
  await runGit(["config", "user.email", "loom-test@example.com"], dir);
  await runGit(["config", "user.name", "Loom Test"], dir);
  writeFileSync(join(dir, "README.md"), `# ${branch} repo\n`, "utf-8");
  await runGit(["add", "-A"], dir);
  const commit = await runGit(["commit", "-m", "initial commit"], dir);
  expect(commit.exitCode).toBe(0);
  return realpathSync(dir);
}

async function createTempGitRepo(branch = "main"): Promise<string> {
  return initGitRepoAt(createTempDir("loom-multi-repo-"), branch);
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

function createMockPlannerAdapter(
  handler: (opts: AgentRunOptions) => AgentRunResult | Promise<AgentRunResult>,
): AdapterRegistry {
  const adapter: AgentAdapter = {
    name: "pi",
    async run(opts) {
      return await handler(opts);
    },
  };
  return new AdapterRegistry([adapter]);
}

interface MockTaskSpec {
  id: string;
  title: string;
  repo?: string;
  depends_on?: string[];
  files?: string[];
  instructions?: string;
  acceptance_criteria?: string[];
}

function plannerResult(
  tasks: MockTaskSpec[],
  extra: Record<string, unknown> = {},
): AgentRunResult {
  return {
    rawOutput: JSON.stringify({
      run_id: "planner-ignored",
      base_branch: "main",
      feature_branch: "feat/planner-ignored",
      ...extra,
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        ...(task.repo !== undefined ? { repo: task.repo } : {}),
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

function writeWorkspaceConfig(
  configPath: string,
  workspaces: Record<string, Record<string, string>>,
): void {
  const lines = ["workspaces:"];
  for (const [workspaceName, repos] of Object.entries(workspaces)) {
    lines.push(`  ${workspaceName}:`);
    for (const [alias, repoPath] of Object.entries(repos)) {
      lines.push(`    ${alias}: ${JSON.stringify(repoPath)}`);
    }
  }
  writeFileSync(configPath, `${lines.join("\n")}\n`, "utf-8");
}

function extractRunId(output: string): string {
  const match = output.match(/Run ID:\s+(\S+)/);
  expect(match).not.toBeNull();
  return match![1]!;
}

function readTasksFile(runId: string): TasksFile {
  return JSON.parse(
    readFileSync(join(runsDir, runId, "tasks.json"), "utf-8"),
  ) as TasksFile;
}

function splitTableRow(line: string): string[] {
  return line.trimEnd().split(/\s{2,}/);
}

beforeEach(() => {
  runsDir = createTempDir("loom-multi-runs-");
  process.env.LOOM_RUNS_DIR = runsDir;
  // Isolate from any host-level loom configuration.
  process.env.LOOM_GLOBAL_CONFIG = join(runsDir, "global-config.yaml");
  process.env.LOOM_GATES_CONFIG = join(runsDir, "gates.yaml");
});

afterEach(() => {
  if (originalLoomRunsDir === undefined) {
    delete process.env.LOOM_RUNS_DIR;
  } else {
    process.env.LOOM_RUNS_DIR = originalLoomRunsDir;
  }
  if (originalLoomGlobalConfig === undefined) {
    delete process.env.LOOM_GLOBAL_CONFIG;
  } else {
    process.env.LOOM_GLOBAL_CONFIG = originalLoomGlobalConfig;
  }
  if (originalLoomGatesConfig === undefined) {
    delete process.env.LOOM_GATES_CONFIG;
  } else {
    process.env.LOOM_GATES_CONFIG = originalLoomGatesConfig;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace resolution in loom plan", () => {
  test("plans a workspace from a different cwd using ~ and config-relative paths backed by temp git repos", async () => {
    const configDir = createTempDir("loom-multi-config-");
    const apiRepo = await initGitRepoAt(join(configDir, "repos", "api"), "main");
    const webRepo = await initGitRepoAt(join(configDir, "repos", "web"), "develop");
    const homeRepoDir = mkdtempSync(join(homedir(), "loom-multi-repo-home-"));
    tempDirs.push(homeRepoDir);
    const homeRepo = await initGitRepoAt(homeRepoDir, "release");
    const elsewhere = createTempDir("loom-multi-elsewhere-");
    const configPath = join(configDir, "config.yaml");
    writeWorkspaceConfig(configPath, {
      mixed: {
        api: "repos/api",
        web: "./repos/web",
        home: `~/${basename(homeRepoDir)}`,
      },
    });

    let plannerPrompt = "";
    const adapters = createMockPlannerAdapter((opts) => {
      plannerPrompt = opts.prompt;
      return plannerResult([
        { id: "t1", title: "API work", repo: "api" },
        { id: "t2", title: "Web work", repo: "web" },
        { id: "t3", title: "Home work", repo: "home" },
      ]);
    });

    const io = createIoCapture();
    const code = await runCli(
      ["plan", "Workspace plan", "--workspace", "mixed"],
      {
        cwd: elsewhere,
        globalConfigPath: configPath,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );
    expect(code).toBe(0);

    const runId = extractRunId(io.getOut());
    const featureBranch = `feat/${runId}`;
    const expectedRepos: ReposMap = {
      api: {
        path: apiRepo,
        base_branch: "main",
        feature_branch: featureBranch,
      },
      web: {
        path: webRepo,
        base_branch: "develop",
        feature_branch: featureBranch,
      },
      home: {
        path: homeRepo,
        base_branch: "release",
        feature_branch: featureBranch,
      },
    };
    const tasksFile = readTasksFile(runId);
    expect(tasksFile.repos).toEqual(expectedRepos);
    expect(plannerPrompt).toContain(
      `- \`api\`: path=\`${apiRepo}\`, base_branch=\`main\`, feature_branch=\`${featureBranch}\``,
    );
    expect(plannerPrompt).toContain(
      `- \`web\`: path=\`${webRepo}\`, base_branch=\`develop\`, feature_branch=\`${featureBranch}\``,
    );
    expect(plannerPrompt).toContain(
      `- \`home\`: path=\`${homeRepo}\`, base_branch=\`release\`, feature_branch=\`${featureBranch}\``,
    );
  });

  test("fails clearly on an unknown workspace name without reserving a run directory", async () => {
    const repo = await createTempGitRepo("main");
    const configDir = createTempDir("loom-multi-config-");
    const configPath = join(configDir, "config.yaml");
    writeWorkspaceConfig(configPath, {
      alpha: { api: repo },
    });
    const elsewhere = createTempDir("loom-multi-elsewhere-");

    let plannerCalls = 0;
    const adapters = createMockPlannerAdapter(() => {
      plannerCalls++;
      return plannerResult([{ id: "t1", title: "Should not run" }]);
    });
    const io = createIoCapture();
    const code = await runCli(
      ["plan", "Unknown workspace plan", "--workspace", "missing"],
      {
        cwd: elsewhere,
        globalConfigPath: configPath,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );

    expect(code).toBe(1);
    expect(io.getErr()).toMatch(/Unknown workspace "missing"/);
    expect(io.getErr()).toContain("alpha");
    expect(plannerCalls).toBe(0);
    expect(readdirSync(runsDir)).toEqual([]);
  });
});

describe("repo flag parsing and merging", () => {
  test("--workspace plus repeatable --repo overrides an alias and adds a new alias", async () => {
    const oldApiRepo = await createTempGitRepo("main");
    const newApiRepo = await createTempGitRepo("develop");
    const webRepo = await createTempGitRepo("main");
    const adminRepo = await createTempGitRepo("main");
    const configDir = createTempDir("loom-multi-config-");
    const configPath = join(configDir, "config.yaml");
    writeWorkspaceConfig(configPath, {
      acme: {
        api: oldApiRepo,
        web: webRepo,
      },
    });
    const elsewhere = createTempDir("loom-multi-elsewhere-");

    let plannerPrompt = "";
    const adapters = createMockPlannerAdapter((opts) => {
      plannerPrompt = opts.prompt;
      return plannerResult([
        { id: "t1", title: "API work", repo: "api" },
        { id: "t2", title: "Web work", repo: "web" },
        { id: "t3", title: "Admin work", repo: "admin" },
      ]);
    });

    const io = createIoCapture();
    const code = await runCli(
      [
        "plan",
        "Merged plan",
        "--workspace",
        "acme",
        "--repo",
        `api=${newApiRepo}`,
        `--repo=admin=${adminRepo}`,
      ],
      {
        cwd: elsewhere,
        globalConfigPath: configPath,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );
    expect(code).toBe(0);

    const runId = extractRunId(io.getOut());
    const featureBranch = `feat/${runId}`;
    const tasksFile = readTasksFile(runId);
    expect(tasksFile.repos).toEqual({
      api: {
        path: newApiRepo,
        base_branch: "develop",
        feature_branch: featureBranch,
      },
      web: {
        path: webRepo,
        base_branch: "main",
        feature_branch: featureBranch,
      },
      admin: {
        path: adminRepo,
        base_branch: "main",
        feature_branch: featureBranch,
      },
    });
    expect(tasksFile.repos?.api?.path).not.toBe(oldApiRepo);
    expect(tasksFile.tasks.map((task) => [task.id, task.repo])).toEqual([
      ["t1", "api"],
      ["t2", "web"],
      ["t3", "admin"],
    ]);

    expect(plannerPrompt).toContain(newApiRepo);
    expect(plannerPrompt).toContain(adminRepo);
    expect(plannerPrompt).toContain(webRepo);
    expect(plannerPrompt).not.toContain(oldApiRepo);
  });

  test("supports standalone repeatable --repo flags with both --repo a=b and --repo=a=b", async () => {
    const apiRepo = await createTempGitRepo("main");
    const webRepo = await createTempGitRepo("develop");
    const elsewhere = createTempDir("loom-multi-elsewhere-");

    let plannerPrompt = "";
    const adapters = createMockPlannerAdapter((opts) => {
      plannerPrompt = opts.prompt;
      return plannerResult([
        { id: "t1", title: "API work", repo: "api" },
        { id: "t2", title: "Web work", repo: "web" },
      ]);
    });

    const io = createIoCapture();
    const code = await runCli(
      [
        "plan",
        "Standalone plan",
        "--repo",
        `api=${apiRepo}`,
        `--repo=web=${webRepo}`,
      ],
      {
        cwd: elsewhere,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );
    expect(code).toBe(0);

    const runId = extractRunId(io.getOut());
    const featureBranch = `feat/${runId}`;
    const tasksFile = readTasksFile(runId);
    expect(tasksFile.repo_root).toBeUndefined();
    expect(tasksFile.repos).toEqual({
      api: {
        path: apiRepo,
        base_branch: "main",
        feature_branch: featureBranch,
      },
      web: {
        path: webRepo,
        base_branch: "develop",
        feature_branch: featureBranch,
      },
    });
    expect(plannerPrompt).toContain(apiRepo);
    expect(plannerPrompt).toContain(webRepo);
  });

  test("rejects invalid --repo syntax without reserving a run directory", async () => {
    const repo = await createTempGitRepo("main");
    let plannerCalls = 0;
    const adapters = createMockPlannerAdapter(() => {
      plannerCalls++;
      return plannerResult([{ id: "t1", title: "Should not run" }]);
    });

    const cases: Array<{ args: string[]; pattern: RegExp }> = [
      {
        args: ["--repo", "no-equals"],
        pattern: /Invalid --repo value "no-equals": expected <alias>=<path>/,
      },
      {
        args: ["--repo", "=path"],
        pattern: /alias must not be empty/,
      },
      {
        args: ["--repo", "api="],
        pattern: /path must not be empty/,
      },
      {
        args: ["--repo", "bad alias=/tmp/repo"],
        pattern: /must not contain whitespace/,
      },
      {
        args: ["--repo"],
        pattern: /Missing value for flag --repo/,
      },
    ];

    for (const { args, pattern } of cases) {
      const io = createIoCapture();
      const code = await runCli(["plan", "Invalid repo plan", ...args], {
        cwd: repo,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      expect(code).toBe(1);
      expect(io.getErr()).toMatch(pattern);
    }

    expect(plannerCalls).toBe(0);
    expect(readdirSync(runsDir)).toEqual([]);
  });

  test("rejects non-git repo directories and leaves no orphan run directory", async () => {
    const validRepo = await createTempGitRepo("main");
    const nonGitDir = createTempDir("loom-multi-nongit-");
    const elsewhere = createTempDir("loom-multi-elsewhere-");

    let plannerCalls = 0;
    const adapters = createMockPlannerAdapter(() => {
      plannerCalls++;
      return plannerResult([{ id: "t1", title: "Should not run" }]);
    });
    const io = createIoCapture();
    const code = await runCli(
      [
        "plan",
        "Non-git plan",
        "--repo",
        `good=${validRepo}`,
        "--repo",
        `bad=${nonGitDir}`,
      ],
      {
        cwd: elsewhere,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );

    expect(code).toBe(1);
    expect(io.getErr()).toMatch(/Repository "bad".*not inside a git repository/);
    expect(plannerCalls).toBe(0);
    expect(readdirSync(runsDir)).toEqual([]);
  });
});

describe("multi-repo plan end-to-end", () => {
  test("resolves per-repo base branches and feat/<run-id> and injects repos into the planner prompt", async () => {
    const apiRepo = await createTempGitRepo("main");
    const webRepo = await createTempGitRepo("develop");
    const elsewhere = createTempDir("loom-multi-elsewhere-");

    let plannerPrompt = "";
    const adapters = createMockPlannerAdapter((opts) => {
      plannerPrompt = opts.prompt;
      return plannerResult([
        { id: "t1", title: "API task", repo: "api" },
        { id: "t2", title: "Web task", repo: "web" },
      ]);
    });

    const io = createIoCapture();
    const code = await runCli(
      [
        "plan",
        "Cross repo plan",
        "--repo",
        `api=${apiRepo}`,
        "--repo",
        `web=${webRepo}`,
      ],
      {
        cwd: elsewhere,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );
    expect(code).toBe(0);

    const runId = extractRunId(io.getOut());
    const featureBranch = `feat/${runId}`;
    const expectedRepos: ReposMap = {
      api: {
        path: apiRepo,
        base_branch: "main",
        feature_branch: featureBranch,
      },
      web: {
        path: webRepo,
        base_branch: "develop",
        feature_branch: featureBranch,
      },
    };

    const tasksFile = readTasksFile(runId);
    expect(tasksFile.repo_root).toBeUndefined();
    expect(tasksFile.feature_branch).toBe(featureBranch);
    expect(tasksFile.repos).toEqual(expectedRepos);
    expect(tasksFile.tasks.map((task) => [task.id, task.repo])).toEqual([
      ["t1", "api"],
      ["t2", "web"],
    ]);

    const state = readStateFile(join(runsDir, runId, "state.json"));
    expect(state.repo_root).toBeUndefined();
    expect(state.repos).toEqual(expectedRepos);
    expect(Object.keys(state.tasks)).toEqual(["t1", "t2"]);
    expect(state.tasks.t1?.repo).toBe("api");
    expect(state.tasks.t2?.repo).toBe("web");

    expect(plannerPrompt).toContain("## Target Repositories");
    expect(plannerPrompt).toContain(
      `- \`api\`: path=\`${apiRepo}\`, base_branch=\`main\`, feature_branch=\`${featureBranch}\``,
    );
    expect(plannerPrompt).toContain(
      `- \`web\`: path=\`${webRepo}\`, base_branch=\`develop\`, feature_branch=\`${featureBranch}\``,
    );
    expect(plannerPrompt).toContain(JSON.stringify(expectedRepos));
  });

  test("applies the --base override to every repo's base_branch", async () => {
    const apiRepo = await createTempGitRepo("main");
    const webRepo = await createTempGitRepo("develop");
    const elsewhere = createTempDir("loom-multi-elsewhere-");

    let plannerPrompt = "";
    const adapters = createMockPlannerAdapter((opts) => {
      plannerPrompt = opts.prompt;
      return plannerResult([
        { id: "t1", title: "API task", repo: "api" },
        { id: "t2", title: "Web task", repo: "web" },
      ]);
    });

    const io = createIoCapture();
    const code = await runCli(
      [
        "plan",
        "Base override plan",
        "--repo",
        `api=${apiRepo}`,
        "--repo",
        `web=${webRepo}`,
        "--base",
        "release",
      ],
      {
        cwd: elsewhere,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );
    expect(code).toBe(0);

    const runId = extractRunId(io.getOut());
    const featureBranch = `feat/${runId}`;
    const expectedRepos: ReposMap = {
      api: {
        path: apiRepo,
        base_branch: "release",
        feature_branch: featureBranch,
      },
      web: {
        path: webRepo,
        base_branch: "release",
        feature_branch: featureBranch,
      },
    };

    const tasksFile = readTasksFile(runId);
    expect(tasksFile.repos).toEqual(expectedRepos);
    const state = readStateFile(join(runsDir, runId, "state.json"));
    expect(state.repos).toEqual(expectedRepos);
    expect(plannerPrompt).toContain(
      `- \`api\`: path=\`${apiRepo}\`, base_branch=\`release\`, feature_branch=\`${featureBranch}\``,
    );
    expect(plannerPrompt).toContain(
      `- \`web\`: path=\`${webRepo}\`, base_branch=\`release\`, feature_branch=\`${featureBranch}\``,
    );
  });

  test("fails validation when planner output references an unknown repo alias", async () => {
    const apiRepo = await createTempGitRepo("main");
    const webRepo = await createTempGitRepo("develop");
    const elsewhere = createTempDir("loom-multi-elsewhere-");

    let plannerCalls = 0;
    const adapters = createMockPlannerAdapter(() => {
      plannerCalls++;
      // Omit `repos` from the planner output so the only available aliases are the
      // configured targets resolved from --repo flags.
      return plannerResult([
        { id: "t1", title: "Mobile task", repo: "mobile" },
      ]);
    });

    const io = createIoCapture();
    const code = await runCli(
      [
        "plan",
        "Unknown alias plan",
        "--repo",
        `api=${apiRepo}`,
        "--repo",
        `web=${webRepo}`,
      ],
      {
        cwd: elsewhere,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );

    expect(code).toBe(1);
    expect(io.getErr()).toMatch(/references repo alias \\?"mobile\\?"/);
    expect(io.getErr()).toContain("not defined in repos");
    expect(io.getErr()).toContain("api, web");
    expect(plannerCalls).toBe(1);

    for (const entry of readdirSync(runsDir)) {
      expect(existsSync(join(runsDir, entry, "tasks.json"))).toBe(false);
      expect(existsSync(join(runsDir, entry, "state.json"))).toBe(false);
    }
  });
});

describe("single-repo backwards compatibility", () => {
  test("plan without --repo or --workspace defaults to alias default at the cwd git root", async () => {
    const repoRoot = await createTempGitRepo("main");
    const nestedDir = join(repoRoot, "packages", "app", "src");
    mkdirSync(nestedDir, { recursive: true });

    let plannerPrompt = "";
    const adapters = createMockPlannerAdapter((opts) => {
      plannerPrompt = opts.prompt;
      return plannerResult([{ id: "t1", title: "Single task" }]);
    });

    const io = createIoCapture();
    const code = await runCli(["plan", "Single repo plan"], {
      cwd: nestedDir,
      adapters,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);

    const runId = extractRunId(io.getOut());
    const featureBranch = `feat/${runId}`;
    const expectedRepos: ReposMap = {
      default: {
        path: repoRoot,
        base_branch: "main",
        feature_branch: featureBranch,
      },
    };

    const tasksFile = readTasksFile(runId);
    expect(tasksFile.repo_root).toBe(repoRoot);
    expect(tasksFile.repos).toEqual(expectedRepos);
    expect(tasksFile.tasks.map((task) => [task.id, task.repo])).toEqual([
      ["t1", "default"],
    ]);

    const state = readStateFile(join(runsDir, runId, "state.json"));
    expect(state.repo_root).toBe(repoRoot);
    expect(state.repos).toEqual(expectedRepos);

    expect(plannerPrompt).toContain(
      `- \`default\`: path=\`${repoRoot}\`, base_branch=\`main\`, feature_branch=\`${featureBranch}\``,
    );

    const outside = createTempDir("loom-multi-outside-");

    const listIo = createIoCapture();
    const listCode = await runCli(["list"], {
      cwd: outside,
      stdout: listIo.stdout,
      stderr: listIo.stderr,
    });
    expect(listCode).toBe(0);
    const listLines = listIo.getOut().trimEnd().split("\n");
    expect(splitTableRow(listLines[0]!)).toEqual([
      "RUN ID",
      "REPO",
      "STATUS",
      "STARTED",
    ]);
    expect(splitTableRow(listLines[2]!)).toEqual([
      runId,
      basename(repoRoot),
      "awaiting_approval",
      state.started_at,
    ]);

    const listJsonIo = createIoCapture();
    expect(
      await runCli(["list", "--json"], {
        cwd: outside,
        stdout: listJsonIo.stdout,
        stderr: listJsonIo.stderr,
      }),
    ).toBe(0);
    const listed = JSON.parse(listJsonIo.getOut()) as RunSummary[];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual({
      run_id: runId,
      repo: basename(repoRoot),
      status: "awaiting_approval",
      started_at: state.started_at,
      repo_root: repoRoot,
      repos: expectedRepos,
    });

    const statusIo = createIoCapture();
    const statusCode = await runCli(["status", runId], {
      cwd: outside,
      stdout: statusIo.stdout,
      stderr: statusIo.stderr,
    });
    expect(statusCode).toBe(0);
    const statusOut = statusIo.getOut();
    expect(statusOut).toContain(`Repo:      ${repoRoot}`);
    expect(statusOut).not.toMatch(/^Repos:/m);
    expect(statusOut).toMatch(
      /^TASK\s+STATUS\s+ATTEMPTS\s+COMMIT\s+TITLE \/ ERROR$/m,
    );
    expect(statusOut).not.toMatch(/^TASK\s+REPO\s/m);
    expect(statusOut).toContain("Single task");

    const statusJsonIo = createIoCapture();
    expect(
      await runCli(["status", runId, "--json"], {
        cwd: outside,
        stdout: statusJsonIo.stdout,
        stderr: statusJsonIo.stderr,
      }),
    ).toBe(0);
    const statusJson = JSON.parse(statusJsonIo.getOut()) as Record<string, unknown>;
    expect(statusJson.run_id).toBe(runId);
    expect(statusJson.repo_root).toBe(repoRoot);
    expect(statusJson.repos).toEqual(expectedRepos);
  });

  test("legacy runs with only repo_root work in list, list --here, and status", async () => {
    const repoCurrent = await createTempGitRepo("main");
    const repoOther = await createTempGitRepo("main");
    const outside = createTempDir("loom-multi-outside-");
    const runId = "legacy-run-1";
    const startedAt = "2026-12-28T01:02:03.000Z";
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });

    writeFileSync(
      join(runDir, "tasks.json"),
      `${JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: `feat/${runId}`,
          repo_root: repoCurrent,
          tasks: [
            {
              id: "t1",
              title: "Legacy task",
              depends_on: [],
              files: ["legacy.txt"],
              instructions: "Handle legacy run",
              acceptance_criteria: ["works"],
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
    const legacyState: StateFileInput = {
      run_id: runId,
      repo_root: repoCurrent,
      status: "completed",
      pid: null,
      started_at: startedAt,
      updated_at: startedAt,
      tasks: {
        t1: {
          status: "merged",
          attempts: 1,
          investigated: false,
          worktree: null,
          commit_sha: "abcdef1234567890",
          last_error: null,
        },
      },
    };
    writeStateAtomic(join(runDir, "state.json"), legacyState);

    const listIo = createIoCapture();
    expect(
      await runCli(["list"], {
        cwd: outside,
        stdout: listIo.stdout,
        stderr: listIo.stderr,
      }),
    ).toBe(0);
    const listLines = listIo.getOut().trimEnd().split("\n");
    expect(splitTableRow(listLines[0]!)).toEqual([
      "RUN ID",
      "REPO",
      "STATUS",
      "STARTED",
    ]);
    expect(splitTableRow(listLines[2]!)).toEqual([
      runId,
      basename(repoCurrent),
      "completed",
      startedAt,
    ]);

    const listJsonIo = createIoCapture();
    expect(
      await runCli(["list", "--json"], {
        cwd: outside,
        stdout: listJsonIo.stdout,
        stderr: listJsonIo.stderr,
      }),
    ).toBe(0);
    const listed = JSON.parse(listJsonIo.getOut()) as Array<Record<string, unknown>>;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual({
      run_id: runId,
      repo: basename(repoCurrent),
      status: "completed",
      started_at: startedAt,
      repo_root: repoCurrent,
    });
    expect("repos" in listed[0]!).toBe(false);

    const hereCurrentIo = createIoCapture();
    expect(
      await runCli(["list", "--here"], {
        cwd: repoCurrent,
        stdout: hereCurrentIo.stdout,
        stderr: hereCurrentIo.stderr,
      }),
    ).toBe(0);
    expect(hereCurrentIo.getOut()).toContain(runId);

    const hereOtherIo = createIoCapture();
    expect(
      await runCli(["list", "--here"], {
        cwd: repoOther,
        stdout: hereOtherIo.stdout,
        stderr: hereOtherIo.stderr,
      }),
    ).toBe(0);
    expect(hereOtherIo.getOut()).toBe("No loom runs found.\n");

    const statusIo = createIoCapture();
    expect(
      await runCli(["status", runId], {
        cwd: outside,
        stdout: statusIo.stdout,
        stderr: statusIo.stderr,
      }),
    ).toBe(0);
    const statusOut = statusIo.getOut();
    expect(statusOut).toContain(`Repo:      ${repoCurrent}`);
    expect(statusOut).not.toMatch(/^Repos:/m);
    expect(statusOut).toMatch(
      /^TASK\s+STATUS\s+ATTEMPTS\s+COMMIT\s+TITLE \/ ERROR$/m,
    );
    expect(statusOut).toContain("Legacy task");

    const statusJsonIo = createIoCapture();
    expect(
      await runCli(["status", runId, "--json"], {
        cwd: outside,
        stdout: statusJsonIo.stdout,
        stderr: statusJsonIo.stderr,
      }),
    ).toBe(0);
    const statusJson = JSON.parse(statusJsonIo.getOut()) as Record<string, unknown>;
    expect(statusJson.run_id).toBe(runId);
    expect(statusJson.repo_root).toBe(repoCurrent);
    expect("repos" in statusJson).toBe(false);
  });
});

describe("multi-repo loom list and loom status", () => {
  async function planMultiRepoRun(): Promise<{
    runId: string;
    startedAt: string;
    apiRepo: string;
    webRepo: string;
    expectedRepos: ReposMap;
  }> {
    const apiRepo = await createTempGitRepo("main");
    const webRepo = await createTempGitRepo("develop");
    const elsewhere = createTempDir("loom-multi-elsewhere-");
    const adapters = createMockPlannerAdapter(() =>
      plannerResult([
        { id: "t1", title: "API task", repo: "api" },
        { id: "t2", title: "Web task", repo: "web" },
      ]),
    );
    const io = createIoCapture();
    const code = await runCli(
      [
        "plan",
        "Multi display plan",
        "--repo",
        `api=${apiRepo}`,
        "--repo",
        `web=${webRepo}`,
      ],
      {
        cwd: elsewhere,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );
    expect(code).toBe(0);

    const runId = extractRunId(io.getOut());
    const state = readStateFile(join(runsDir, runId, "state.json"));
    const featureBranch = `feat/${runId}`;
    return {
      runId,
      startedAt: state.started_at,
      apiRepo,
      webRepo,
      expectedRepos: {
        api: {
          path: apiRepo,
          base_branch: "main",
          feature_branch: featureBranch,
        },
        web: {
          path: webRepo,
          base_branch: "develop",
          feature_branch: featureBranch,
        },
      },
    };
  }

  test("loom list shows repo aliases, --json includes repos, and --here matches any repo in repos", async () => {
    const { runId, startedAt, apiRepo, webRepo, expectedRepos } =
      await planMultiRepoRun();
    const unrelatedRepo = await createTempGitRepo("main");
    const outside = createTempDir("loom-multi-outside-");

    const listIo = createIoCapture();
    expect(
      await runCli(["list"], {
        cwd: outside,
        stdout: listIo.stdout,
        stderr: listIo.stderr,
      }),
    ).toBe(0);
    const listLines = listIo.getOut().trimEnd().split("\n");
    expect(splitTableRow(listLines[0]!)).toEqual([
      "RUN ID",
      "REPO",
      "STATUS",
      "STARTED",
    ]);
    expect(splitTableRow(listLines[2]!)).toEqual([
      runId,
      "api,web",
      "awaiting_approval",
      startedAt,
    ]);

    const listJsonIo = createIoCapture();
    expect(
      await runCli(["list", "--json"], {
        cwd: outside,
        stdout: listJsonIo.stdout,
        stderr: listJsonIo.stderr,
      }),
    ).toBe(0);
    const listed = JSON.parse(listJsonIo.getOut()) as RunSummary[];
    expect(listed).toHaveLength(1);
    expect(listed[0]).toEqual({
      run_id: runId,
      repo: "api,web",
      status: "awaiting_approval",
      started_at: startedAt,
      repos: expectedRepos,
    });

    for (const matchingCwd of [apiRepo, webRepo]) {
      const io = createIoCapture();
      expect(
        await runCli(["list", "--here"], {
          cwd: matchingCwd,
          stdout: io.stdout,
          stderr: io.stderr,
        }),
      ).toBe(0);
      expect(io.getOut()).toContain(runId);
      expect(io.getOut()).toContain("api,web");
    }

    const unrelatedIo = createIoCapture();
    expect(
      await runCli(["list", "--here"], {
        cwd: unrelatedRepo,
        stdout: unrelatedIo.stdout,
        stderr: unrelatedIo.stderr,
      }),
    ).toBe(0);
    expect(unrelatedIo.getOut()).toBe("No loom runs found.\n");
    expect(unrelatedIo.getOut()).not.toContain(runId);
  });

  test("loom status renders all repos, an aligned REPO column, and repos in --json", async () => {
    const { runId, apiRepo, webRepo, expectedRepos } = await planMultiRepoRun();
    const outside = createTempDir("loom-multi-outside-");

    const statusIo = createIoCapture();
    const statusCode = await runCli(["status", runId], {
      cwd: outside,
      stdout: statusIo.stdout,
      stderr: statusIo.stderr,
    });
    expect(statusCode).toBe(0);
    const statusOut = statusIo.getOut();

    expect(statusOut).toContain("Repos:");
    expect(statusOut).toContain(
      `  api: ${apiRepo} (main -> feat/${runId})`,
    );
    expect(statusOut).toContain(
      `  web: ${webRepo} (develop -> feat/${runId})`,
    );
    expect(statusOut).not.toMatch(/^Repo:/m);

    const lines = statusOut.trimEnd().split("\n");
    const headerIndex = lines.findIndex((line) => /^TASK\s/.test(line));
    expect(headerIndex).toBeGreaterThanOrEqual(0);
    const header = lines[headerIndex]!;
    expect(header).toMatch(
      /^TASK\s+REPO\s+STATUS\s+ATTEMPTS\s+COMMIT\s+TITLE \/ ERROR$/,
    );

    const columnHeaders = [
      "TASK",
      "REPO",
      "STATUS",
      "ATTEMPTS",
      "COMMIT",
      "TITLE / ERROR",
    ];
    const columnStarts = columnHeaders.map((column) => header.indexOf(column));
    expect(columnStarts.every((start) => start >= 0)).toBe(true);
    for (let i = 1; i < columnStarts.length; i++) {
      expect(columnStarts[i]).toBeGreaterThan(columnStarts[i - 1]!);
    }

    const rowCells = (line: string): string[] =>
      columnStarts.map((start, i) => {
        const end =
          i + 1 < columnStarts.length ? columnStarts[i + 1] : undefined;
        return line.slice(start, end).trim();
      });

    const dataLines = lines.slice(headerIndex + 1);
    const t1Line = dataLines.find((line) => line.startsWith("t1"));
    const t2Line = dataLines.find((line) => line.startsWith("t2"));
    expect(t1Line).toBeDefined();
    expect(t2Line).toBeDefined();
    const repoColumnStart = columnStarts[1]!;
    expect(t1Line!.slice(repoColumnStart, repoColumnStart + 3)).toBe("api");
    expect(t2Line!.slice(repoColumnStart, repoColumnStart + 3)).toBe("web");
    expect(rowCells(t1Line!)).toEqual([
      "t1",
      "api",
      "pending",
      "0",
      "-",
      "API task",
    ]);
    expect(rowCells(t2Line!)).toEqual([
      "t2",
      "web",
      "pending",
      "0",
      "-",
      "Web task",
    ]);

    const statusJsonIo = createIoCapture();
    expect(
      await runCli(["status", runId, "--json"], {
        cwd: outside,
        stdout: statusJsonIo.stdout,
        stderr: statusJsonIo.stderr,
      }),
    ).toBe(0);
    const statusJson = JSON.parse(statusJsonIo.getOut()) as {
      run_id: string;
      repo_root?: string;
      repos?: ReposMap;
      tasks: Record<string, unknown>;
    };
    expect(statusJson.run_id).toBe(runId);
    expect(statusJson.repo_root).toBeUndefined();
    expect(statusJson.repos).toEqual(expectedRepos);
    expect(Object.keys(statusJson.tasks)).toEqual(["t1", "t2"]);
  });
});
