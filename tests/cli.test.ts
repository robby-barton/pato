import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import patoExtension, {
  executePatoCommand,
  PATO_SUBCOMMANDS,
  type PiCommandContext,
  type PiExtensionAPI,
  splitShellArgs,
} from "../extensions/pi/index.ts";
import pkg from "../package.json" with { type: "json" };
import {
  computeShortIdForRun,
  computeShortIdsForRunsDir,
  findMostRecentRunId,
  formatStatusTable,
  getUsageText,
  isPidAlive,
  parseCliArgs,
  persistMergeMetadata,
  resolveRunIdInDir,
  runCli,
  type SpawnDaemonOptions,
  type SpawnPlannerOptions,
  slugify,
} from "../src/cli.ts";
import {
  AdapterRegistry,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
} from "../src/engine/adapters/index.ts";
import { branchExists, createWorktree, ensureFeatureBranch, runGit } from "../src/engine/git.ts";
import { defaultPrCommandRunner, type PrCommandRunner } from "../src/engine/pr.ts";
import { computeRunHash, formatShortIds } from "../src/engine/run-id.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import {
  type RunStatus,
  type StateFile,
  type StateFileInput,
  StateFileSchema,
  type TasksFile,
  type ThinkingLevel,
} from "../src/schemas.ts";
import * as selfSpawn from "../src/utils/self-spawn.ts";
import { formatVersionString } from "../src/version.ts";

const tempDirs: string[] = [];
const originalPatoRunsDir = process.env.PATO_RUNS_DIR;
const originalPatoGlobalConfig = process.env.PATO_GLOBAL_CONFIG;
const originalPatoGatesConfig = process.env.PATO_GATES_CONFIG;
let runsDir = "";

/**
 * Extracts the canonical full run ID from `pato plan` output, which prints
 * `Run ID: <short-id> (<run-id>)`.
 */
