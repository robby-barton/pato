import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import loomExtension, {
  LOOM_SUBCOMMANDS,
  executeLoomCommand,
  splitShellArgs,
  type PiCommandContext,
  type PiExtensionAPI,
} from "../extensions/pi/index.ts";
import {
  isPidAlive,
  parseCliArgs,
  runCli,
  slugify,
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
import type { StateFile, StateFileInput, TasksFile } from "../src/schemas.ts";

const tempDirs: string[] = [];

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
  return repoDir;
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

afterEach(() => {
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
    const planCode = await runCli(["plan", "Add hello file", "--base", "main"], {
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

    const runDir = join(repoRoot, ".loom", "runs", runId);
    expect(existsSync(join(runDir, "spec.md"))).toBe(true);
    expect(existsSync(join(runDir, "tasks.json"))).toBe(true);
    expect(existsSync(join(runDir, "plan.md"))).toBe(true);
    expect(existsSync(join(runDir, "state.json"))).toBe(true);

    // Overlapping files in t1 and t2 should have been auto-serialized
    const plannedTasks = JSON.parse(readFileSync(join(runDir, "tasks.json"), "utf-8")) as TasksFile;
    expect(plannedTasks.tasks[1]!.depends_on).toEqual(["t1"]);
    expect(readStateFile(join(runDir, "state.json")).status).toBe("awaiting_approval");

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
    const runDir = join(repoRoot, ".loom", "runs", runId);
    mkdirSync(join(runDir, "logs"), { recursive: true });

    // Empty tasks list so real detached `_daemon` finishes cleanly without invoking `pi`
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      tasks: [],
    };
    const initialState: StateFileInput = {
      run_id: runId,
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
    expect(existsSync(join(runDir, "logs", "daemon.log"))).toBe(true);
    const daemonLog = readFileSync(join(runDir, "logs", "daemon.log"), "utf-8");
    expect(daemonLog).toContain(`Daemon started for run "${runId}"`);
    expect(daemonLog).toContain("with status: completed");
  });

  test("status accurately distinguishes live vs exited daemon PIDs", async () => {
    const repoRoot = await createTempGitRepo();
    const runId = "20261227-130000-pid-check";
    const runDir = join(repoRoot, ".loom", "runs", runId);
    mkdirSync(runDir, { recursive: true });

    // Spawn a short-lived background process to get a real live PID, then terminate it
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
      stdio: "ignore",
    });
    const livePid = sleeper.pid!;

    try {
      const state: StateFileInput = {
        run_id: runId,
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
    const runDir = join(repoRoot, ".loom", "runs", runId);
    mkdirSync(runDir, { recursive: true });

    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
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
    const runDir = join(repoRoot, ".loom", "runs", runId);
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
