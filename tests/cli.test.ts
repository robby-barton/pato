import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import loomExtension, {
  LOOM_SUBCOMMANDS,
  executeLoomCommand,
  splitShellArgs,
  type PiCommandContext,
  type PiExtensionAPI,
} from "../extensions/pi/index.ts";
import {
  getUsageText,
  isPidAlive,
  parseCliArgs,
  runCli,
  slugify,
  type SpawnDaemonOptions,
  type SpawnPlannerOptions,
} from "../src/cli.ts";
import {
  AdapterRegistry,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
} from "../src/engine/adapters/index.ts";
import {
  branchExists,
  createWorktree,
  ensureFeatureBranch,
  runGit,
} from "../src/engine/git.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import type {
  StateFile,
  StateFileInput,
  TasksFile,
  ThinkingLevel,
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

async function createTempGitRepo(): Promise<string> {
  const repoDir = createTempDir("loom-cli-repo-");
  await runGit(["init", "-b", "main"], repoDir);
  await runGit(["config", "user.email", "loom-test@example.com"], repoDir);
  await runGit(["config", "user.name", "Loom Test"], repoDir);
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
  runsDir = createTempDir("loom-cli-runs-");
  process.env.LOOM_RUNS_DIR = runsDir;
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
    expect(() => parseCliArgs(["approve", "r1", "--max-agents", "0"])).toThrow(
      /--max-agents/,
    );
    expect(() => parseCliArgs(["approve", "r1", "--max-gates", "abc"])).toThrow(
      /--max-gates/,
    );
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
    const levels: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
    for (const level of levels) {
      expect(parseCliArgs(["replan", "r1", "--thinking", level]).cliOverrides.thinking).toBe(
        level,
      );
    }
  });

  test("parseCliArgs rejects invalid --thinking values and lists valid levels", () => {
    expect(() => parseCliArgs(["plan", "x", "--thinking", "max"])).toThrow(
      '--thinking must be one of off, minimal, low, medium, high, xhigh, got "max"',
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
    expect(usage).toContain("off|minimal|low|medium|high|xhigh");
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
    const worktreeRoot = createTempDir("loom-cli-thinking-wt-");
    const globalConfigPath = join(createTempDir("loom-cli-thinking-cfg-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`, ...lines].join("\n"),
      "utf-8",
    );
    return globalConfigPath;
  }

  test("plan --foreground and replan pass the configured planner thinking level", async () => {
    const repoRoot = await createTempGitRepo();
    const globalConfigPath = writeGlobalConfig([
      "roles:",
      "  planner:",
      "    thinking: medium",
    ]);
    const seen: Array<ThinkingLevel | undefined> = [];
    const adapters = createThinkingRecorder(seen);

    const planIo = createIoCapture();
    const planCode = await runCli(
      ["plan", "Thinking plan", "--base", "main", "--foreground"],
      {
        cwd: repoRoot,
        globalConfigPath,
        adapters,
        stdout: planIo.stdout,
        stderr: planIo.stderr,
      },
    );
    expect(planCode).toBe(0);
    expect(seen).toEqual(["medium"]);
    const runId = planIo.getOut().match(/Run ID:\s+(\S+)/)![1]!;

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
    const runId = planIo.getOut().match(/Run ID:\s+(\S+)/)![1]!;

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
    const globalConfigPath = writeGlobalConfig([
      "roles:",
      "  planner:",
      "    thinking: medium",
    ]);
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
    const runId = planIo.getOut().match(/Run ID:\s+(\S+)/)![1]!;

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
    const runId = planIo.getOut().match(/Run ID:\s+(\S+)/)![1]!;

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

describe("CLI plan, replan, status, resume, abort", () => {
  test("plan -> replan -> status -> approve (--foreground) end-to-end with mock adapter", async () => {
    const repoRoot = await createTempGitRepo();
    const worktreeRoot = createTempDir("loom-cli-wt-");
    const globalConfigPath = join(createTempDir("loom-cli-cfg-"), "config.yaml");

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

    const gatesDir = join(repoRoot, ".loom");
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

      if (opts.systemPrompt.includes("implementation engineer")) {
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
    const runIdMatch = planIo.getOut().match(/Run ID:\s+(\S+)/);
    expect(runIdMatch).not.toBeNull();
    const runId = runIdMatch![1]!;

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

    // .loom/gates.yaml stays repo-local and no repo-local runs directory is created
    expect(existsSync(join(repoRoot, ".loom", "gates.yaml"))).toBe(true);
    expect(existsSync(join(repoRoot, ".loom", "runs"))).toBe(false);

    // 2. replan
    const replanIo = createIoCapture();
    const replanCode = await runCli(
      ["replan", runId, "Merge t1 and t2 into a single task"],
      {
        cwd: repoRoot,
        globalConfigPath,
        adapters,
        stdout: replanIo.stdout,
        stderr: replanIo.stderr,
      },
    );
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
    const worktreeRoot = createTempDir("loom-cli-wt-detached-");
    const globalConfigPath = join(createTempDir("loom-cli-cfg-detached-"), "config.yaml");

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
    const worktreeRoot = createTempDir("loom-cli-wt-abort-");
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
    const sleeperExited = new Promise<void>((resolve) =>
      sleeper.once("exit", () => resolve()),
    );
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

  test("plan from a nested subdirectory records the git repo root and creates private directories under LOOM_RUNS_DIR", async () => {
    const storageRoot = join(runsDir, "new-runs");
    process.env.LOOM_RUNS_DIR = storageRoot;
    const repoRoot = await createTempGitRepo();
    const nestedDir = join(repoRoot, "packages", "app", "src");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, "notes.md"), "Spec from nested cwd\n", "utf-8");

    mkdirSync(join(repoRoot, ".loom"), { recursive: true });
    writeFileSync(join(repoRoot, ".loom", "gates.yaml"), "gates: {}\n", "utf-8");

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

    const runId = io.getOut().match(/Run ID:\s+(\S+)/)![1]!;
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

    const plannedTasks = JSON.parse(
      readFileSync(join(runDir, "tasks.json"), "utf-8"),
    ) as TasksFile;
    expect(plannedTasks.repo_root).toBe(repoRoot);
    expect(readStateFile(join(runDir, "state.json")).repo_root).toBe(repoRoot);

    // .loom/gates.yaml stays repo-local; runs never land in the repo
    expect(existsSync(join(repoRoot, ".loom", "gates.yaml"))).toBe(true);
    expect(existsSync(join(repoRoot, ".loom", "runs"))).toBe(false);
  });

  test("status works from a cwd outside the target git repo", async () => {
    const repoRoot = await createTempGitRepo();
    const outsideCwd = createTempDir("loom-cli-outside-status-");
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
    const outsideCwd = createTempDir("loom-cli-outside-approve-");
    const worktreeRoot = createTempDir("loom-cli-wt-outside-approve-");
    const globalConfigPath = join(createTempDir("loom-cli-cfg-outside-approve-"), "config.yaml");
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
    const outsideCwd = createTempDir("loom-cli-outside-resume-");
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
    const outsideCwd = createTempDir("loom-cli-outside-abort-");
    const worktreeRoot = createTempDir("loom-cli-wt-outside-abort-");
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
      const firstRunId = firstIo.getOut().match(/Run ID:\s+(\S+)/)![1]!;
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
      const secondRunId = secondIo.getOut().match(/Run ID:\s+(\S+)/)![1]!;

      expect(secondRunId).not.toBe(firstRunId);
      expect(existsSync(join(runsDir, secondRunId, "tasks.json"))).toBe(true);
      expect(readFileSync(join(firstRunDir, "spec.md"), "utf-8")).toBe(firstSpec);
      expect(
        (JSON.parse(readFileSync(join(firstRunDir, "tasks.json"), "utf-8")) as TasksFile)
          .run_id,
      ).toBe(firstRunId);
    } finally {
      setSystemTime();
    }
  });

  test("approve passes an absolute LOOM_RUNS_DIR to a detached daemon when runsDir is relative", async () => {
    const repoRoot = await createTempGitRepo();
    const worktreeRoot = createTempDir("loom-cli-wt-relative-");
    const globalConfigPath = join(createTempDir("loom-cli-cfg-relative-"), "config.yaml");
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
    const outsideCwd = createTempDir("loom-cli-relative-cfg-outside-");
    const worktreeRoot = join(createTempDir("loom-cli-relative-cfg-wt-"), "worktrees");
    const configDir = createTempDir("loom-cli-relative-cfg-");
    const globalConfigPath = join(configDir, "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`].join("\n"),
      "utf-8",
    );
    const markerPath = join(createTempDir("loom-cli-relative-cfg-marker-"), "ran");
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
    const outsideCwd = createTempDir("loom-cli-abort-legacy-outside-");
    const runId = "20261227-170100-abort-legacy";
    const runDir = join(runsDir, runId);
    mkdirSync(runDir, { recursive: true });

    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
    });
    const sleeperExited = new Promise<void>((resolve) =>
      sleeper.once("exit", () => resolve()),
    );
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

  test("plan, replan, foreground approve and resume honor LOOM_GLOBAL_CONFIG", async () => {
    const repoRoot = await createTempGitRepo();
    const worktreeRoot = createTempDir("loom-cli-envcfg-wt-");
    const globalConfigPath = join(createTempDir("loom-cli-envcfg-"), "config.yaml");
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
    process.env.LOOM_GLOBAL_CONFIG = globalConfigPath;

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
      if (opts.systemPrompt.includes("implementation engineer")) {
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
    const runId = planIo.getOut().match(/Run ID:\s+(\S+)/)![1]!;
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

  test("detached approve and _daemon use the LOOM_GLOBAL_CONFIG resolved from env", async () => {
    const repoRoot = await createTempGitRepo();
    const outsideCwd = createTempDir("loom-cli-envcfg-outside-");
    const worktreeRoot = createTempDir("loom-cli-envcfg-daemon-wt-");
    const globalConfigPath = join(createTempDir("loom-cli-envcfg-daemon-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`].join("\n"),
      "utf-8",
    );
    process.env.LOOM_GLOBAL_CONFIG = globalConfigPath;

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
      if (opts.systemPrompt.includes("implementation engineer")) {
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
    const outsideCwd = createTempDir("loom-cli-abort-relative-outside-");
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

  test("executeLoomCommand returns stdout on success and formatted stderr on failure", () => {
    const okRes = executeLoomCommand(["status"], {
      cwd: "/tmp",
      execSyncFn: (file, args) => {
        expect(file).toBe("loom");
        expect(args).toEqual(["status"]);
        return "Run: 2026-test\nStatus: completed\n";
      },
    });
    expect(okRes).toEqual({
      ok: true,
      output: "Run: 2026-test\nStatus: completed",
      exitCode: 0,
    });

    const errRes = executeLoomCommand(["approve", "missing"], {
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
    expect(errRes.output).toContain("loom approve failed (exit 1):");
    expect(errRes.output).toContain('Run "missing" not found');
  });

  test("registers /loom command with completions and forwards valid subcommands", async () => {
    let registeredName = "";
    let registeredOpts:
      | Parameters<PiExtensionAPI["registerCommand"]>[1]
      | undefined;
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

    loomExtension(mockPi);

    expect(registeredName).toBe("loom");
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
    expect(LOOM_SUBCOMMANDS).toEqual([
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
    expect(sentMessages[0]?.customType).toBe("loom");
    expect(sentMessages[0]?.content).toContain("Usage: /loom <subcommand>");

    // Unknown subcommand -> error message
    await registeredOpts!.handler("_daemon r1", ctx);
    expect(sentMessages[1]?.content).toContain('Unknown /loom subcommand "_daemon"');
  });
});