function extractPlanRunId(output: string): string {
  const match = output.match(/Run ID:\s+[0-9a-f]{7,}\s+\((\S+)\)/);
  if (!match?.[1]) {
    throw new Error(`Expected "Run ID: <short-id> (<run-id>)" in output, got:\n${output}`);
  }
  return match[1];
}

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createTempGitRepo(): Promise<string> {
  const repoDir = createTempDir("pato-cli-repo-");
  await runGit(["init", "-b", "main"], repoDir);
  await runGit(["config", "user.email", "pato-test@example.com"], repoDir);
  await runGit(["config", "user.name", "Pato Test"], repoDir);
  writeFileSync(join(repoDir, "README.md"), "# Test Repo\n", "utf-8");
  await runGit(["add", "-A"], repoDir);
  await runGit(["commit", "-m", "initial commit"], repoDir);
  // Git reports canonical paths (resolving symlinks such as /var -> /private/var on macOS).
  return realpathSync(repoDir);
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

beforeEach(() => {
  runsDir = createTempDir("pato-cli-runs-");
  process.env.PATO_RUNS_DIR = runsDir;
  // Keep the developer's own global config (e.g. auto_approve) out of these tests.
  process.env.PATO_GLOBAL_CONFIG = join(runsDir, "config.yaml");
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

describe("CLI helpers", () => {
  test("parseCliArgs parses positionals, flags, and numeric overrides", () => {
    const parsed = parseCliArgs([
      "plan",
      "Add OAuth",
      "--base",
      "develop",
      "--max-agents",
      "6",
      "--max-gates=2",
      "--foreground",
    ]);
    expect(parsed.positionals).toEqual(["plan", "Add OAuth"]);
    expect(parsed.flags.get("--base")).toBe("develop");
    expect(parsed.flags.get("--foreground")).toBe(true);
    expect(parsed.cliOverrides).toEqual({ maxAgents: 6, maxGates: 2 });
  });

  test("parseCliArgs rejects invalid numeric flag values", () => {
    expect(() => parseCliArgs(["approve", "r1", "--max-agents", "0"])).toThrow(/--max-agents/);
    expect(() => parseCliArgs(["approve", "r1", "--max-gates", "abc"])).toThrow(/--max-gates/);
  });

  test("slugify creates clean URL-safe slugs", () => {
    expect(slugify("# Add OAuth 2.0 Login!\nDetails...")).toBe("add-oauth-2-0-login");
    expect(slugify("   ")).toBe("run");
  });

  test("parseCliArgs parses --thinking <level> and --thinking=<level> into cliOverrides", () => {
    const spaced = parseCliArgs(["plan", "Add OAuth", "--thinking", "high"]);
    expect(spaced.positionals).toEqual(["plan", "Add OAuth"]);
    expect(spaced.cliOverrides).toEqual({ thinking: "high" });

    expect(parseCliArgs(["plan", "Add OAuth", "--thinking=xhigh"]).cliOverrides).toEqual({
      thinking: "xhigh",
    });
    expect(parseCliArgs(["plan", "Add OAuth"]).cliOverrides.thinking).toBeUndefined();
  });

  test("parseCliArgs accepts every supported --thinking level", () => {
    const levels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    for (const level of levels) {
      expect(parseCliArgs(["replan", "r1", "--thinking", level]).cliOverrides.thinking).toBe(level);
    }
  });

  test("parseCliArgs rejects invalid --thinking values and lists valid levels", () => {
    expect(() => parseCliArgs(["plan", "x", "--thinking", "extreme"])).toThrow(
      '--thinking must be one of off, minimal, low, medium, high, xhigh, max, got "extreme"',
    );
    expect(() => parseCliArgs(["plan", "x", "--thinking=HIGH"])).toThrow(/--thinking/);
    expect(() => parseCliArgs(["plan", "x", "--thinking="])).toThrow(/--thinking/);
  });

  test("parseCliArgs reports a missing --thinking value", () => {
    expect(() => parseCliArgs(["plan", "x", "--thinking", "--foreground"])).toThrow(
      /Missing value for flag --thinking/,
    );
  });

  test("getUsageText documents --thinking <level> under Global Options", () => {
    const usage = getUsageText();
    const globalOptionsIdx = usage.indexOf("Global Options:");
    const thinkingIdx = usage.indexOf("--thinking <level>");
    expect(globalOptionsIdx).toBeGreaterThan(-1);
    expect(thinkingIdx).toBeGreaterThan(globalOptionsIdx);
    expect(usage).toContain("off|minimal|low|medium|high|xhigh|max");
  });
});

describe("CLI version reporting", () => {
  /** Runs pato from an empty non-git directory with no config file or runs directory. */
  async function runOutsideRepo(args: string[]) {
    const cwd = createTempDir("pato-cli-version-");
    const io = createIoCapture();
    const code = await runCli(args, {
      cwd,
      runsDir: join(cwd, "runs"),
      globalConfigPath: join(cwd, "config.yaml"),
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(readdirSync(cwd)).toEqual([]);
    return { code, out: io.getOut(), err: io.getErr() };
  }

  test.each([[["-v"]], [["--version"]], [["version"]]])(
    "pato %j prints the version",
    async (args) => {
      expect(await runOutsideRepo(args)).toEqual({
        code: 0,
        out: `${formatVersionString()}\n`,
        err: "",
      });
    },
  );

  test.each([[["version", "--json"]], [["--version", "--json"]], [["-v", "--json"]]])(
    "pato %j prints build info as JSON",
    async (args) => {
      const res = await runOutsideRepo(args);

      expect(res.code).toBe(0);
      expect(res.err).toBe("");
      expect(JSON.parse(res.out)).toEqual({
        version: pkg.version,
        channel: "dev",
        commit: "dev",
        buildDate: null,
      });
    },
  );

  test("pato version rejects positional arguments", async () => {
    const res = await runOutsideRepo(["version", "extra"]);

    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain('Unexpected argument "extra"');
  });

  test("pato logs <id> -v runs logs rather than printing the version", async () => {
    const res = await runOutsideRepo(["logs", "missing-run", "-v"]);

    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain("missing-run");
  });
});

describe("CLI --thinking role propagation", () => {
  const plannerTasksJson = JSON.stringify({
    run_id: "ignored",
    base_branch: "main",
    feature_branch: "feat/ignored",
    tasks: [
      {
        id: "t1",
        title: "Write thinking file",
        depends_on: [],
        files: ["src/thinking.txt"],
        instructions: "Write thinking.txt",
        acceptance_criteria: ["src/thinking.txt exists"],
      },
    ],
  });

  // Records the thinking level the planner adapter receives on every planner call.
  function createThinkingRecorder(seen: Array<ThinkingLevel | undefined>): AdapterRegistry {
    return createMockPlannerAdapter((opts) => {
      if (opts.systemPrompt.includes("senior software architect")) {
        seen.push(opts.thinking);
        return {
          rawOutput: `\`\`\`json\n${plannerTasksJson}\n\`\`\``,
          exitCode: 0,
          timedOut: false,
        };
      }
      throw new Error("unexpected role invocation");
    });
  }

  function writeGlobalConfig(lines: string[]): string {
    const worktreeRoot = createTempDir("pato-cli-thinking-wt-");
    const globalConfigPath = join(createTempDir("pato-cli-thinking-cfg-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`, ...lines].join("\n"),
      "utf-8",
    );
    return globalConfigPath;
  }

  test("plan --foreground prints a 7-char short ID that resolves back to the run", async () => {
    const repoRoot = await createTempGitRepo();
    const globalConfigPath = writeGlobalConfig([]);
    const adapters = createThinkingRecorder([]);

    const planIo = createIoCapture();
    const planCode = await runCli(["plan", "Short id plan", "--base", "main", "--foreground"], {
      cwd: repoRoot,
      globalConfigPath,
      adapters,
      stdout: planIo.stdout,
      stderr: planIo.stderr,
    });
    expect(planCode).toBe(0);

    const runId = extractPlanRunId(planIo.getOut());
    const shortId = computeRunHash(runId).slice(0, 7);
    expect(planIo.getOut()).toContain(`\nRun ID: ${shortId} (${runId})\n`);
    expect(planIo.getOut()).toContain(
      `Status: awaiting_approval (run \`pato approve ${shortId}\` to start)`,
    );

    const statusIo = createIoCapture();
    const statusCode = await runCli(["status", shortId, "--json"], {
      cwd: repoRoot,
      globalConfigPath,
      stdout: statusIo.stdout,
      stderr: statusIo.stderr,
    });
    expect(statusCode).toBe(0);
    expect((JSON.parse(statusIo.getOut()) as { run_id: string }).run_id).toBe(runId);
  });

  test("plan --foreground and replan pass the configured planner thinking level", async () => {
    const repoRoot = await createTempGitRepo();
    const globalConfigPath = writeGlobalConfig(["roles:", "  planner:", "    thinking: medium"]);
    const seen: Array<ThinkingLevel | undefined> = [];
    const adapters = createThinkingRecorder(seen);

    const planIo = createIoCapture();
    const planCode = await runCli(["plan", "Thinking plan", "--base", "main", "--foreground"], {
      cwd: repoRoot,
      globalConfigPath,
      adapters,
      stdout: planIo.stdout,
      stderr: planIo.stderr,
    });
    expect(planCode).toBe(0);
    expect(seen).toEqual(["medium"]);
    const runId = extractPlanRunId(planIo.getOut());

    const replanIo = createIoCapture();
    const replanCode = await runCli(["replan", runId, "Keep it simple"], {
      cwd: repoRoot,
      globalConfigPath,
      adapters,
      stdout: replanIo.stdout,
      stderr: replanIo.stderr,
    });
    expect(replanCode).toBe(0);
    expect(seen).toEqual(["medium", "medium"]);
  });

  test("plan --foreground and replan leave thinking undefined when not configured", async () => {
    const repoRoot = await createTempGitRepo();
    const globalConfigPath = writeGlobalConfig([]);
    const seen: Array<ThinkingLevel | undefined> = [];
    const adapters = createThinkingRecorder(seen);

    const planIo = createIoCapture();
    const planCode = await runCli(
      ["plan", "Default thinking plan", "--base", "main", "--foreground"],
      {
        cwd: repoRoot,
        globalConfigPath,
        adapters,
        stdout: planIo.stdout,
        stderr: planIo.stderr,
      },
    );
    expect(planCode).toBe(0);
    const runId = extractPlanRunId(planIo.getOut());

    const replanCode = await runCli(["replan", runId, "Keep it simple"], {
      cwd: repoRoot,
      globalConfigPath,
      adapters,
      stdout: createIoCapture().stdout,
      stderr: createIoCapture().stderr,
    });
    expect(replanCode).toBe(0);
    expect(seen).toEqual([undefined, undefined]);
  });

  test("--thinking overrides the configured planner level for plan --foreground and replan", async () => {
    const repoRoot = await createTempGitRepo();
    const globalConfigPath = writeGlobalConfig(["roles:", "  planner:", "    thinking: medium"]);
    const seen: Array<ThinkingLevel | undefined> = [];
    const adapters = createThinkingRecorder(seen);

    const planIo = createIoCapture();
    const planCode = await runCli(
      ["plan", "Override thinking plan", "--base", "main", "--foreground", "--thinking", "high"],
      {
        cwd: repoRoot,
        globalConfigPath,
        adapters,
        stdout: planIo.stdout,
        stderr: planIo.stderr,
      },
    );
    expect(planCode).toBe(0);
    const runId = extractPlanRunId(planIo.getOut());

    const replanCode = await runCli(["replan", runId, "Keep it simple", "--thinking=xhigh"], {
      cwd: repoRoot,
      globalConfigPath,
      adapters,
      stdout: createIoCapture().stdout,
      stderr: createIoCapture().stderr,
    });
    expect(replanCode).toBe(0);
    expect(seen).toEqual(["high", "xhigh"]);
  });

  test("plan forwards --thinking to spawnPlanner and approve forwards it to spawnDaemon", async () => {
    const repoRoot = await createTempGitRepo();
    const globalConfigPath = writeGlobalConfig([]);

    let plannerOpts: SpawnPlannerOptions | undefined;
    const planIo = createIoCapture();
    const planCode = await runCli(
      ["plan", "Detached thinking plan", "--base", "main", "--thinking", "high"],
      {
        cwd: repoRoot,
        globalConfigPath,
        stdout: planIo.stdout,
        stderr: planIo.stderr,
        spawnPlanner: (opts) => {
          plannerOpts = opts;
          return 313131;
        },
      },
    );
    expect(planCode).toBe(0);
    expect(plannerOpts?.cliOverrides.thinking).toBe("high");
    const runId = extractPlanRunId(planIo.getOut());

    // Seed an awaiting_approval run so approve reaches the daemon spawn.
    const runDir = join(runsDir, runId);
    writeFileSync(
      join(runDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: `feat/${runId}`,
          repo_root: repoRoot,
          tasks: [
            {
              id: "t1",
              title: "Approve thinking task",
              depends_on: [],
              files: ["src/approve.txt"],
              instructions: "Write approve.txt",
              acceptance_criteria: [],
            },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "awaiting_approval",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {
        t1: {
          status: "pending",
          attempts: 0,
          investigated: false,
          worktree: null,
          commit_sha: null,
          last_error: null,
        },
      },
    });

    let daemonOpts: SpawnDaemonOptions | undefined;
    const approveIo = createIoCapture();
    const approveCode = await runCli(["approve", runId, "--thinking", "low"], {
      cwd: repoRoot,
      globalConfigPath,
      stdout: approveIo.stdout,
      stderr: approveIo.stderr,
      spawnDaemon: (opts) => {
        daemonOpts = opts;
        return 323232;
      },
    });
    expect(approveCode).toBe(0);
    expect(daemonOpts?.cliOverrides.thinking).toBe("low");
  });
});

describe("pato plan auto-approval", () => {
  async function setup(
    options: { globalAutoApprove?: boolean; plannerExitCode?: number; onPlan?: () => void } = {},
  ) {
    const repoRoot = await createTempGitRepo();
    const globalConfigPath = join(createTempDir("pato-cli-cfg-auto-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      [
        "engine:",
        `  worktree_root: "${createTempDir("pato-cli-wt-auto-")}"`,
        ...(options.globalAutoApprove ? ["  auto_approve: true"] : []),
      ].join("\n"),
      "utf-8",
    );

    let builderCalls = 0;
    const adapters = createMockPlannerAdapter(async (opts) => {
      if (opts.systemPrompt.includes("senior software architect")) {
        options.onPlan?.();
        const tasksFile: TasksFile = {
          run_id: "ignored",
          base_branch: "main",
          feature_branch: "feat/ignored",
          tasks: [
            {
              id: "t1",
              title: "Create hello file",
              depends_on: [],
              files: ["hello.txt"],
              instructions: "Write hello.txt",
              acceptance_criteria: ["hello.txt exists"],
            },
          ],
        };
        return {
          rawOutput: JSON.stringify(tasksFile),
          exitCode: options.plannerExitCode ?? 0,
          timedOut: false,
        };
      }
      if (opts.systemPrompt.includes("senior software engineer")) {
        builderCalls++;
        writeFileSync(join(opts.cwd, "hello.txt"), "hello\n", "utf-8");
        return { rawOutput: "done", exitCode: 0, timedOut: false };
      }
      return {
        rawOutput: JSON.stringify({ approved: true, issues: [] }),
        exitCode: 0,
        timedOut: false,
      };
    });

    const plan = async (...extraArgs: string[]) => {
      const io = createIoCapture();
      const code = await runCli(["plan", "Add hello file", "--foreground", ...extraArgs], {
        cwd: repoRoot,
        globalConfigPath,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      return { code, out: io.getOut(), err: io.getErr() };
    };
    return { plan, builderCalls: () => builderCalls };
  }

  test("parseCliArgs maps the auto-approve flags and rejects both together", () => {
    expect(parseCliArgs(["plan", "x", "--auto-approve"]).cliOverrides.autoApprove).toBe(true);
    expect(parseCliArgs(["plan", "x", "--no-auto-approve"]).cliOverrides.autoApprove).toBe(false);
    expect(parseCliArgs(["plan", "x"]).cliOverrides.autoApprove).toBeUndefined();
    expect(() => parseCliArgs(["plan", "x", "--auto-approve", "--no-auto-approve"])).toThrow(
      "--auto-approve and --no-auto-approve are mutually exclusive",
    );
  });

  test.each([
    { name: "--auto-approve", globalAutoApprove: false, args: ["--auto-approve"] },
    { name: "global engine.auto_approve", globalAutoApprove: true, args: [] },
  ])("$name executes the run in the foreground", async ({ globalAutoApprove, args }) => {
    const { plan, builderCalls } = await setup({ globalAutoApprove });

    const { code, out } = await plan(...args);

    expect(code).toBe(0);
    const runId = extractPlanRunId(out);
    expect(out).toContain(`# Pato Plan: ${runId}`);
    expect(out).toContain("Status: auto-approved; executing in the foreground");
    expect(out).toContain(`Run "${runId}" finished with status: completed`);
    expect(out).not.toContain("Status: awaiting_approval");
    expect(builderCalls()).toBe(1);
    const state = readStateFile(join(runsDir, runId, "state.json"));
    expect(state.status).toBe("completed");
    expect(state.tasks.t1?.status).toBe("merged");
  });

  test("--no-auto-approve overrides global engine.auto_approve", async () => {
    const { plan, builderCalls } = await setup({ globalAutoApprove: true });

    const { code, out } = await plan("--no-auto-approve");

    expect(code).toBe(0);
    expect(out).toContain("Status: awaiting_approval (run `pato approve ");
    expect(builderCalls()).toBe(0);
    const runId = extractPlanRunId(out);
    expect(readStateFile(join(runsDir, runId, "state.json")).status).toBe("awaiting_approval");
  });

  test("a failed plan is never approved", async () => {
    const { plan, builderCalls } = await setup({ plannerExitCode: 2 });

    const { code, out, err } = await plan("--auto-approve");

    expect(code).toBe(1);
    expect(err).toContain("Planner failed with exit code 2");
    expect(out).not.toContain("auto-approved");
    expect(builderCalls()).toBe(0);
  });

  test("a plan interrupted during planning is never approved", async () => {
    const { plan, builderCalls } = await setup({ onPlan: () => process.emit("SIGINT") });

    const { code, out } = await plan("--auto-approve");

    expect(code).toBe(130);
    expect(out).not.toContain("auto-approved");
    expect(builderCalls()).toBe(0);
  });
});

describe("CLI plan, replan, status, resume, abort", () => {
  test("plan -> replan -> status -> approve (--foreground) end-to-end with mock adapter", async () => {
    const repoRoot = await createTempGitRepo();
    const worktreeRoot = createTempDir("pato-cli-wt-");
    const globalConfigPath = join(createTempDir("pato-cli-cfg-"), "config.yaml");

    writeFileSync(
      globalConfigPath,
      [
        "engine:",
        `  worktree_root: "${worktreeRoot}"`,
        "  max_concurrent_agents: 2",
        "  max_concurrent_gates: 2",
      ].join("\n"),
      "utf-8",
    );

    const gatesDir = join(repoRoot, ".pato");
    mkdirSync(gatesDir, { recursive: true });
    writeFileSync(
      join(gatesDir, "gates.yaml"),
      ["gates:", '  "src/**":', '    - "test -f src/hello.txt"'].join("\n"),
      "utf-8",
    );

    let callStage = 0;
    const adapters = createMockPlannerAdapter(async (opts) => {
      callStage++;
      if (opts.systemPrompt.includes("senior software architect")) {
        // First call: plan; second call: replan
        const isReplan = opts.prompt.includes("User Feedback");
        const tasksFile: TasksFile = {
          run_id: "ignored-will-be-normalized",
          base_branch: "main",
          feature_branch: "feat/ignored",
          tasks: isReplan
            ? [
                {
                  id: "t1",
                  title: "Create hello file (replanned)",
                  depends_on: [],
                  files: ["src/hello.txt"],
                  instructions: "Write hello.txt",
                  acceptance_criteria: ["src/hello.txt exists"],
                },
              ]
            : [
                {
                  id: "t1",
                  title: "Create hello file",
                  depends_on: [],
                  files: ["src/hello.txt"],
                  instructions: "Write hello.txt",
                  acceptance_criteria: ["src/hello.txt exists"],
                },
                {
                  id: "t2",
                  title: "Update hello file",
                  depends_on: [],
                  files: ["src/hello.txt"],
                  instructions: "Update hello.txt",
                  acceptance_criteria: ["src/hello.txt updated"],
                },
              ],
        };
        return {
          rawOutput: `\`\`\`json\n${JSON.stringify(tasksFile)}\n\`\`\``,
          exitCode: 0,
          timedOut: false,
        };
      }

      if (opts.systemPrompt.includes("senior software engineer")) {
        mkdirSync(join(opts.cwd, "src"), { recursive: true });
        writeFileSync(join(opts.cwd, "src", "hello.txt"), "hello world\n", "utf-8");
        return { rawOutput: "done", exitCode: 0, timedOut: false };
      }

      if (opts.systemPrompt.includes("code reviewer")) {
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      }

      throw new Error(`Unexpected role call #${callStage}`);
    });

    // 1. plan
    const planIo = createIoCapture();
    const planCode = await runCli(["plan", "Add hello file", "--base", "main", "--foreground"], {
      cwd: repoRoot,
      globalConfigPath,
      adapters,
      stdout: planIo.stdout,
      stderr: planIo.stderr,
    });
    expect(planCode).toBe(0);
    const runId = extractPlanRunId(planIo.getOut());

    const runDir = join(runsDir, runId);
    expect(existsSync(join(runDir, "spec.md"))).toBe(true);
    expect(existsSync(join(runDir, "tasks.json"))).toBe(true);
    expect(existsSync(join(runDir, "plan.md"))).toBe(true);
    expect(existsSync(join(runDir, "state.json"))).toBe(true);

    // Overlapping files in t1 and t2 should have been auto-serialized
    const plannedTasks = JSON.parse(readFileSync(join(runDir, "tasks.json"), "utf-8")) as TasksFile;
    expect(plannedTasks.tasks[1]!.depends_on).toEqual(["t1"]);
    expect(plannedTasks.repo_root).toBe(repoRoot);
    const plannedState = readStateFile(join(runDir, "state.json"));
    expect(plannedState.status).toBe("awaiting_approval");
    expect(plannedState.repo_root).toBe(repoRoot);

    // .pato/gates.yaml stays repo-local and no repo-local runs directory is created
    expect(existsSync(join(repoRoot, ".pato", "gates.yaml"))).toBe(true);
    expect(existsSync(join(repoRoot, ".pato", "runs"))).toBe(false);

    // 2. replan
    const replanIo = createIoCapture();
    const replanCode = await runCli(["replan", runId, "Merge t1 and t2 into a single task"], {
      cwd: repoRoot,
      globalConfigPath,
      adapters,
      stdout: replanIo.stdout,
      stderr: replanIo.stderr,
    });
    expect(replanCode).toBe(0);
    const replannedTasks = JSON.parse(
      readFileSync(join(runDir, "tasks.json"), "utf-8"),
    ) as TasksFile;
    expect(replannedTasks.tasks).toHaveLength(1);
    expect(replannedTasks.tasks[0]!.title).toBe("Create hello file (replanned)");
    expect(replannedTasks.repo_root).toBe(repoRoot);
    expect(readStateFile(join(runDir, "state.json")).repo_root).toBe(repoRoot);

    // 3. status (default most-recent run + --json)
    const statusJsonIo = createIoCapture();
    const statusJsonCode = await runCli(["status", "--json"], {
      cwd: repoRoot,
      stdout: statusJsonIo.stdout,
      stderr: statusJsonIo.stderr,
    });
    expect(statusJsonCode).toBe(0);
    const statusPayload = JSON.parse(statusJsonIo.getOut()) as StateFile & {
      pid_alive: boolean;
    };
    expect(statusPayload.run_id).toBe(runId);
    expect(statusPayload.status).toBe("awaiting_approval");
    expect(statusPayload.pid_alive).toBe(false);

    // 4. approve --foreground
    const approveIo = createIoCapture();
    const approveCode = await runCli(["approve", runId, "--foreground"], {
      cwd: repoRoot,
      globalConfigPath,
      adapters,
      stdout: approveIo.stdout,
      stderr: approveIo.stderr,
    });
    expect(approveCode).toBe(0);
    expect(await branchExists(repoRoot, `feat/${runId}`)).toBe(true);

    const finalState = readStateFile(join(runDir, "state.json"));
    expect(finalState.status).toBe("completed");
    expect(finalState.pid).toBeNull();
    expect(finalState.tasks.t1?.status).toBe("merged");
    expect(finalState.tasks.t1?.commit_sha).toBeTruthy();

    // 5. replan should fail once no longer awaiting_approval
    const badReplanIo = createIoCapture();
    const badReplanCode = await runCli(["replan", runId, "Too late"], {
      cwd: repoRoot,
      globalConfigPath,
      adapters,
      stdout: badReplanIo.stdout,
      stderr: badReplanIo.stderr,
    });
    expect(badReplanCode).toBe(1);
    expect(badReplanIo.getErr()).toContain("awaiting_approval");
  });

  test("approve detaches _daemon, writes PID to state.json, and exits immediately", async () => {
    const repoRoot = await createTempGitRepo();
    const worktreeRoot = createTempDir("pato-cli-wt-detached-");
    const globalConfigPath = join(createTempDir("pato-cli-cfg-detached-"), "config.yaml");

    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`].join("\n"),
      "utf-8",
    );

    const runId = "20261227-120000-detached-empty";
    const runDir = join(runsDir, runId);
    mkdirSync(join(runDir, "logs"), { recursive: true });

    // Empty tasks list so real detached `_daemon` finishes cleanly without invoking `pi`
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [],
    };
    const initialState: StateFileInput = {
      run_id: runId,
      repo_root: repoRoot,
      status: "awaiting_approval",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {},
    };
    writeFileSync(join(runDir, "spec.md"), "Empty run\n", "utf-8");
    writeFileSync(join(runDir, "tasks.json"), JSON.stringify(tasksFile, null, 2), "utf-8");
    writeStateAtomic(join(runDir, "state.json"), initialState);

    const io = createIoCapture();
    const code = await runCli(["approve", runId], {
      cwd: repoRoot,
      globalConfigPath,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getOut()).toContain("Daemon started (pid ");
    expect(await branchExists(repoRoot, `feat/${runId}`)).toBe(true);

    // Wait briefly for the detached daemon to complete and clear pid
    const deadline = Date.now() + 5_000;
    let finalState = readStateFile(join(runDir, "state.json"));
    while (finalState.status === "running" && Date.now() < deadline) {
      await Bun.sleep(50);
      finalState = readStateFile(join(runDir, "state.json"));
    }

    expect(finalState.status).toBe("completed");
    expect(finalState.pid).toBeNull();
    expect(finalState.repo_root).toBe(repoRoot);
    expect(
      (JSON.parse(readFileSync(join(runDir, "tasks.json"), "utf-8")) as TasksFile).repo_root,
    ).toBe(repoRoot);
    expect(existsSync(join(runDir, "logs", "daemon.log"))).toBe(true);
    const daemonLog = readFileSync(join(runDir, "logs", "daemon.log"), "utf-8");
    expect(daemonLog).toContain(`Daemon started for run "${runId}"`);
    expect(daemonLog).toContain("with status: completed");
  });

  test("status accurately distinguishes live vs exited daemon PIDs", async () => {
    const repoRoot = await createTempGitRepo();
    const runId = "20261227-130000-pid-check";
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });

    // Spawn a short-lived background process to get a real live PID, then terminate it
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
    });
    const livePid = sleeper.pid!;

    try {
      const state: StateFileInput = {
        run_id: runId,
        repo_root: repoRoot,
        status: "running",
        pid: livePid,
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        tasks: {
          t1: {
            status: "running",
            attempts: 1,
            investigated: false,
            worktree: null,
            commit_sha: null,
            last_error: null,
          },
        },
      };
      writeStateAtomic(join(runDir, "state.json"), state);

      const liveIo = createIoCapture();
      expect(await runCli(["status", runId], { cwd: repoRoot, stdout: liveIo.stdout })).toBe(0);
      expect(liveIo.getOut()).toContain(`alive (pid ${livePid})`);

      // Kill process and wait for exit
      sleeper.kill("SIGKILL");
      await new Promise<void>((resolve) => sleeper.once("exit", () => resolve()));

      expect(isPidAlive(livePid)).toBe(false);

      const deadIo = createIoCapture();
      expect(await runCli(["status", runId], { cwd: repoRoot, stdout: deadIo.stdout })).toBe(0);
      expect(deadIo.getOut()).toContain(`exited (stale pid ${livePid})`);
    } finally {
      try {
        sleeper.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  });

  test("resume resets stale active tasks to pending while preserving merged tasks", async () => {
    const repoRoot = await createTempGitRepo();
    const runId = "20261227-140000-resume-test";
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });

    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Already merged",
          depends_on: [],
          files: ["a.txt"],
          instructions: "a",
          acceptance_criteria: [],
        },
        {
          id: "t2",
          title: "Was running when crashed",
          depends_on: ["t1"],
          files: ["b.txt"],
          instructions: "b",
          acceptance_criteria: [],
        },
        {
          id: "t3",
          title: "Was verifying when crashed",
          depends_on: [],
          files: ["c.txt"],
          instructions: "c",
          acceptance_criteria: [],
        },
      ],
    };

    const crashedState: StateFileInput = {
      run_id: runId,
      repo_root: repoRoot,
      status: "running",
      pid: 999999, // non-existent PID
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {
        t1: {
          status: "merged",
          attempts: 1,
          investigated: false,
          worktree: null,
          commit_sha: "abc1234",
          last_error: null,
        },
        t2: {
          status: "running",
          attempts: 1,
          investigated: false,
          worktree: "/tmp/stale-wt",
          commit_sha: null,
          last_error: null,
        },
        t3: {
          status: "verifying",
          attempts: 2,
          investigated: false,
          worktree: "/tmp/stale-wt-2",
          commit_sha: null,
          last_error: null,
        },
      },
    };

    writeFileSync(join(runDir, "tasks.json"), JSON.stringify(tasksFile, null, 2), "utf-8");
    writeStateAtomic(join(runDir, "state.json"), crashedState);

    let spawnedRunId = "";
    const io = createIoCapture();
    const code = await runCli(["resume", runId], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
      spawnDaemon: (opts) => {
        spawnedRunId = opts.runId;
        return 424242;
      },
    });

    expect(code).toBe(0);
    expect(spawnedRunId).toBe(runId);
    expect(io.getOut()).toContain("reset 2 stale task(s)");

    const resumedState = readStateFile(join(runDir, "state.json"));
    expect(resumedState.status).toBe("running");
    expect(resumedState.pid).toBe(424242);
    expect(resumedState.tasks.t1?.status).toBe("merged");
    expect(resumedState.tasks.t1?.commit_sha).toBe("abc1234");
    expect(resumedState.tasks.t2?.status).toBe("pending");
    expect(resumedState.tasks.t2?.worktree).toBeNull();
    expect(resumedState.tasks.t3?.status).toBe("pending");
    expect(resumedState.tasks.t3?.worktree).toBeNull();
  });

  test("abort kills live daemon PID, cleans up active worktrees, and marks state aborted", async () => {
    const repoRoot = await createTempGitRepo();
    const worktreeRoot = createTempDir("pato-cli-wt-abort-");
    const runId = "20261227-150000-abort-test";
    const featureBranch = `feat/${runId}`;
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });

    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    const wt = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });
    expect(existsSync(wt.path)).toBe(true);

    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
    });
    const sleeperExited = new Promise<void>((resolve) => sleeper.once("exit", () => resolve()));
    const livePid = sleeper.pid!;

    try {
      const state: StateFileInput = {
        run_id: runId,
        repo_root: repoRoot,
        status: "running",
        pid: livePid,
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        tasks: {
          t1: {
            status: "running",
            attempts: 1,
            investigated: false,
            worktree: wt.path,
            commit_sha: null,
            last_error: null,
          },
        },
      };
      writeStateAtomic(join(runDir, "state.json"), state);

      const io = createIoCapture();
      const code = await runCli(["abort", runId], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
      });

      expect(code).toBe(0);
      expect(io.getOut()).toContain("Aborted run");
      expect(io.getOut()).toContain("cleaned up 1 active worktree(s)");

      await sleeperExited;
      expect(isPidAlive(livePid)).toBe(false);
      expect(existsSync(wt.path)).toBe(false);

      const abortedState = readStateFile(join(runDir, "state.json"));
      expect(abortedState.status).toBe("aborted");
      expect(abortedState.pid).toBeNull();
      expect(abortedState.tasks.t1?.worktree).toBeNull();
    } finally {
      try {
        sleeper.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  });

  test("plan from a nested subdirectory records the git repo root and creates private directories under PATO_RUNS_DIR", async () => {
    const storageRoot = join(runsDir, "new-runs");
    process.env.PATO_RUNS_DIR = storageRoot;
    const repoRoot = await createTempGitRepo();
    const nestedDir = join(repoRoot, "packages", "app", "src");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, "notes.md"), "Spec from nested cwd\n", "utf-8");

    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
    writeFileSync(join(repoRoot, ".pato", "gates.yaml"), "gates: {}\n", "utf-8");

    let plannerCwd = "";
    let plannerPrompt = "";
    const adapters = createMockPlannerAdapter(async (opts) => {
      plannerCwd = opts.cwd;
      plannerPrompt = opts.prompt;
      const tasksFile: TasksFile = {
        run_id: "ignored",
        base_branch: "main",
        feature_branch: "feat/ignored",
        tasks: [
          {
            id: "t1",
            title: "Nested task",
            depends_on: [],
            files: ["src/nested.txt"],
            instructions: "Create nested file",
            acceptance_criteria: ["file exists"],
          },
        ],
      };
      return {
        rawOutput: `\`\`\`json\n${JSON.stringify(tasksFile)}\n\`\`\``,
        exitCode: 0,
        timedOut: false,
      };
    });

    const io = createIoCapture();
    const code = await runCli(
      ["plan", "Nested plan", "--base", "main", "--spec", "notes.md", "--foreground"],
      {
        cwd: nestedDir,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      },
    );
    expect(code).toBe(0);

    const runId = extractPlanRunId(io.getOut());
    const runDir = join(storageRoot, runId);
    expect(existsSync(join(runDir, "tasks.json"))).toBe(true);
    expect(existsSync(join(runDir, "state.json"))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(storageRoot).mode & 0o777).toBe(0o700);
      expect(statSync(runDir).mode & 0o777).toBe(0o700);
    }

    // --spec was resolved relative to the invocation cwd, but the planner runs at repo root
    expect(plannerPrompt).toContain("Spec from nested cwd");
    expect(plannerCwd).toBe(repoRoot);

    const plannedTasks = JSON.parse(readFileSync(join(runDir, "tasks.json"), "utf-8")) as TasksFile;
    expect(plannedTasks.repo_root).toBe(repoRoot);
    expect(readStateFile(join(runDir, "state.json")).repo_root).toBe(repoRoot);

    // .pato/gates.yaml stays repo-local; runs never land in the repo
    expect(existsSync(join(repoRoot, ".pato", "gates.yaml"))).toBe(true);
    expect(existsSync(join(repoRoot, ".pato", "runs"))).toBe(false);
  });

  test("status works from a cwd outside the target git repo", async () => {
    const repoRoot = await createTempGitRepo();
    const outsideCwd = createTempDir("pato-cli-outside-status-");
    const runId = "20261227-160000-status-outside";
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });

    writeFileSync(
      join(runDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: `feat/${runId}`,
          repo_root: repoRoot,
          tasks: [],
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "awaiting_approval",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {},
    });

    const io = createIoCapture();
    const code = await runCli(["status", runId], {
      cwd: outsideCwd,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(io.getOut()).toContain(`Run:       ${runId}`);
    expect(io.getOut()).toContain(`Repo:      ${repoRoot}`);
    expect(io.getOut()).toContain("Status:    awaiting_approval");

    // Omitting <run-id> finds the most recent run from the global runs dir too
    const recentIo = createIoCapture();
    expect(
      await runCli(["status", "--json"], {
        cwd: outsideCwd,
        stdout: recentIo.stdout,
        stderr: recentIo.stderr,
      }),
    ).toBe(0);
    const payload = JSON.parse(recentIo.getOut()) as StateFile & { pid_alive: boolean };
    expect(payload.run_id).toBe(runId);
    expect(payload.repo_root).toBe(repoRoot);
  });

  test("approve works from a cwd outside the target git repo", async () => {
    const repoRoot = await createTempGitRepo();
    const outsideCwd = createTempDir("pato-cli-outside-approve-");
    const worktreeRoot = createTempDir("pato-cli-wt-outside-approve-");
    const globalConfigPath = join(createTempDir("pato-cli-cfg-outside-approve-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`].join("\n"),
      "utf-8",
    );

    const runId = "20261227-160100-approve-outside";
    const runDir = join(runsDir, runId);
    mkdirSync(join(runDir, "logs"), { recursive: true });
    writeFileSync(join(runDir, "spec.md"), "Outside approve\n", "utf-8");
    writeFileSync(
      join(runDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: `feat/${runId}`,
          repo_root: repoRoot,
          tasks: [],
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "awaiting_approval",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {},
    });

    const io = createIoCapture();
    const code = await runCli(["approve", runId, "--foreground"], {
      cwd: outsideCwd,
      globalConfigPath,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(await branchExists(repoRoot, `feat/${runId}`)).toBe(true);

    const finalState = readStateFile(join(runDir, "state.json"));
    expect(finalState.status).toBe("completed");
    expect(finalState.repo_root).toBe(repoRoot);
    const persistedTasks = JSON.parse(
      readFileSync(join(runDir, "tasks.json"), "utf-8"),
    ) as TasksFile;
    expect(persistedTasks.repo_root).toBe(repoRoot);
  });

  test("resume works from a cwd outside the target git repo", async () => {
    const repoRoot = await createTempGitRepo();
    const outsideCwd = createTempDir("pato-cli-outside-resume-");
    const runId = "20261227-160200-resume-outside";
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });

    writeFileSync(
      join(runDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: `feat/${runId}`,
          repo_root: repoRoot,
          tasks: [
            {
              id: "t1",
              title: "Was running",
              depends_on: [],
              files: ["a.txt"],
              instructions: "a",
              acceptance_criteria: [],
            },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "running",
      pid: 999999,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {
        t1: {
          status: "running",
          attempts: 1,
          investigated: false,
          worktree: "/tmp/stale-outside-wt",
          commit_sha: null,
          last_error: null,
        },
      },
    });

    let spawnOpts: { repoRoot: string; runsDir?: string; runDir: string } | undefined;
    const io = createIoCapture();
    const code = await runCli(["resume", runId], {
      cwd: outsideCwd,
      stdout: io.stdout,
      stderr: io.stderr,
      spawnDaemon: (opts) => {
        spawnOpts = {
          repoRoot: opts.repoRoot,
          runsDir: opts.runsDir,
          runDir: opts.runDir,
        };
        return 515151;
      },
    });
    expect(code).toBe(0);
    expect(io.getOut()).toContain("reset 1 stale task(s)");
    expect(spawnOpts?.repoRoot).toBe(repoRoot);
    expect(spawnOpts?.runsDir).toBe(runsDir);
    expect(spawnOpts?.runDir).toBe(runDir);

    const resumedState = readStateFile(join(runDir, "state.json"));
    expect(resumedState.status).toBe("running");
    expect(resumedState.pid).toBe(515151);
    expect(resumedState.repo_root).toBe(repoRoot);
    expect(resumedState.tasks.t1?.status).toBe("pending");
    const persistedTasks = JSON.parse(
      readFileSync(join(runDir, "tasks.json"), "utf-8"),
    ) as TasksFile;
    expect(persistedTasks.repo_root).toBe(repoRoot);
  });

  test("abort works from a cwd outside the target git repo", async () => {
    const repoRoot = await createTempGitRepo();
    const outsideCwd = createTempDir("pato-cli-outside-abort-");
    const worktreeRoot = createTempDir("pato-cli-wt-outside-abort-");
    const runId = "20261227-160300-abort-outside";
    const featureBranch = `feat/${runId}`;
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });

    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    const wt = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });
    expect(existsSync(wt.path)).toBe(true);

    writeFileSync(
      join(runDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: featureBranch,
          repo_root: repoRoot,
          tasks: [],
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "running",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {
        t1: {
          status: "running",
          attempts: 1,
          investigated: false,
          worktree: wt.path,
          commit_sha: null,
          last_error: null,
        },
      },
    });

    const io = createIoCapture();
    const code = await runCli(["abort", runId], {
      cwd: outsideCwd,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(io.getOut()).toContain("cleaned up 1 active worktree(s)");
    expect(existsSync(wt.path)).toBe(false);

    const aborted = readStateFile(join(runDir, "state.json"));
    expect(aborted.status).toBe("aborted");
    expect(aborted.tasks.t1?.worktree).toBeNull();
  });

  test("plan allocates a unique run id instead of overwriting an existing run directory", async () => {
    const repoRoot = await createTempGitRepo();
    const adapters = createMockPlannerAdapter(async () => {
      const tasksFile: TasksFile = {
        run_id: "ignored",
        base_branch: "main",
        feature_branch: "feat/ignored",
        tasks: [
          {
            id: "t1",
            title: "Collision task",
            depends_on: [],
            files: ["collision.txt"],
            instructions: "Create collision file",
            acceptance_criteria: ["file exists"],
          },
        ],
      };
      return {
        rawOutput: `\`\`\`json\n${JSON.stringify(tasksFile)}\n\`\`\``,
        exitCode: 0,
        timedOut: false,
      };
    });

    setSystemTime(new Date("2026-12-28T01:02:03.000Z"));
    try {
      const firstIo = createIoCapture();
      expect(
        await runCli(["plan", "Same prompt", "--base", "main", "--foreground"], {
          cwd: repoRoot,
          adapters,
          stdout: firstIo.stdout,
          stderr: firstIo.stderr,
        }),
      ).toBe(0);
      const firstRunId = extractPlanRunId(firstIo.getOut());
      const firstRunDir = join(runsDir, firstRunId);
      const firstSpec = readFileSync(join(firstRunDir, "spec.md"), "utf-8");

      const secondIo = createIoCapture();
      expect(
        await runCli(["plan", "Same prompt", "--base", "main", "--foreground"], {
          cwd: repoRoot,
          adapters,
          stdout: secondIo.stdout,
          stderr: secondIo.stderr,
        }),
      ).toBe(0);
      const secondRunId = extractPlanRunId(secondIo.getOut());

      expect(secondRunId).not.toBe(firstRunId);
      expect(existsSync(join(runsDir, secondRunId, "tasks.json"))).toBe(true);
      expect(readFileSync(join(firstRunDir, "spec.md"), "utf-8")).toBe(firstSpec);
      expect(
        (JSON.parse(readFileSync(join(firstRunDir, "tasks.json"), "utf-8")) as TasksFile).run_id,
      ).toBe(firstRunId);
    } finally {
      setSystemTime();
    }
  });

  test("approve passes an absolute PATO_RUNS_DIR to a detached daemon when runsDir is relative", async () => {
    const repoRoot = await createTempGitRepo();
    const worktreeRoot = createTempDir("pato-cli-wt-relative-");
    const globalConfigPath = join(createTempDir("pato-cli-cfg-relative-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`].join("\n"),
      "utf-8",
    );

    const runId = "20261227-170000-relative-runs";
    const runDir = join(runsDir, runId);
    mkdirSync(join(runDir, "logs"), { recursive: true });
    writeFileSync(join(runDir, "spec.md"), "Relative runs dir\n", "utf-8");
    writeFileSync(
      join(runDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: `feat/${runId}`,
          repo_root: repoRoot,
          tasks: [],
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "awaiting_approval",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {},
    });

    const io = createIoCapture();
    const relativeRunsDir = relative(process.cwd(), runsDir);
    const code = await runCli(["approve", runId], {
      cwd: repoRoot,
      runsDir: relativeRunsDir,
      globalConfigPath,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);

    const deadline = Date.now() + 5_000;
    let finalState = readStateFile(join(runDir, "state.json"));
    while (finalState.status === "running" && Date.now() < deadline) {
      await Bun.sleep(50);
      finalState = readStateFile(join(runDir, "state.json"));
    }
    expect(finalState.status).toBe("completed");
    expect(finalState.pid).toBeNull();
  });

  test("approve resolves relative config paths before spawning a detached daemon", async () => {
    const repoRoot = await createTempGitRepo();
    const outsideCwd = createTempDir("pato-cli-relative-cfg-outside-");
    const worktreeRoot = join(createTempDir("pato-cli-relative-cfg-wt-"), "worktrees");
    const configDir = createTempDir("pato-cli-relative-cfg-");
    const globalConfigPath = join(configDir, "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`].join("\n"),
      "utf-8",
    );
    const markerPath = join(createTempDir("pato-cli-relative-cfg-marker-"), "ran");
    const gatesConfigPath = join(configDir, "gates.yaml");
    writeFileSync(
      gatesConfigPath,
      ["e2e_gates:", `  - "touch '${markerPath}'"`].join("\n"),
      "utf-8",
    );

    const runId = "20261227-170200-relative-config";
    const runDir = join(runsDir, runId);
    mkdirSync(join(runDir, "logs"), { recursive: true });
    writeFileSync(join(runDir, "spec.md"), "Relative config paths\n", "utf-8");
    writeFileSync(
      join(runDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: `feat/${runId}`,
          repo_root: repoRoot,
          tasks: [],
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "awaiting_approval",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {},
    });

    const io = createIoCapture();
    const code = await runCli(["approve", runId], {
      cwd: outsideCwd,
      globalConfigPath: relative(process.cwd(), globalConfigPath),
      gatesConfigPath: relative(process.cwd(), gatesConfigPath),
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);

    const deadline = Date.now() + 5_000;
    let finalState = readStateFile(join(runDir, "state.json"));
    while (finalState.status === "running" && Date.now() < deadline) {
      await Bun.sleep(50);
      finalState = readStateFile(join(runDir, "state.json"));
    }
    expect(finalState.status).toBe("completed");
    // The configured worktree_root and gates config were both loaded from the resolved paths.
    expect(existsSync(worktreeRoot)).toBe(true);
    expect(existsSync(markerPath)).toBe(true);
  });

  test("abort rejects a relative repo_root in legacy tasks and still marks the run aborted", async () => {
    const outsideCwd = createTempDir("pato-cli-abort-legacy-outside-");
    const runId = "20261227-170100-abort-legacy";
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });

    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
    });
    const sleeperExited = new Promise<void>((resolve) => sleeper.once("exit", () => resolve()));
    const livePid = sleeper.pid!;

    try {
      writeFileSync(
        join(runDir, "tasks.json"),
        JSON.stringify(
          {
            run_id: runId,
            base_branch: "main",
            feature_branch: `feat/${runId}`,
            repo_root: "relative-repo",
            tasks: [],
          },
          null,
          2,
        ),
        "utf-8",
      );
      writeFileSync(
        join(runDir, "state.json"),
        JSON.stringify({
          run_id: runId,
          status: "running",
          stage: "executing",
          error: null,
          e2e_gates: { status: "pending", results: [] },
          pid: livePid,
          started_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          tasks: {
            t1: {
              status: "running",
              attempts: 1,
              investigated: false,
              worktree: join(outsideCwd, "stale-worktree"),
              commit_sha: null,
              last_error: null,
            },
          },
        }),
        "utf-8",
      );

      const io = createIoCapture();
      const code = await runCli(["abort", runId], {
        cwd: outsideCwd,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      expect(code).toBe(0);
      expect(io.getErr()).toContain("Cannot clean up active worktrees");
      await sleeperExited;

      const aborted = readStateFile(join(runDir, "state.json"));
      expect(aborted.status).toBe("aborted");
      expect(aborted.pid).toBeNull();
      // Unresolved cleanup preserves the worktree path so a later abort can retry it.
      expect(aborted.tasks.t1?.worktree).toBe(join(outsideCwd, "stale-worktree"));
    } finally {
      try {
        sleeper.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  });

  test("plan, replan, foreground approve and resume honor PATO_GLOBAL_CONFIG", async () => {
    const repoRoot = await createTempGitRepo();
    const worktreeRoot = createTempDir("pato-cli-envcfg-wt-");
    const globalConfigPath = join(createTempDir("pato-cli-envcfg-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      [
        "engine:",
        `  worktree_root: "${worktreeRoot}"`,
        "roles:",
        "  planner:",
        "    model: env-planner-model",
        "  builder:",
        "    model: env-builder-model",
      ].join("\n"),
      "utf-8",
    );
    process.env.PATO_GLOBAL_CONFIG = globalConfigPath;

    const plannerModels: string[] = [];
    const builderCwds: string[] = [];
    const adapters = createMockPlannerAdapter(async (opts) => {
      if (opts.systemPrompt.includes("senior software architect")) {
        plannerModels.push(opts.model);
        const tasksFile: TasksFile = {
          run_id: "ignored",
          base_branch: "main",
          feature_branch: "feat/ignored",
          tasks: [
            {
              id: "t1",
              title: "Write env config file",
              depends_on: [],
              files: ["src/env.txt"],
              instructions: "Write env.txt",
              acceptance_criteria: ["src/env.txt exists"],
            },
          ],
        };
        return {
          rawOutput: `\`\`\`json\n${JSON.stringify(tasksFile)}\n\`\`\``,
          exitCode: 0,
          timedOut: false,
        };
      }
      if (opts.systemPrompt.includes("senior software engineer")) {
        builderCwds.push(opts.cwd);
        mkdirSync(join(opts.cwd, "src"), { recursive: true });
        writeFileSync(join(opts.cwd, "src", "env.txt"), "hello\n", "utf-8");
        return { rawOutput: "done", exitCode: 0, timedOut: false };
      }
      if (opts.systemPrompt.includes("code reviewer")) {
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      }
      throw new Error("unexpected role invocation");
    });

    // plan
    const planIo = createIoCapture();
    const planCode = await runCli(["plan", "Env config plan", "--base", "main", "--foreground"], {
      cwd: repoRoot,
      adapters,
      stdout: planIo.stdout,
      stderr: planIo.stderr,
    });
    expect(planCode).toBe(0);
    const runId = extractPlanRunId(planIo.getOut());
    expect(plannerModels[0]).toBe("env-planner-model");

    // replan
    const replanIo = createIoCapture();
    const replanCode = await runCli(["replan", runId, "Keep one task"], {
      cwd: repoRoot,
      adapters,
      stdout: replanIo.stdout,
      stderr: replanIo.stderr,
    });
    expect(replanCode).toBe(0);
    expect(plannerModels[1]).toBe("env-planner-model");

    // foreground approve
    const approveIo = createIoCapture();
    const approveCode = await runCli(["approve", runId, "--foreground"], {
      cwd: repoRoot,
      adapters,
      stdout: approveIo.stdout,
      stderr: approveIo.stderr,
    });
    expect(approveCode).toBe(0);
    expect(readStateFile(join(runsDir, runId, "state.json")).status).toBe("completed");
    expect(builderCwds[0]).toBeDefined();
    expect(builderCwds[0]!.startsWith(worktreeRoot)).toBe(true);

    // foreground resume
    const resumeRunId = "20261227-180000-envcfg-resume";
    const resumeRunDir = join(runsDir, resumeRunId);
    mkdirSync(resumeRunDir, { recursive: true });
    writeFileSync(
      join(resumeRunDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: resumeRunId,
          base_branch: "main",
          feature_branch: `feat/${resumeRunId}`,
          repo_root: repoRoot,
          tasks: [
            {
              id: "t1",
              title: "Resume env config",
              depends_on: [],
              files: ["src/resume.txt"],
              instructions: "Write resume.txt",
              acceptance_criteria: [],
            },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(resumeRunDir, "state.json"), {
      run_id: resumeRunId,
      repo_root: repoRoot,
      status: "partial_failure",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {
        t1: {
          status: "running",
          attempts: 1,
          investigated: false,
          worktree: null,
          commit_sha: null,
          last_error: null,
        },
      },
    });

    const resumeIo = createIoCapture();
    const resumeCode = await runCli(["resume", resumeRunId, "--foreground"], {
      cwd: repoRoot,
      adapters,
      stdout: resumeIo.stdout,
      stderr: resumeIo.stderr,
    });
    expect(resumeCode).toBe(0);
    expect(readStateFile(join(resumeRunDir, "state.json")).status).toBe("completed");
    expect(builderCwds[1]).toBeDefined();
    expect(builderCwds[1]!.startsWith(worktreeRoot)).toBe(true);
  });

  test("detached approve and _daemon use the PATO_GLOBAL_CONFIG resolved from env", async () => {
    const repoRoot = await createTempGitRepo();
    const outsideCwd = createTempDir("pato-cli-envcfg-outside-");
    const worktreeRoot = createTempDir("pato-cli-envcfg-daemon-wt-");
    const globalConfigPath = join(createTempDir("pato-cli-envcfg-daemon-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`].join("\n"),
      "utf-8",
    );
    process.env.PATO_GLOBAL_CONFIG = globalConfigPath;

    const writeRun = (runId: string, stateStatus: StateFile["status"]) => {
      const runDir = join(runsDir, runId);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(
        join(runDir, "tasks.json"),
        JSON.stringify(
          {
            run_id: runId,
            base_branch: "main",
            feature_branch: `feat/${runId}`,
            repo_root: repoRoot,
            tasks: [
              {
                id: "t1",
                title: "Daemon task",
                depends_on: [],
                files: ["src/daemon.txt"],
                instructions: "Write daemon.txt",
                acceptance_criteria: [],
              },
            ],
          },
          null,
          2,
        ),
        "utf-8",
      );
      writeStateAtomic(join(runDir, "state.json"), {
        run_id: runId,
        repo_root: repoRoot,
        status: stateStatus,
        pid: null,
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        tasks: {
          t1: {
            status: "pending",
            attempts: 0,
            investigated: false,
            worktree: null,
            commit_sha: null,
            last_error: null,
          },
        },
      });
      return runDir;
    };

    const approveRunId = "20261227-180100-envcfg-detached-approve";
    writeRun(approveRunId, "awaiting_approval");
    let spawnOpts: SpawnDaemonOptions | undefined;
    const approveIo = createIoCapture();
    const approveCode = await runCli(["approve", approveRunId], {
      cwd: outsideCwd,
      stdout: approveIo.stdout,
      stderr: approveIo.stderr,
      spawnDaemon: (opts) => {
        spawnOpts = opts;
        return 777777;
      },
    });
    expect(approveCode).toBe(0);
    expect(spawnOpts?.globalConfigPath).toBe(globalConfigPath);
    expect(spawnOpts?.runsDir).toBe(runsDir);
    expect(spawnOpts?.repoRoot).toBe(repoRoot);

    const builderCwds: string[] = [];
    const adapters = createMockPlannerAdapter(async (opts) => {
      if (opts.systemPrompt.includes("senior software engineer")) {
        builderCwds.push(opts.cwd);
        mkdirSync(join(opts.cwd, "src"), { recursive: true });
        writeFileSync(join(opts.cwd, "src", "daemon.txt"), "daemon\n", "utf-8");
        return { rawOutput: "done", exitCode: 0, timedOut: false };
      }
      if (opts.systemPrompt.includes("code reviewer")) {
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      }
      throw new Error("unexpected role invocation");
    });

    const daemonRunId = "20261227-180200-envcfg-daemon";
    const daemonRunDir = writeRun(daemonRunId, "running");
    const daemonIo = createIoCapture();
    const daemonCode = await runCli(["_daemon", daemonRunId], {
      cwd: outsideCwd,
      adapters,
      stdout: daemonIo.stdout,
      stderr: daemonIo.stderr,
    });
    expect(daemonCode).toBe(0);
    expect(readStateFile(join(daemonRunDir, "state.json")).status).toBe("completed");
    expect(builderCwds[0]).toBeDefined();
    expect(builderCwds[0]!.startsWith(worktreeRoot)).toBe(true);
  });

  test("resume leaves tasks.json untouched on DAG failure and preserves annotations when backfilling repo_root", async () => {
    const repoRoot = await createTempGitRepo();

    // 1. Invalid DAG: resume must fail without rewriting tasks.json or state.json
    const badRunId = "20261227-180300-resume-invalid-dag";
    const badRunDir = join(runsDir, badRunId);
    mkdirSync(badRunDir, { recursive: true });
    const badTasksContent = `${JSON.stringify(
      {
        run_id: badRunId,
        base_branch: "main",
        feature_branch: `feat/${badRunId}`,
        repo_root: repoRoot,
        annotations: { owner: "alice" },
        tasks: [
          {
            id: "t1",
            title: "Broken dependency",
            depends_on: ["does-not-exist"],
            files: [],
            instructions: "Do something",
            acceptance_criteria: [],
            owner: "alice",
          },
        ],
      },
      null,
      2,
    )}\n`;
    writeFileSync(join(badRunDir, "tasks.json"), badTasksContent, "utf-8");
    writeStateAtomic(join(badRunDir, "state.json"), {
      run_id: badRunId,
      repo_root: repoRoot,
      status: "partial_failure",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {
        t1: {
          status: "blocked",
          attempts: 1,
          investigated: false,
          worktree: null,
          commit_sha: null,
          last_error: "failed",
        },
      },
    });

    let spawnCalled = false;
    const badIo = createIoCapture();
    const badCode = await runCli(["resume", badRunId], {
      cwd: repoRoot,
      stdout: badIo.stdout,
      stderr: badIo.stderr,
      spawnDaemon: () => {
        spawnCalled = true;
        return 888888;
      },
    });
    expect(badCode).toBe(1);
    expect(badIo.getErr()).toContain("does-not-exist");
    expect(spawnCalled).toBe(false);
    expect(readFileSync(join(badRunDir, "tasks.json"), "utf-8")).toBe(badTasksContent);
    const badState = readStateFile(join(badRunDir, "state.json"));
    expect(badState.status).toBe("partial_failure");
    expect(badState.tasks.t1?.status).toBe("blocked");

    // 2. Valid legacy tasks.json without repo_root: annotations survive the backfill
    const legacyRunId = "20261227-180400-resume-annotations";
    const legacyRunDir = join(runsDir, legacyRunId);
    mkdirSync(legacyRunDir, { recursive: true });
    writeFileSync(
      join(legacyRunDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: legacyRunId,
          base_branch: "main",
          feature_branch: `feat/${legacyRunId}`,
          annotations: { owner: "alice", notes: "keep me" },
          tasks: [
            {
              id: "t1",
              title: "Legacy task",
              depends_on: [],
              files: ["src/legacy.txt"],
              instructions: "Write legacy.txt",
              acceptance_criteria: [],
              owner: "alice",
              note: "task annotation",
            },
          ],
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(legacyRunDir, "state.json"), {
      run_id: legacyRunId,
      status: "partial_failure",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {
        t1: {
          status: "pending",
          attempts: 0,
          investigated: false,
          worktree: null,
          commit_sha: null,
          last_error: null,
        },
      },
    });

    const legacyIo = createIoCapture();
    const legacyCode = await runCli(["resume", legacyRunId], {
      cwd: repoRoot,
      stdout: legacyIo.stdout,
      stderr: legacyIo.stderr,
      spawnDaemon: () => 999999,
    });
    expect(legacyCode).toBe(0);
    const updatedRaw = JSON.parse(
      readFileSync(join(legacyRunDir, "tasks.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(updatedRaw.repo_root).toBe(repoRoot);
    expect(updatedRaw.annotations).toEqual({ owner: "alice", notes: "keep me" });
    const updatedTasks = updatedRaw.tasks as Array<Record<string, unknown>>;
    expect(updatedTasks[0]?.owner).toBe("alice");
    expect(updatedTasks[0]?.note).toBe("task annotation");
    expect(readStateFile(join(legacyRunDir, "state.json")).repo_root).toBe(repoRoot);
  });

  test("abort resolves a legacy relative worktree using repo_root from invalid tasks.json", async () => {
    const repoRoot = await createTempGitRepo();
    const outsideCwd = createTempDir("pato-cli-abort-relative-outside-");
    const runId = "20261227-180500-abort-relative";
    const featureBranch = `feat/${runId}`;
    const worktreeRoot = join(repoRoot, "custom-worktrees");

    await ensureFeatureBranch(repoRoot, featureBranch, "main");
    const wt = await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: "t1",
      featureBranch,
    });
    // Record a repo-relative worktree path like legacy runs used to store.
    const relativeWorktreePath = `custom-worktrees/${runId}-t1`;
    expect(wt.path).toBe(resolve(repoRoot, relativeWorktreePath));

    // Create an unrelated same-named directory relative to the outside cwd.
    const outsideTrapDir = join(outsideCwd, relativeWorktreePath);
    mkdirSync(outsideTrapDir, { recursive: true });
    const trapSentinel = join(outsideTrapDir, "sentinel.txt");
    writeFileSync(trapSentinel, "must survive\n", "utf-8");

    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(
      join(runDir, "tasks.json"),
      JSON.stringify(
        {
          run_id: runId,
          base_branch: "main",
          feature_branch: featureBranch,
          repo_root: repoRoot,
          tasks: [{ id: "t1" }], // Missing required task fields.
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      status: "running",
      stage: "executing",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {
        t1: {
          status: "running",
          attempts: 1,
          investigated: false,
          worktree: relativeWorktreePath,
          commit_sha: null,
          last_error: null,
        },
      },
    });

    const io = createIoCapture();
    const code = await runCli(["abort", runId], {
      cwd: outsideCwd,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    expect(code).toBe(0);
    expect(io.getOut()).toContain("cleaned up 1 active worktree(s)");
    expect(existsSync(wt.path)).toBe(false);
    expect(existsSync(trapSentinel)).toBe(true);
    expect(readFileSync(trapSentinel, "utf-8")).toBe("must survive\n");
    const aborted = readStateFile(join(runDir, "state.json"));
    expect(aborted.status).toBe("aborted");
    expect(aborted.tasks.t1?.worktree).toBeNull();
  });
});

describe("CLI pato pr flags, usage, and status PR display", () => {
  const apiPr = "https://github.com/acme/api/pull/7";
  const webPr = "https://github.com/acme/web/pull/9";

  function buildStatusState(overrides: Record<string, unknown> = {}): StateFile {
    return StateFileSchema.parse({
      run_id: "20261228-170000-status-pr",
      status: "completed",
      stage: "done",
      pid: null,
      started_at: "2026-12-28T17:00:00.000Z",
      updated_at: "2026-12-28T17:05:00.000Z",
      tasks: {},
      ...overrides,
    });
  }

  function writeStatusRun(runId: string, extra: Partial<StateFileInput>): void {
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const state: StateFileInput = {
      run_id: runId,
      status: "completed",
      stage: "done",
      error: null,
      pid: null,
      started_at: "2026-12-28T17:00:00.000Z",
      updated_at: "2026-12-28T17:05:00.000Z",
      tasks: {},
      ...extra,
    };
    writeStateAtomic(join(runDir, "state.json"), state);
  }

  function writePrRunFixture(
    runId: string,
    repoRoot: string,
    opts: { status?: RunStatus; featureBranch?: string } = {},
  ): string {
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const featureBranch = opts.featureBranch ?? "feat/pr-run";
    const tasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: featureBranch,
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add PR command",
          depends_on: [],
          files: [],
          instructions: "Implement pato pr.",
          acceptance_criteria: [],
        },
      ],
    };
    writeFileSync(join(runDir, "tasks.json"), `${JSON.stringify(tasksFile, null, 2)}\n`, "utf-8");
    const statePath = join(runDir, "state.json");
    const state: StateFileInput = {
      run_id: runId,
      repo_root: repoRoot,
      status: opts.status ?? "completed",
      stage: "done",
      error: null,
      pid: null,
      started_at: "2026-12-28T17:00:00.000Z",
      updated_at: "2026-12-28T17:05:00.000Z",
      tasks: {},
    };
    writeStateAtomic(statePath, state);
    return statePath;
  }

  /** Adds a local bare repository as `origin`, so preflight's remote check passes offline. */
  async function addBareOrigin(repoRoot: string): Promise<void> {
    const remoteDir = createTempDir("pato-pr-remote-");
    await runGit(["init", "--bare", "-b", "main", remoteDir], repoRoot);
    await runGit(["remote", "add", "origin", remoteDir], repoRoot);
  }

  /** Wraps the real git runner and records every call; gh is recorded and always fails. */
  function recordingRunner(calls: { git: string[][]; gh: string[][] }): PrCommandRunner {
    return {
      async runGit(args, cwd) {
        calls.git.push(args);
        return defaultPrCommandRunner.runGit(args, cwd);
      },
      async runGh(args) {
        calls.gh.push(args);
        return { exitCode: 1, stdout: "", stderr: "gh must not be called here" };
      },
    };
  }

  test("parseCliArgs parses --draft, --dry-run, --title, and --remote", () => {
    const parsed = parseCliArgs([
      "pr",
      "r1",
      "--draft",
      "--dry-run",
      "--title",
      "Ship pato pr",
      "--remote",
      "upstream",
    ]);
    expect(parsed.positionals).toEqual(["pr", "r1"]);
    expect(parsed.flags.get("--draft")).toBe(true);
    expect(parsed.flags.get("--dry-run")).toBe(true);
    expect(parsed.flags.get("--title")).toBe("Ship pato pr");
    expect(parsed.flags.get("--remote")).toBe("upstream");
  });

  test("parseCliArgs accepts --title=<value> and --remote=<value>", () => {
    const parsed = parseCliArgs(["pr", "r1", "--title=Fix it", "--remote=fork"]);
    expect(parsed.flags.get("--title")).toBe("Fix it");
    expect(parsed.flags.get("--remote")).toBe("fork");
    expect(parseCliArgs(["pr", "r1"]).flags.has("--remote")).toBe(false);
  });

  test("parseCliArgs reports a missing --title or --remote value", () => {
    expect(() => parseCliArgs(["pr", "r1", "--title"])).toThrow(/Missing value for flag --title/);
    expect(() => parseCliArgs(["pr", "r1", "--title", "--draft"])).toThrow(
      /Missing value for flag --title/,
    );
    expect(() => parseCliArgs(["pr", "r1", "--remote"])).toThrow(/Missing value for flag --remote/);
    expect(() => parseCliArgs(["pr", "r1", "--remote", "--dry-run"])).toThrow(
      /Missing value for flag --remote/,
    );
  });

  test("usage lists pr and pato pr --help documents all of its flags", async () => {
    expect(getUsageText()).toMatch(/^ {2}pr\s+Push feature branches/m);

    let out = "";
    const code = await runCli(["pr", "--help"], {
      runsDir,
      stdout: (text) => {
        out += text;
      },
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(out).toContain("usage: pato pr <run-id> [options]");
    expect(out).toContain("--draft");
    expect(out).toContain("--title <title>");
    expect(out).toContain("--remote <name>");
    expect(out).toContain("(default: origin)");
    expect(out).toContain("--dry-run");
  });

  test("formatStatusTable shows a single-repo PR URL", () => {
    const output = formatStatusTable(
      buildStatusState({ pr_url: apiPr, pr_created_at: "2026-12-28T17:10:00.000Z" }),
      false,
    );
    expect(output).toContain(`PR:        ${apiPr}`);
    expect(output).not.toMatch(/^PRs:/m);
  });

  test("formatStatusTable labels a single pr_urls entry by alias unless it is default", () => {
    const defaultOutput = formatStatusTable(
      buildStatusState({ pr_urls: { default: apiPr } }),
      false,
    );
    expect(defaultOutput).toContain(`PR:        ${apiPr}`);
    expect(defaultOutput).not.toContain("default: ");

    const aliasOutput = formatStatusTable(buildStatusState({ pr_urls: { api: apiPr } }), false);
    expect(aliasOutput).toContain(`PR:        api: ${apiPr}`);
    expect(aliasOutput).not.toMatch(/^PRs:/m);
  });

  test("formatStatusTable lists every PR under a PRs: block for multi-repo runs", () => {
    const output = formatStatusTable(
      buildStatusState({ pr_urls: { api: apiPr, web: webPr } }),
      false,
    );
    expect(output).toContain(`PRs:\n  api: ${apiPr}\n  web: ${webPr}\n`);
    expect(output).not.toMatch(/^PR:/m);
  });

  test("formatStatusTable omits PR lines when no PR URL is recorded", () => {
    const unrecorded = formatStatusTable(buildStatusState(), false);
    expect(unrecorded).not.toMatch(/^PRs?:/m);

    const emptyUrl = formatStatusTable(buildStatusState({ pr_url: "" }), false);
    expect(emptyUrl).not.toMatch(/^PRs?:/m);
  });

  test("pato status displays recorded PR URLs and --json includes PR fields", async () => {
    writeStatusRun("20261228-170001-single-pr", {
      pr_url: apiPr,
      pr_urls: { default: apiPr },
      pr_created_at: "2026-12-28T17:10:00.000Z",
    });
    writeStatusRun("20261228-170002-multi-pr", {
      pr_url: null,
      pr_urls: { api: apiPr, web: webPr },
      pr_created_at: "2026-12-28T17:11:00.000Z",
    });
    writeStatusRun("20261228-170003-no-pr", {});

    const singleIo = createIoCapture();
    expect(await runCli(["status", "20261228-170001-single-pr"], { stdout: singleIo.stdout })).toBe(
      0,
    );
    expect(singleIo.getOut()).toContain(`PR:        ${apiPr}`);

    const multiIo = createIoCapture();
    expect(await runCli(["status", "20261228-170002-multi-pr"], { stdout: multiIo.stdout })).toBe(
      0,
    );
    expect(multiIo.getOut()).toContain(`PRs:\n  api: ${apiPr}\n  web: ${webPr}`);

    const noneIo = createIoCapture();
    expect(await runCli(["status", "20261228-170003-no-pr"], { stdout: noneIo.stdout })).toBe(0);
    expect(noneIo.getOut()).not.toMatch(/^PRs?:/m);

    const jsonIo = createIoCapture();
    expect(
      await runCli(["status", "20261228-170002-multi-pr", "--json"], { stdout: jsonIo.stdout }),
    ).toBe(0);
    const payload = JSON.parse(jsonIo.getOut());
    expect(payload.pr_urls).toEqual({ api: apiPr, web: webPr });
    expect(payload.pr_url).toBeNull();
    expect(payload.pr_created_at).toBe("2026-12-28T17:11:00.000Z");

    const singleJsonIo = createIoCapture();
    expect(
      await runCli(["status", "20261228-170001-single-pr", "--json"], {
        stdout: singleJsonIo.stdout,
      }),
    ).toBe(0);
    const singlePayload = JSON.parse(singleJsonIo.getOut());
    expect(singlePayload.pr_url).toBe(apiPr);
    expect(singlePayload.pr_urls).toEqual({ default: apiPr });
  });

  test("pato pr requires a run id and rejects empty --title or --remote values", async () => {
    const noIdIo = createIoCapture();
    expect(await runCli(["pr"], { stdout: noIdIo.stdout, stderr: noIdIo.stderr })).toBe(1);
    expect(noIdIo.getErr()).toContain(
      "Usage: pato pr <run-id> [--draft] [--title <title>] [--remote <name>] [--dry-run]",
    );

    const cases: Array<[string[], string]> = [
      [["pr", "r1", "--title", "   "], "--title must be a non-empty string"],
      [["pr", "r1", "--remote", ""], "--remote must be a non-empty string"],
      [["pr", "r1", "--remote", "  "], "--remote must be a non-empty string"],
    ];
    for (const [argv, message] of cases) {
      const io = createIoCapture();
      expect(await runCli(argv, { stdout: io.stdout, stderr: io.stderr })).toBe(1);
      expect(io.getErr()).toContain(message);
    }
  });

  test("pato pr --dry-run prints the push plan and PR preview without pushing or calling gh", async () => {
    const repoRoot = await createTempGitRepo();
    const remoteDir = createTempDir("pato-pr-remote-");
    await runGit(["init", "--bare", "-b", "main", remoteDir], repoRoot);
    await runGit(["remote", "add", "origin", remoteDir], repoRoot);
    await runGit(["branch", "feat/pr-run"], repoRoot);
    const runId = "20261228-170010-pr-dry-run";
    const statePath = writePrRunFixture(runId, repoRoot);

    const calls = { git: [] as string[][], gh: [] as string[][] };
    const io = createIoCapture();
    const code = await runCli(
      ["pr", runId, "--dry-run", "--draft", "--title", "Ship pato pr", "--remote", "origin"],
      {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
        prCommandRunner: recordingRunner(calls),
      },
    );

    expect(io.getErr()).toBe("");
    expect(code).toBe(0);
    const out = io.getOut();
    expect(out).toContain('Repository "default"');
    expect(out).toContain("git push -u origin feat/pr-run");
    expect(out).toContain("Base:   main");
    expect(out).toContain("Head:   feat/pr-run");
    expect(out).toContain("Draft:  yes");
    expect(out).toContain("Title:  Ship pato pr");
    expect(out).toContain("**Run ID:**");

    expect(calls.gh).toEqual([]);
    expect(calls.git.some((args) => args[0] === "push")).toBe(false);
    expect(
      (await runGit(["show-ref", "--verify", "--quiet", "refs/heads/feat/pr-run"], remoteDir))
        .exitCode,
    ).not.toBe(0);
    expect(readStateFile(statePath).pr_url).toBeUndefined();
  });

  test("pato pr refuses a run that is not completed without pushing", async () => {
    const repoRoot = await createTempGitRepo();
    const remoteDir = createTempDir("pato-pr-remote-");
    await runGit(["init", "--bare", "-b", "main", remoteDir], repoRoot);
    await runGit(["remote", "add", "origin", remoteDir], repoRoot);
    await runGit(["branch", "feat/pr-run"], repoRoot);
    const runId = "20261228-170011-pr-running";
    writePrRunFixture(runId, repoRoot, { status: "running" });

    const calls = { git: [] as string[][], gh: [] as string[][] };
    const io = createIoCapture();
    expect(
      await runCli(["pr", runId], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
        prCommandRunner: recordingRunner(calls),
      }),
    ).toBe(1);
    expect(io.getErr()).toContain('status is "running" (must be "completed")');
    expect(calls.git.some((args) => args[0] === "push")).toBe(false);
    expect(calls.gh).toEqual([]);
  });

  test("pato pr refuses a missing remote before pushing any branch", async () => {
    const repoRoot = await createTempGitRepo();
    await runGit(["branch", "feat/pr-run"], repoRoot);
    const runId = "20261228-170012-pr-no-remote";
    writePrRunFixture(runId, repoRoot);

    const calls = { git: [] as string[][], gh: [] as string[][] };
    const io = createIoCapture();
    expect(
      await runCli(["pr", runId, "--remote", "nope"], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
        prCommandRunner: recordingRunner(calls),
      }),
    ).toBe(1);
    expect(io.getErr()).toContain('git remote "nope" is not configured');
    expect(calls.git.some((args) => args[0] === "push")).toBe(false);
  });

  test("pato pr pushes, opens the PR, and records pr_url and pr_urls in state.json", async () => {
    const repoRoot = await createTempGitRepo();
    await addBareOrigin(repoRoot);
    await runGit(["branch", "feat/pr-run"], repoRoot);
    const runId = "20261228-170013-pr-success";
    const statePath = writePrRunFixture(runId, repoRoot);
    const prUrl = "https://github.com/acme/api/pull/42";

    const pushes: string[][] = [];
    const ghCalls: string[][] = [];
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    const fakeRunner: PrCommandRunner = {
      async runGit(args, cwd) {
        if (args[0] === "push") {
          pushes.push(args);
          return ok("");
        }
        if (args[0] === "remote" && args.includes("--push")) {
          return ok("git@github.com:acme/api.git\n");
        }
        return defaultPrCommandRunner.runGit(args, cwd);
      },
      async runGh(args) {
        ghCalls.push(args);
        if (args[0] === "auth") {
          return ok("");
        }
        if (args[0] === "pr" && args[1] === "create") {
          return ok(`${prUrl}\n`);
        }
        return { exitCode: 1, stdout: "", stderr: "no pull request found" };
      },
    };

    const io = createIoCapture();
    const code = await runCli(["pr", runId, "--title", "Ship it"], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
      prCommandRunner: fakeRunner,
    });

    expect(io.getErr()).toBe("");
    expect(code).toBe(0);
    expect(io.getOut()).toContain(`Pull requests for run "${runId}":`);
    expect(io.getOut()).toContain(`  ${prUrl} (created)`);
    expect(pushes).toEqual([["push", "-u", "origin", "feat/pr-run"]]);
    const create = ghCalls.find((args) => args[0] === "pr" && args[1] === "create");
    expect(create?.[create.indexOf("--title") + 1]).toBe("Ship it");

    const state = readStateFile(statePath);
    expect(state.pr_url).toBe(prUrl);
    expect(state.pr_urls).toEqual({ default: prUrl });
    expect(typeof state.pr_created_at).toBe("string");
  });

  test("pato pr reports a push failure and exits 1 without recording a PR", async () => {
    const repoRoot = await createTempGitRepo();
    await addBareOrigin(repoRoot);
    await runGit(["branch", "feat/pr-run"], repoRoot);
    const runId = "20261228-170014-pr-push-fail";
    const statePath = writePrRunFixture(runId, repoRoot);

    const fakeRunner: PrCommandRunner = {
      async runGit(args, cwd) {
        if (args[0] === "push") {
          return { exitCode: 1, stdout: "", stderr: "remote rejected" };
        }
        if (args[0] === "remote" && args.includes("--push")) {
          return { exitCode: 0, stdout: "git@github.com:acme/api.git\n", stderr: "" };
        }
        return defaultPrCommandRunner.runGit(args, cwd);
      },
      async runGh() {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const io = createIoCapture();
    expect(
      await runCli(["pr", runId], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
        prCommandRunner: fakeRunner,
      }),
    ).toBe(1);
    expect(io.getOut()).toContain("partially failed");
    expect(io.getOut()).toContain("Failed:");
    expect(io.getOut()).toContain("remote rejected");
    expect(io.getOut()).toContain("No pull requests were opened");
    expect(readStateFile(statePath).pr_url).toBeUndefined();
  });

  test("pato pr reports a cross-link failure on a single-target retry and exits 1", async () => {
    const repoRoot = await createTempGitRepo();
    await addBareOrigin(repoRoot);
    await runGit(["branch", "feat/pr-run"], repoRoot);
    const runId = "20261228-170015-pr-retry-crosslink";
    const statePath = writePrRunFixture(runId, repoRoot);
    // A PR for another repo is already recorded, so this single target still cross-links.
    const stateWithPrior = readStateFile(statePath);
    writeStateAtomic(statePath, { ...stateWithPrior, pr_urls: { web: webPr } });
    const prUrl = "https://github.com/acme/api/pull/51";

    const fakeRunner: PrCommandRunner = {
      async runGit(args, cwd) {
        if (args[0] === "push") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "remote" && args.includes("--push")) {
          return { exitCode: 0, stdout: "git@github.com:acme/api.git\n", stderr: "" };
        }
        return defaultPrCommandRunner.runGit(args, cwd);
      },
      async runGh(args) {
        if (args[0] === "auth") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "create") {
          return { exitCode: 0, stdout: `${prUrl}\n`, stderr: "" };
        }
        if (args[0] === "pr" && args[1] === "edit") {
          return { exitCode: 1, stdout: "", stderr: "edit denied" };
        }
        return { exitCode: 1, stdout: "", stderr: "no pull request found" };
      },
    };

    const io = createIoCapture();
    expect(
      await runCli(["pr", runId], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
        prCommandRunner: fakeRunner,
      }),
    ).toBe(1);

    const out = io.getOut();
    expect(out).toContain("partially failed");
    expect(out).toContain("Succeeded:");
    expect(out).toContain(`default: ${prUrl} (created, cross-link failed: gh pr edit failed`);
    expect(out).toContain("edit denied");
    expect(out).not.toContain("Failed:");
    expect(readStateFile(statePath).pr_urls).toEqual({ web: webPr, default: prUrl });
  });

  test("pato pr failure summary tells users to rerun the original command with its options", async () => {
    const repoRoot = await createTempGitRepo();
    await addBareOrigin(repoRoot);
    const upstreamDir = createTempDir("pato-pr-upstream-");
    await runGit(["init", "--bare", "-b", "main", upstreamDir], repoRoot);
    await runGit(["remote", "add", "upstream", upstreamDir], repoRoot);
    await runGit(["branch", "feat/pr-run"], repoRoot);
    const runId = "20261228-170016-pr-rerun-hint";
    writePrRunFixture(runId, repoRoot);

    const fakeRunner: PrCommandRunner = {
      async runGit(args, cwd) {
        if (args[0] === "push") {
          return { exitCode: 1, stdout: "", stderr: "remote rejected" };
        }
        if (args[0] === "remote" && args.includes("--push")) {
          return { exitCode: 0, stdout: "git@github.com:acme/api.git\n", stderr: "" };
        }
        return defaultPrCommandRunner.runGit(args, cwd);
      },
      async runGh() {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };

    const io = createIoCapture();
    expect(
      await runCli(["pr", runId, "--draft", "--title", "Ship it now", "--remote", "upstream"], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
        prCommandRunner: fakeRunner,
      }),
    ).toBe(1);
    expect(io.getOut()).toContain(
      `pato pr ${computeRunHash(runId).slice(0, 7)} --draft --title 'Ship it now' --remote upstream`,
    );
  });
});

describe("Thin Pi extension (extensions/pi/index.ts)", () => {
  test("splitShellArgs handles quoted arguments and escapes", () => {
    expect(splitShellArgs('plan "Add OAuth login" --base main')).toEqual([
      "plan",
      "Add OAuth login",
      "--base",
      "main",
    ]);
    expect(splitShellArgs("replan 2026-run 'Split t1 into 2 tasks'")).toEqual([
      "replan",
      "2026-run",
      "Split t1 into 2 tasks",
    ]);
    expect(splitShellArgs('plan "Say \\"hello\\""')).toEqual(["plan", 'Say "hello"']);
    expect(splitShellArgs("   ")).toEqual([]);
  });

  test("executePatoCommand returns stdout on success and formatted stderr on failure", () => {
    const okRes = executePatoCommand(["status"], {
      cwd: "/tmp",
      execSyncFn: (file, args) => {
        expect(file).toBe("pato");
        expect(args).toEqual(["status"]);
        return "Run: 2026-test\nStatus: completed\n";
      },
    });
    expect(okRes).toEqual({
      ok: true,
      output: "Run: 2026-test\nStatus: completed",
      exitCode: 0,
    });

    const errRes = executePatoCommand(["approve", "missing"], {
      cwd: "/tmp",
      execSyncFn: () => {
        const err = new Error("Command failed") as Error & {
          status: number;
          stderr: string;
        };
        err.status = 1;
        err.stderr = 'Error: Run "missing" not found\n';
        throw err;
      },
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.exitCode).toBe(1);
    expect(errRes.output).toContain("pato approve failed (exit 1):");
    expect(errRes.output).toContain('Run "missing" not found');
  });

  test("registers /pato command with completions and forwards valid subcommands", async () => {
    let registeredName = "";
    let registeredOpts: Parameters<PiExtensionAPI["registerCommand"]>[1] | undefined;
    const sentMessages: Array<{ customType: string; content: string }> = [];

    const mockPi: PiExtensionAPI = {
      registerCommand(name, opts) {
        registeredName = name;
        registeredOpts = opts;
      },
      sendMessage(message) {
        sentMessages.push({
          customType: message.customType,
          content: message.content,
        });
      },
    };

    patoExtension(mockPi);

    expect(registeredName).toBe("pato");
    expect(registeredOpts).toBeDefined();

    // Autocomplete
    const completions = registeredOpts!.getArgumentCompletions?.("re");
    expect(completions).toEqual([
      { value: "replan", label: "replan" },
      { value: "resume", label: "resume" },
    ]);
    expect(registeredOpts!.getArgumentCompletions?.("plan ")).toBeNull();
    expect(registeredOpts!.getArgumentCompletions?.("li")).toEqual([
      { value: "list", label: "list" },
    ]);
    expect(PATO_SUBCOMMANDS).toEqual([
      "plan",
      "replan",
      "approve",
      "status",
      "list",
      "resume",
      "abort",
    ]);

    // Empty args -> usage
    const ctx: PiCommandContext = { cwd: process.cwd() };
    await registeredOpts!.handler("", ctx);
    expect(sentMessages[0]?.customType).toBe("pato");
    expect(sentMessages[0]?.content).toContain("Usage: /pato <subcommand>");

    // Unknown subcommand -> error message
    await registeredOpts!.handler("_daemon r1", ctx);
    expect(sentMessages[1]?.content).toContain('Unknown /pato subcommand "_daemon"');
  });
});

describe("persistMergeMetadata recovery hint", () => {
  test("re-run hint prints the caller-supplied short ID and the recovery marker is kept", () => {
    const dir = createTempDir("pato-persist-merge-");
    const runId = "20261228-120000-recovery-hint-run";
    const runDir = join(dir, runId);
    mkdirSync(runDir, { recursive: true });
    // A regular file in the parent path makes the atomic state write fail (ENOTDIR).
    writeFileSync(join(runDir, "blocker"), "not a directory\n", "utf-8");
    const statePath = join(runDir, "blocker", "state.json");
    const state: StateFileInput = {
      run_id: runId,
      repo_root: dir,
      status: "completed",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {},
    };
    const shortId = computeRunHash(runId).slice(0, 7);

    expect(() =>
      persistMergeMetadata(
        runId,
        { runDir, statePath },
        state as StateFile,
        { merged_at: "2026-12-28T12:00:00.000Z", merge_commit: "abc1234" },
        "Merge of this run",
        shortId,
      ),
    ).toThrow(`Re-run "pato merge ${shortId}" to record the merge metadata`);
    expect(existsSync(join(runDir, "merge-pending.json"))).toBe(true);
  });
});

/** Writes a schema-valid `state.json` so the run is picked up by the runs-root scan. */
function writeRunStateFixture(runDir: string, runId: string): void {
  mkdirSync(runDir, { recursive: true });
  const state: StateFileInput = {
    run_id: runId,
    repo_root: runDir,
    status: "awaiting_approval",
    pid: null,
    started_at: "2026-12-28T12:00:00.000Z",
    updated_at: "2026-12-28T12:00:00.000Z",
    tasks: {},
  };
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state), "utf-8");
}

describe("computeShortIdForRun", () => {
  test("returns the collision-aware short ID computed over the stored runs plus the target run", () => {
    const dir = createTempDir("pato-short-id-");
    const storedRunId = "20261228-120000-stored-run";
    const targetRunId = "20261228-120001-target-run";
    mkdirSync(join(dir, storedRunId), { recursive: true });
    writeFileSync(
      join(dir, storedRunId, "state.json"),
      JSON.stringify({ run_id: storedRunId, status: "planning", tasks: {} }),
      "utf-8",
    );

    // The target run is not on disk yet, but it still participates in the collision check.
    const expected = formatShortIds([storedRunId, targetRunId]).get(targetRunId);
    expect(expected).toMatch(/^[0-9a-f]{7,}$/);
    expect(computeShortIdForRun(dir, targetRunId)).toBe(expected!);
  });

  test("falls back to the run directory name when the runs root cannot be listed", () => {
    const dir = createTempDir("pato-short-id-unlistable-");
    // A regular file at the runs root path exists but cannot be read as a directory.
    const runsRoot = join(dir, "runs-root-file");
    writeFileSync(runsRoot, "not a directory\n", "utf-8");
    const runId = "20261228-120002-unlistable-run";

    // A hash prefix cannot be resolved without listing the root, so the directory name is the
    // usable hint (exact directory lookup works without listing).
    expect(computeShortIdForRun(runsRoot, runId)).toBe(runId);
  });

  test("falls back to the directory name, not the stored run_id, when the root cannot be listed", () => {
    const dir = createTempDir("pato-short-id-renamed-");
    // A regular file at the runs root path makes readdir fail (ENOTDIR).
    const runsRoot = join(dir, "runs-root-file");
    writeFileSync(runsRoot, "not a directory\n", "utf-8");
    const storedRunId = "20261228-120003-restored-run";
    const dirName = "restored-dir";

    // A renamed or restored run: the directory name differs from the stored run_id, and only the
    // directory name resolves by exact lookup when the root cannot be listed.
    expect(computeShortIdForRun(runsRoot, storedRunId, dirName)).toBe(dirName);
  });

  test("hashes the stored run_id for a renamed run when the root can be listed", () => {
    const dir = createTempDir("pato-short-id-renamed-listed-");
    const storedRunId = "20261228-120004-renamed-run";
    const dirName = "renamed-dir";
    mkdirSync(join(dir, dirName), { recursive: true });
    writeFileSync(
      join(dir, dirName, "state.json"),
      JSON.stringify({ run_id: storedRunId, status: "awaiting_approval", tasks: {} }),
      "utf-8",
    );

    expect(computeShortIdForRun(dir, storedRunId, dirName)).toBe(
      computeRunHash(storedRunId).slice(0, 7),
    );
  });

  test("resolves a run symlinked into the runs root from a separate directory", () => {
    const storage = createTempDir("pato-short-id-symlink-storage-");
    const runsRoot = createTempDir("pato-short-id-symlink-root-");
    const runId = "20261228-120005-symlinked-run";
    const linkName = "symlinked-link";
    const realRunDir = join(storage, runId);
    mkdirSync(realRunDir, { recursive: true });
    writeRunStateFixture(realRunDir, runId);
    symlinkSync(realRunDir, join(runsRoot, linkName));

    const shortId = computeShortIdForRun(runsRoot, runId, linkName);
    expect(shortId).toBe(computeRunHash(runId).slice(0, 7));
    // The printed short ID must resolve back to the symlinked directory name.
    expect(resolveRunIdInDir(runsRoot, shortId)).toBe(linkName);
    expect(computeShortIdsForRunsDir(runsRoot).get(runId)).toBe(shortId);
    expect(findMostRecentRunId(runsRoot)).toBe(linkName);
  });

  test("ignores dangling symlinks and symlinks to regular files in the runs root", () => {
    const runsRoot = createTempDir("pato-short-id-ignored-links-");
    const runId = "20261228-120006-real-run";
    writeRunStateFixture(join(runsRoot, runId), runId);
    const plainFile = join(runsRoot, "plain.txt");
    writeFileSync(plainFile, "not a run\n", "utf-8");
    symlinkSync(join(runsRoot, "does-not-exist"), join(runsRoot, "dangling-link"));
    symlinkSync(plainFile, join(runsRoot, "file-link"));

    const shortIds = computeShortIdsForRunsDir(runsRoot);
    expect([...shortIds.keys()]).toEqual([runId]);
    expect(findMostRecentRunId(runsRoot)).toBe(runId);
    expect(computeShortIdForRun(runsRoot, runId)).toBe(computeRunHash(runId).slice(0, 7));
    expect(() => resolveRunIdInDir(runsRoot, "dangling-link")).toThrow();
    expect(resolveRunIdInDir(runsRoot, runId)).toBe(runId);
  });
});

describe("auto-PR flags", () => {
  test("parseCliArgs maps --auto-pr and --no-auto-pr and rejects both together", () => {
    expect(parseCliArgs(["plan", "x", "--auto-pr"]).cliOverrides.autoPr).toBe(true);
    expect(parseCliArgs(["plan", "x", "--no-auto-pr"]).cliOverrides.autoPr).toBe(false);
    expect(parseCliArgs(["plan", "x"]).cliOverrides.autoPr).toBeUndefined();
    expect(() => parseCliArgs(["plan", "x", "--auto-pr", "--no-auto-pr"])).toThrow(
      "--auto-pr and --no-auto-pr are mutually exclusive",
    );
  });

  test.each([
    { args: ["--auto-pr"], configured: false, expected: true },
    { args: ["--no-auto-pr"], configured: true, expected: false },
    { args: [], configured: true, expected: undefined },
  ])(
    "plan --foreground $args records auto_pr=$expected and replan preserves it",
    async ({ args, configured, expected }) => {
      const repoRoot = await createTempGitRepo();
      writeFileSync(
        process.env.PATO_GLOBAL_CONFIG!,
        JSON.stringify({ engine: { auto_pr: configured } }),
        "utf-8",
      );
      const adapters = createMockPlannerAdapter(() => ({
        rawOutput: JSON.stringify({
          run_id: "ignored",
          base_branch: "main",
          feature_branch: "feat/ignored",
          tasks: [],
        }),
        exitCode: 0,
        timedOut: false,
      }));
      const run = async (argv: string[]) => {
        const io = createIoCapture();
        const code = await runCli(argv, {
          cwd: repoRoot,
          adapters,
          stdout: io.stdout,
          stderr: io.stderr,
        });
        expect(code).toBe(0);
        return io.getOut();
      };

      const runId = extractPlanRunId(await run(["plan", "PR choice", "--foreground", ...args]));
      const statePath = join(runsDir, runId, "state.json");
      expect(readStateFile(statePath).auto_pr).toBe(expected);

      await run(["replan", runId, "Keep it simple"]);
      expect(readStateFile(statePath).auto_pr).toBe(expected);
    },
  );
});

describe("E2E auto-heal flags", () => {
  /** Seeds a run approvable, resumable, or retryable depending on `state`. */
  async function seedRun(state: Partial<StateFileInput>) {
    const repoRoot = await createTempGitRepo();
    const runId = "20261229-080000-e2e-flags";
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Only task",
          depends_on: [],
          files: ["src/only.txt"],
          instructions: "Write only.txt",
          acceptance_criteria: [],
        },
      ],
    };
    writeFileSync(join(runDir, "tasks.json"), JSON.stringify(tasksFile), "utf-8");
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "awaiting_approval",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      tasks: {
        t1: {
          status: "merged",
          attempts: 1,
          investigated: false,
          worktree: null,
          commit_sha: null,
          last_error: null,
        },
      },
      ...state,
    });
    return { repoRoot, runId };
  }

  test("parseCliArgs maps the flags and rejects both together with a nonzero exit", async () => {
    expect(parseCliArgs(["resume", "x", "--e2e-auto-heal"]).cliOverrides.e2eAutoHeal).toBe(true);
    expect(parseCliArgs(["resume", "x", "--no-e2e-auto-heal"]).cliOverrides.e2eAutoHeal).toBe(
      false,
    );
    expect(parseCliArgs(["resume", "x"]).cliOverrides.e2eAutoHeal).toBeUndefined();

    const io = createIoCapture();
    const code = await runCli(["resume", "x", "--e2e-auto-heal", "--no-e2e-auto-heal"], io);
    expect(code).toBe(1);
    expect(io.getErr()).toContain("--e2e-auto-heal and --no-e2e-auto-heal are mutually exclusive");
  });

  const detachedScenarios: Array<{
    command: string;
    flag: string;
    extra: string[];
    state: Partial<StateFileInput>;
    expected: string[];
  }> = [
    {
      command: "approve",
      flag: "--no-e2e-auto-heal",
      extra: [],
      state: {},
      expected: ["--no-e2e-auto-heal"],
    },
    {
      command: "resume",
      flag: "--e2e-auto-heal",
      extra: [],
      state: { status: "partial_failure" },
      expected: ["--e2e-auto-heal"],
    },
    {
      command: "retry",
      flag: "--no-e2e-auto-heal",
      extra: ["--skip-review"],
      state: {
        status: "partial_failure",
        e2e_gates: { status: "failed", results: [] },
      },
      expected: ["--no-e2e-auto-heal", "--retry-e2e", "--skip-review"],
    },
    {
      command: "plan",
      flag: "--no-e2e-auto-heal",
      extra: ["--auto-approve"],
      state: {},
      expected: ["--auto-approve", "--no-e2e-auto-heal"],
    },
    {
      command: "approve",
      flag: "--auto-pr",
      extra: [],
      state: {},
      expected: ["--auto-pr"],
    },
    {
      command: "resume",
      flag: "--no-auto-pr",
      extra: [],
      state: { status: "partial_failure" },
      expected: ["--no-auto-pr"],
    },
    {
      command: "plan",
      flag: "--auto-pr",
      extra: [],
      state: {},
      expected: ["--auto-pr"],
    },
    {
      command: "plan",
      flag: "--no-auto-pr",
      extra: [],
      state: {},
      expected: ["--no-auto-pr"],
    },
  ];

  test.each(detachedScenarios)(
    "detached $command passes $flag to its worker process",
    async (scenario) => {
      const { repoRoot, runId } = await seedRun(scenario.state);
      let workerArgs: string[] = [];
      // Exercise the real default spawners, swapping only the command they launch.
      const spy = spyOn(selfSpawn, "getSelfSpawnCommand").mockImplementation((args) => {
        workerArgs = args;
        return [process.execPath, "-e", ""];
      });
      try {
        const io = createIoCapture();
        const target = scenario.command === "plan" ? "Add a thing" : runId;
        const code = await runCli([scenario.command, target, scenario.flag, ...scenario.extra], {
          cwd: repoRoot,
          stdout: io.stdout,
          stderr: io.stderr,
        });
        expect(io.getErr()).toBe("");
        expect(code).toBe(0);
      } finally {
        spy.mockRestore();
      }
      expect(workerArgs[0]).toBe(scenario.command === "plan" ? "_plan" : "_daemon");
      expect(workerArgs.slice(2)).toEqual(scenario.expected);
    },
  );

  test("_plan --auto-approve hands the explicit value to the daemon it starts", async () => {
    const { repoRoot } = await seedRun({});
    const adapters = createMockPlannerAdapter(() => ({
      rawOutput: JSON.stringify({
        run_id: "ignored",
        base_branch: "main",
        feature_branch: "feat/ignored",
        tasks: [],
      }),
      exitCode: 0,
      timedOut: false,
    }));
    const planIo = createIoCapture();
    await runCli(["plan", "Auto approved", "--auto-approve"], {
      cwd: repoRoot,
      stdout: planIo.stdout,
      stderr: planIo.stderr,
      spawnPlanner: () => process.pid,
    });
    const runId = extractPlanRunId(planIo.getOut());
    let spawned: SpawnDaemonOptions | undefined;

    const io = createIoCapture();
    const code = await runCli(["_plan", runId, "--auto-approve", "--no-e2e-auto-heal"], {
      cwd: repoRoot,
      adapters,
      stdout: io.stdout,
      stderr: io.stderr,
      spawnDaemon: (opts) => {
        spawned = opts;
        return 424242;
      },
    });

    expect(code).toBe(0);
    expect(spawned?.cliOverrides.e2eAutoHeal).toBe(false);
  });

  test.each([
    { command: "approve", flag: "--no-e2e-auto-heal", configured: true, builderCalls: 0 },
    { command: "approve", flag: "--e2e-auto-heal", configured: false, builderCalls: 1 },
    { command: "resume", flag: "--no-e2e-auto-heal", configured: true, builderCalls: 0 },
  ])(
    "foreground $command $flag overrides engine.e2e_auto_heal",
    async ({ command, flag, configured, builderCalls }) => {
      const { repoRoot, runId } = await seedRun(
        command === "resume" ? { status: "partial_failure" } : {},
      );
      const globalConfigPath = join(createTempDir("pato-cli-cfg-e2e-"), "config.yaml");
      writeFileSync(
        globalConfigPath,
        JSON.stringify({
          engine: {
            worktree_root: createTempDir("pato-cli-wt-e2e-"),
            e2e_auto_heal: configured,
          },
          roles: { builder: { max_retries: 0 }, investigator: { max_steered_attempts: 0 } },
        }),
        "utf-8",
      );
      const gatesConfigPath = join(createTempDir("pato-cli-gates-e2e-"), "gates.yaml");
      writeFileSync(gatesConfigPath, JSON.stringify({ e2e_gates: ["false"] }), "utf-8");
      let builders = 0;
      const adapters = createMockPlannerAdapter((opts) => {
        if (opts.logPath.includes(".builder.")) {
          builders++;
        }
        return {
          rawOutput: JSON.stringify({ action: "block", root_cause: "stuck", guidance: "" }),
          exitCode: 0,
          timedOut: false,
        };
      });

      const io = createIoCapture();
      const code = await runCli([command, runId, "--foreground", flag], {
        cwd: repoRoot,
        globalConfigPath,
        gatesConfigPath,
        adapters,
        stdout: io.stdout,
        stderr: io.stderr,
      });

      expect(code).toBe(0);
      expect(io.getOut()).toContain("partial_failure");
      expect(builders).toBe(builderCalls);
    },
  );
});

describe("abort E2E healing cleanup", () => {
  test.each([
    { name: "single-repo", aliases: ["default"] },
    { name: "multi-repo", aliases: ["api", "web"] },
  ])("removes recorded $name heal worktrees and heal refs", async ({ aliases }) => {
    const runId = "20261229-070000-abort-e2e";
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });
    const worktreeRoot = createTempDir("pato-cli-wt-abort-e2e-");

    const heals = await Promise.all(
      aliases.map(async (alias) => {
        const repoRoot = await createTempGitRepo();
        const branch = `pato/${runId}/e2e-heal-${alias}-1`;
        const path = join(worktreeRoot, alias);
        await runGit(["worktree", "add", "-b", branch, path, "main"], repoRoot);
        // A detached worktree is only reachable through its recorded path.
        await runGit(["checkout", "--detach"], path);
        await runGit(["update-ref", `refs/pato/${runId}/e2e-review-${alias}-1`, "main"], repoRoot);
        const e2e = {
          status: "running" as const,
          results: [],
          healing: {
            phase: "building" as const,
            attempts: 1,
            investigated: false,
            worktree: { path, branch },
          },
        };
        return { alias, repoRoot, path, e2e };
      }),
    );
    const isMultiRepo = heals.length > 1;
    const repos = Object.fromEntries(
      heals.map(({ alias, repoRoot }) => [
        alias,
        { path: repoRoot, base_branch: "main", feature_branch: `feat/${runId}` },
      ]),
    );
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repos,
      status: "running",
      stage: "e2e_gates",
      pid: null,
      started_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      e2e_gates: isMultiRepo
        ? {
            status: "running",
            results: [],
            repos: Object.fromEntries(heals.map(({ alias, e2e }) => [alias, e2e])),
          }
        : heals[0]!.e2e,
      tasks: {},
    });

    const io = createIoCapture();
    const code = await runCli(["abort", runId], {
      cwd: createTempDir("pato-cli-abort-e2e-cwd-"),
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(io.getErr()).toBe("");
    expect(code).toBe(0);
    expect(io.getOut()).toContain(`cleaned up ${aliases.length} active worktree(s)`);
    for (const { repoRoot, path } of heals) {
      expect(existsSync(path)).toBe(false);
      const refs = await runGit(
        ["for-each-ref", `refs/pato/${runId}`, `refs/heads/pato/${runId}`],
        repoRoot,
      );
      expect(refs.stdout).toBe("");
    }
    const { e2e_gates: e2eGates } = readStateFile(join(runDir, "state.json"));
    const records = isMultiRepo ? Object.values(e2eGates.repos ?? {}) : [e2eGates];
    expect(records).toHaveLength(aliases.length);
    for (const record of records) {
      expect(record.healing?.worktree).toBeUndefined();
    }
  });
});
