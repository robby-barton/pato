import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { basename, isAbsolute, join, resolve } from "node:path";
import { isPidAlive, runCli } from "../src/cli.ts";
import {
  AdapterRegistry,
  type AgentAdapter,
  type AgentRunOptions,
  type AgentRunResult,
  buildPiArgs,
  createDefaultAdapterRegistry,
  extractAssistantTextFromPiJsonl,
  PiAdapter,
  parseOrRepairStructuredOutput,
  parseStructuredOutput,
  StructuredOutputError,
} from "../src/engine/adapters/index.ts";
import { computeE2eGateFingerprint } from "../src/engine/e2e-baseline.ts";
import { runGit } from "../src/engine/git.ts";
import { getE2eRepoKey } from "../src/engine/logs-discovery.ts";
import { runPlanner } from "../src/engine/planner.ts";
import { defaultPrCommandRunner, type PrCommandRunner } from "../src/engine/pr.ts";
import {
  createInitialState,
  type RunOrchestratorOptions,
  readStateFile,
  runOrchestrator,
  Semaphore,
  writeStateAtomic,
} from "../src/engine/runner.ts";
import {
  InvestigatorOutputSchema,
  type PatoConfig,
  PlannerOutputSchema,
  ReviewerOutputSchema,
  type TasksFile,
  type ThinkingLevel,
} from "../src/schemas.ts";

const tempDirs: string[] = [];
const originalPatoRunsDir = process.env.PATO_RUNS_DIR;
let runsDir = "";

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  runsDir = makeTempDir("pato-runner-runs-");
  process.env.PATO_RUNS_DIR = runsDir;
});

async function initTempRepo(): Promise<{
  base: string;
  repoRoot: string;
  worktreeRoot: string;
  runDir: string;
}> {
  const base = makeTempDir("pato-runner-test-");
  const repoRoot = join(base, "repo");
  const worktreeRoot = join(base, "worktrees");
  const runDir = join(runsDir, "20261227-120000-test");
  mkdirSync(repoRoot, { recursive: true });
  mkdirSync(runDir, { recursive: true });

  await runGit(["init", "-b", "main"], repoRoot);
  await runGit(["config", "user.name", "Pato Test"], repoRoot);
  await runGit(["config", "user.email", "pato@example.com"], repoRoot);

  writeFileSync(join(repoRoot, "README.md"), "# Pato Runner Test\n", "utf-8");
  writeFileSync(join(repoRoot, "AGENTS.md"), "Always write clean code.\n", "utf-8");
  writeFileSync(join(repoRoot, ".gitignore"), ".pato/\n", "utf-8");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", "initial commit"], repoRoot);

  // Git reports canonical paths (resolving symlinks such as /var -> /private/var on macOS).
  return { base, repoRoot: realpathSync(repoRoot), worktreeRoot, runDir };
}

function makeTestConfig(
  worktreeRoot: string,
  overrides?: {
    maxAgents?: number;
    maxGates?: number;
    builderMaxRetries?: number;
    maxSteeredAttempts?: number;
    gates?: Record<string, string[]>;
    e2eGates?: string[];
    e2eAutoHeal?: boolean;
  },
): PatoConfig {
  return {
    engine: {
      max_concurrent_agents: overrides?.maxAgents ?? 4,
      max_concurrent_gates: overrides?.maxGates ?? 2,
      worktree_root: worktreeRoot,
      auto_approve: false,
      auto_pr: false,
      e2e_auto_heal: overrides?.e2eAutoHeal ?? true,
    },
    defaults: {
      harness: "mock",
      max_turns: 10,
      idle_timeout_sec: 30,
      context_files: ["AGENTS.md"],
    },
    roles: {
      planner: {
        harness: "mock",
        model: "mock/planner",
        tools: ["read", "grep", "find"],
        mcp_tools: [],
        max_turns: 10,
        idle_timeout_sec: 30,
      },
      builder: {
        harness: "mock",
        model: "mock/builder",
        tools: ["read", "write", "edit", "bash"],
        mcp_tools: [],
        max_turns: 10,
        idle_timeout_sec: 30,
        max_retries: overrides?.builderMaxRetries ?? 1,
      },
      investigator: {
        harness: "mock",
        model: "mock/investigator",
        tools: ["read", "grep", "find"],
        mcp_tools: [],
        max_turns: 10,
        idle_timeout_sec: 30,
        max_steered_attempts: overrides?.maxSteeredAttempts ?? 1,
      },
      reviewer: {
        harness: "mock",
        model: "mock/reviewer",
        tools: ["read", "grep"],
        mcp_tools: [],
        max_turns: 10,
        idle_timeout_sec: 30,
      },
    },
    worktree_setup: [],
    gates: overrides?.gates ?? {},
    e2e_gates: overrides?.e2eGates ?? [],
  };
}

function writeRunFiles(runDir: string, tasksFile: TasksFile, spec = "# Spec\nBuild features.\n") {
  writeFileSync(join(runDir, "spec.md"), spec, "utf-8");
  writeFileSync(join(runDir, "tasks.json"), JSON.stringify(tasksFile, null, 2), "utf-8");
}

function detectRoleFromLogPath(logPath: string): {
  taskId: string;
  role: "builder" | "investigator" | "reviewer";
  attempt: number;
} {
  const filename = logPath.split("/").pop() ?? "";
  const match = filename.match(/^(.+)\.(builder|investigator|reviewer)\.(\d+)\.jsonl$/);
  if (!match) {
    throw new Error(`Unexpected logPath format: ${logPath}`);
  }
  return {
    taskId: match[1]!,
    role: match[2] as "builder" | "investigator" | "reviewer",
    attempt: Number(match[3]),
  };
}

afterEach(() => {
  if (originalPatoRunsDir === undefined) {
    delete process.env.PATO_RUNS_DIR;
  } else {
    process.env.PATO_RUNS_DIR = originalPatoRunsDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseStructuredOutput & AdapterRegistry", () => {
  test("extracts plain JSON, fenced ```json blocks, and prose-embedded JSON", () => {
    const plain = parseStructuredOutput('{"approved": true, "issues": []}', ReviewerOutputSchema);
    expect(plain).toEqual({ approved: true, issues: [] });

    const fenced = parseStructuredOutput(
      'Here is my diagnosis:\n```json\n{"action": "steer", "root_cause": "missing export", "guidance": "export foo"}\n```\nDone.',
      InvestigatorOutputSchema,
    );
    expect(fenced).toEqual({
      action: "steer",
      root_cause: "missing export",
      guidance: "export foo",
    });

    const embedded = parseStructuredOutput(
      'After checking the diff: {"approved": false, "issues": ["Missing edge case"]} thanks!',
      ReviewerOutputSchema,
    );
    expect(embedded).toEqual({
      approved: false,
      issues: ["Missing edge case"],
    });
  });

  test("parses valid JSON containing normal escape sequences unchanged", () => {
    const output = '{"approved": false, "issues": ["line\\nbreak", "tab\\there"]}';
    expect(parseStructuredOutput(output, ReviewerOutputSchema)).toEqual({
      approved: false,
      issues: ["line\nbreak", "tab\there"],
    });
  });

  test("repairs unrecognized escapes while preserving valid escapes in the same string", () => {
    const output =
      'Review: {"approved": false, "issues": ["see \\"\\`pato\\`\\" at \\u002Ftmp\\."]}';
    expect(parseStructuredOutput(output, ReviewerOutputSchema)).toEqual({
      approved: false,
      issues: ['see "`pato`" at /tmp.'],
    });
  });

  test("preserves a valid escaped backslash followed by a backtick, standalone and during repair", () => {
    // Standalone: `\\` followed by a literal backtick parses without repair.
    const standalone = '{"approved": false, "issues": ["path: C:\\\\`name`"]}';
    expect(parseStructuredOutput(standalone, ReviewerOutputSchema)).toEqual({
      approved: false,
      issues: ["path: C:\\`name`"],
    });

    // During repair: an invalid escape elsewhere must not break the `\\` pair.
    const duringRepair =
      '{"approved": false, "issues": ["path: C:\\\\`name`", "use \\`pato\\` to start"]}';
    expect(parseStructuredOutput(duringRepair, ReviewerOutputSchema)).toEqual({
      approved: false,
      issues: ["path: C:\\`name`", "use `pato` to start"],
    });
  });

  test("recovers a missing comma between properties via jsonrepair", () => {
    const output = '{"approved": false "issues": ["use \\`pato\\`"]}';
    expect(parseStructuredOutput(output, ReviewerOutputSchema)).toEqual({
      approved: false,
      issues: ["use `pato`"],
    });
  });

  test("recovers unescaped double quotes inside shell snippets in a fenced ```json planner block", () => {
    // Modeled on the real planner failure: Markdown shell snippets such as
    // `git rev-parse --short "$GITHUB_SHA"` emitted inside JSON string values
    // without escaping the inner double quotes.
    const broken = [
      "Here is the plan:",
      "",
      "```json",
      "{",
      '  "run_id": "20261227-120000-test",',
      '  "base_branch": "main",',
      '  "feature_branch": "feat/20261227-120000-test",',
      '  "tasks": [',
      "    {",
      '      "id": "t1",',
      '      "title": "Fix release script",',
      '      "instructions": "Use `git rev-parse --short "$GITHUB_SHA"` to record the sha, then `mv -f "$INSTALL_DIR/.pato.tmp.$$" "$INSTALL_DIR/pato"` to move the binary.",',
      '      "acceptance_criteria": ["binary is replaced atomically"]',
      "    }",
      "  ]",
      "}",
      "```",
      "",
      "Done.",
    ].join("\n");

    const parsed = parseStructuredOutput(broken, PlannerOutputSchema);
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0]!.instructions).toContain('git rev-parse --short "$GITHUB_SHA"');
    expect(parsed.tasks[0]!.instructions).toContain(
      'mv -f "$INSTALL_DIR/.pato.tmp.$$" "$INSTALL_DIR/pato"',
    );
  });

  test("surfaces the underlying JSON.parse error detail in StructuredOutputError.message", () => {
    try {
      parseStructuredOutput('{"approved": \\false, "issues": []}', ReviewerOutputSchema);
      throw new Error("expected parseStructuredOutput to throw");
    } catch (err) {
      expect(err).toBeInstanceOf(StructuredOutputError);
      expect((err as Error).message).toMatch(/^Failed to parse valid JSON from agent output: /);
      expect((err as Error).message).toContain("Unrecognized token");
    }
  });

  test("still throws for genuinely malformed JSON", () => {
    const malformed = [
      '{"approved": \\false, "issues": []}', // Backslash outside a string.
      '{"approved": false, "issues": ["\\u12\\34"]}', // Malformed Unicode escape.
    ];
    for (const output of malformed) {
      expect(() => parseStructuredOutput(output, ReviewerOutputSchema)).toThrow(
        /Failed to parse valid JSON from agent output/,
      );
    }
  });

  test("throws StructuredOutputError when JSON is missing or invalid for schema", () => {
    expect(() => parseStructuredOutput("No json here at all", ReviewerOutputSchema)).toThrow(
      StructuredOutputError,
    );

    expect(() =>
      parseStructuredOutput('{"action": "invalid_action"}', InvestigatorOutputSchema),
    ).toThrow(StructuredOutputError);
  });

  test("AdapterRegistry resolves registered adapters and rejects unknown names", () => {
    const registry = createDefaultAdapterRegistry();
    expect(registry.has("pi")).toBe(true);
    expect(registry.get("pi").name).toBe("pi");
    expect(() => registry.get("nonexistent")).toThrow(/Unknown agent adapter harness/);
  });
});

describe("parseOrRepairStructuredOutput", () => {
  interface RepairCallOptions {
    adapter: AgentAdapter;
    cwd: string;
    model: string;
    idleTimeoutSec: number;
    thinking?: ThinkingLevel;
    systemPrompt: string;
    repairLogPath: string;
    signal?: AbortSignal;
  }

  const makeRepairOptions = (
    adapter: AgentAdapter,
    overrides: Partial<RepairCallOptions> = {},
  ): RepairCallOptions => ({
    adapter,
    cwd: "/tmp",
    model: "test-model",
    idleTimeoutSec: 10,
    systemPrompt: "review",
    repairLogPath: "/tmp/logs/planner-repair.jsonl",
    ...overrides,
  });

  test("runs a 1-turn no-tool repair turn when JSON parsing fails on the first call", async () => {
    const calls: AgentRunOptions[] = [];
    const adapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        calls.push(opts);
        // The adapter is only invoked for the repair turn; the initial parse
        // failure comes from the raw output passed in.
        return {
          rawOutput: '{"approved": true, "issues": []}',
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const result = await parseOrRepairStructuredOutput(
      'no json here: {"approved": \\false}',
      ReviewerOutputSchema,
      makeRepairOptions(adapter),
    );

    expect(result).toEqual({ approved: true, issues: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tools).toEqual([]);
    expect(calls[0]!.mcpTools).toEqual([]);
    expect(calls[0]!.maxTurns).toBe(1);
    expect(calls[0]!.logPath).toBe("/tmp/logs/planner-repair.jsonl");
    expect(calls[0]!.systemPrompt).toBe("review");
    expect(calls[0]!.prompt).toContain("Parse error");
    expect(calls[0]!.prompt).toContain('no json here: {"approved": \\false}');
  });

  test("runs the repair turn when the first output parses but fails schema validation", async () => {
    const calls: AgentRunOptions[] = [];
    const adapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        calls.push(opts);
        return {
          rawOutput: '{"approved": true, "issues": []}',
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const result = await parseOrRepairStructuredOutput(
      '{"approved": "not-a-boolean"}',
      ReviewerOutputSchema,
      makeRepairOptions(adapter),
    );

    expect(result).toEqual({ approved: true, issues: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.prompt).toContain("schema validation");
  });

  test("preserves the original parse error when the repair turn exits non-zero or times out", async () => {
    const failing: AgentAdapter = {
      name: "mock",
      async run(): Promise<AgentRunResult> {
        return { rawOutput: "boom", exitCode: 1, timedOut: false };
      },
    };
    const exitErr = await parseOrRepairStructuredOutput(
      '{"approved": \\false, "issues": []}',
      ReviewerOutputSchema,
      makeRepairOptions(failing),
    ).catch((err: unknown) => err);
    expect(exitErr).toBeInstanceOf(StructuredOutputError);
    expect((exitErr as Error).message).toMatch(/^Failed to parse valid JSON from agent output/);
    expect((exitErr as Error).message).toContain("exited with code 1");

    const timingOut: AgentAdapter = {
      name: "mock",
      async run(): Promise<AgentRunResult> {
        return { rawOutput: "", exitCode: 0, timedOut: true };
      },
    };
    const timeoutErr = await parseOrRepairStructuredOutput(
      '{"approved": \\false, "issues": []}',
      ReviewerOutputSchema,
      makeRepairOptions(timingOut),
    ).catch((err: unknown) => err);
    expect(timeoutErr).toBeInstanceOf(StructuredOutputError);
    expect((timeoutErr as Error).message).toMatch(/^Failed to parse valid JSON from agent output/);
    expect((timeoutErr as Error).message).toContain("timed out");
  });

  test("propagates abort errors thrown by the repair turn", async () => {
    const controller = new AbortController();
    const abortErr = new Error("Planner aborted");
    abortErr.name = "AbortError";
    const adapter: AgentAdapter = {
      name: "mock",
      async run(): Promise<AgentRunResult> {
        controller.abort();
        throw abortErr;
      },
    };

    await expect(
      parseOrRepairStructuredOutput(
        '{"approved": \\false, "issues": []}',
        ReviewerOutputSchema,
        makeRepairOptions(adapter, { signal: controller.signal }),
      ),
    ).rejects.toBe(abortErr);
  });

  test("surfaces the original error when the repaired output also fails to parse", async () => {
    const adapter: AgentAdapter = {
      name: "mock",
      async run(): Promise<AgentRunResult> {
        return { rawOutput: "still not json", exitCode: 0, timedOut: false };
      },
    };

    const err = await parseOrRepairStructuredOutput(
      '{"approved": \\false, "issues": []}',
      ReviewerOutputSchema,
      makeRepairOptions(adapter),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(StructuredOutputError);
    expect((err as Error).message).toMatch(/^Failed to parse valid JSON from agent output/);
    expect((err as Error).message).toContain("Repair turn output also failed");
  });
});

describe("PiAdapter", () => {
  test("builds headless pi CLI args with isolation flags, --no-mcp by default, tools, model, and system prompt file path (never raw prompt text)", () => {
    const args = buildPiArgs({
      cwd: "/tmp",
      model: "openrouter/anthropic/claude-sonnet-4",
      tools: ["read", "grep"],
      systemPrompt: "Be strict.",
      appendSystemPrompt: "Extra rule.",
      prompt: "- Check this",
      maxTurns: 10,
      idleTimeoutSec: 30,
      logPath: "/tmp/run-1/logs/t1.reviewer.1.jsonl",
    });

    expect(args).toEqual([
      "-p",
      "--mode",
      "json",
      "--no-session",
      "--no-extensions",
      "--no-skills",
      "--no-context-files",
      "--model",
      "openrouter/anthropic/claude-sonnet-4",
      "--no-mcp",
      "--tools",
      "read,grep",
      "--system-prompt",
      "/tmp/run-1/prompts/t1.reviewer.1.system.md",
      "--append-system-prompt",
      "/tmp/run-1/prompts/t1.reviewer.1.append-system.1.md",
    ]);
    expect(args).not.toContain("Be strict.");
    expect(args).not.toContain("Extra rule.");
    expect(args).not.toContain("- Check this");
    expect(args).not.toContain("--");
  });

  test("passes --no-mcp and --no-tools when both tools and mcpTools are empty", () => {
    const args = buildPiArgs({
      cwd: "/tmp",
      model: "test-model",
      tools: [],
      mcpTools: [],
      systemPrompt: "",
      prompt: "hello",
      maxTurns: 5,
      idleTimeoutSec: 30,
      logPath: "/tmp/out.jsonl",
    });

    expect(args).toContain("--no-extensions");
    expect(args).toContain("--no-skills");
    expect(args).toContain("--no-context-files");
    expect(args).toContain("--no-mcp");
    expect(args).toContain("--no-tools");
    expect(args).not.toContain("--tools");
  });

  test("omits --no-mcp and appends mcpTools to --tools when mcpTools is non-empty", () => {
    const args = buildPiArgs({
      cwd: "/tmp",
      model: "test-model",
      tools: ["read", "grep"],
      mcpTools: ["mcp__linear__list_issues", "mcp__github__get_pr"],
      systemPrompt: "Review PRs.",
      prompt: "check",
      maxTurns: 5,
      idleTimeoutSec: 30,
      logPath: "/tmp/out.jsonl",
    });

    expect(args).toContain("--no-extensions");
    expect(args).toContain("--no-skills");
    expect(args).toContain("--no-context-files");
    expect(args).not.toContain("--no-mcp");
    expect(args).not.toContain("--no-tools");

    const toolsIdx = args.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(args[toolsIdx + 1]).toBe("read,grep,mcp__linear__list_issues,mcp__github__get_pr");
  });

  test("uses --tools with only mcpTools when built-in tools is empty", () => {
    const args = buildPiArgs({
      cwd: "/tmp",
      model: "test-model",
      tools: [],
      mcpTools: ["mcp__docs__search"],
      systemPrompt: "",
      prompt: "search",
      maxTurns: 5,
      idleTimeoutSec: 30,
      logPath: "/tmp/out.jsonl",
    });

    expect(args).not.toContain("--no-mcp");
    expect(args).not.toContain("--no-tools");
    const toolsIdx = args.indexOf("--tools");
    expect(toolsIdx).toBeGreaterThan(-1);
    expect(args[toolsIdx + 1]).toBe("mcp__docs__search");
  });

  test("enforces maxTurns by terminating child process when assistant turn_end events reach limit", async () => {
    const dir = makeTempDir("pato-pi-max-turns-");
    const logPath = join(dir, "logs", "max-turns.jsonl");
    const turnEvent = JSON.stringify({
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "step" }] },
      toolResults: [],
    });

    const adapter = new PiAdapter({
      executable: "sh",
      hardKillGraceMs: 200,
      buildArgs: () => [
        "-c",
        `printf '%s\\n' '${turnEvent}'; printf '%s\\n' '${turnEvent}'; sleep 10`,
      ],
    });

    const startedAt = Date.now();
    const result = await adapter.run({
      cwd: dir,
      model: "test-model",
      tools: ["read"],
      systemPrompt: "",
      prompt: "loop",
      maxTurns: 2,
      idleTimeoutSec: 10,
      logPath,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(3_000);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
    const logContents = readFileSync(logPath, "utf-8");
    expect(logContents).toContain('"type":"pato_max_turns_exceeded"');
    expect(logContents).toContain('"maxTurns":2');
    expect(logContents).toContain('"turns":2');
  });

  test("escalates to SIGKILL when child ignores SIGTERM after reaching maxTurns", async () => {
    const dir = makeTempDir("pato-pi-max-turns-sigkill-");
    const logPath = join(dir, "logs", "max-turns-sigkill.jsonl");
    const turnEvent = JSON.stringify({
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "step" }] },
      toolResults: [],
    });

    const adapter = new PiAdapter({
      executable: "sh",
      hardKillGraceMs: 120,
      buildArgs: () => ["-c", `trap '' TERM; printf '%s\\n' '${turnEvent}'; sleep 10`],
    });

    const startedAt = Date.now();
    const result = await adapter.run({
      cwd: dir,
      model: "test-model",
      tools: [],
      systemPrompt: "",
      prompt: "stubborn",
      maxTurns: 1,
      idleTimeoutSec: 10,
      logPath,
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(100);
    expect(elapsedMs).toBeLessThan(3_000);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(readFileSync(logPath, "utf-8")).toContain('"type":"pato_max_turns_exceeded"');
  });

  test("does not terminate when assistant turn events stay below maxTurns", async () => {
    const dir = makeTempDir("pato-pi-under-max-turns-");
    const logPath = join(dir, "logs", "under-max-turns.jsonl");
    const turnEvent = JSON.stringify({
      type: "turn_end",
      message: { role: "assistant", content: [{ type: "text", text: "done" }] },
      toolResults: [],
    });
    const msgEvent = JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: '{"approved": true, "issues": []}' }],
      },
    });

    const adapter = new PiAdapter({
      executable: "sh",
      buildArgs: () => ["-c", `printf '%s\\n%s\\n' '${msgEvent}' '${turnEvent}'`],
    });

    const result = await adapter.run({
      cwd: dir,
      model: "test-model",
      tools: ["read"],
      systemPrompt: "",
      prompt: "quick",
      maxTurns: 2,
      idleTimeoutSec: 10,
      logPath,
    });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(readFileSync(logPath, "utf-8")).not.toContain('"type":"pato_max_turns_exceeded"');
  });

  test("extracts assistant text from Pi JSONL event stream and writes JSONL log file", async () => {
    const dir = makeTempDir("pato-pi-adapter-");
    const logPath = join(dir, "logs", "t1.reviewer.1.jsonl");
    const event = JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: '```json\n{"approved": true, "issues": []}\n```',
          },
        ],
      },
    });

    const adapter = new PiAdapter({
      executable: "sh",
      buildArgs: () => ["-c", `printf '%s\\n' '${event}'`],
    });

    const result = await adapter.run({
      cwd: dir,
      model: "test-model",
      tools: ["read"],
      systemPrompt: "review",
      prompt: "diff",
      maxTurns: 5,
      idleTimeoutSec: 10,
      logPath,
    });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(existsSync(logPath)).toBe(true);
    expect(readFileSync(logPath, "utf-8")).toContain('"type":"message_end"');

    const parsed = parseStructuredOutput(result.rawOutput, ReviewerOutputSchema);
    expect(parsed).toEqual({ approved: true, issues: [] });
  });

  test("enforces idleTimeoutSec by terminating idle child process and logging timeout", async () => {
    const dir = makeTempDir("pato-pi-timeout-");
    const logPath = join(dir, "logs", "timeout.jsonl");

    const adapter = new PiAdapter({
      executable: "sh",
      hardKillGraceMs: 100,
      buildArgs: () => ["-c", "sleep 10"],
    });

    const result = await adapter.run({
      cwd: dir,
      model: "test-model",
      tools: [],
      systemPrompt: "",
      prompt: "hang",
      maxTurns: 5,
      idleTimeoutSec: 0.15,
      logPath,
    });

    expect(result.timedOut).toBe(true);
    expect(readFileSync(logPath, "utf-8")).toContain('"type":"pato_idle_timeout"');
  });

  test("aborting signal terminates child process group including background grandchildren", async () => {
    const dir = makeTempDir("pato-pi-abort-");
    const logPath = join(dir, "logs", "abort.jsonl");
    const grandchildPidPath = join(dir, "grandchild.pid");

    const adapter = new PiAdapter({
      executable: "sh",
      hardKillGraceMs: 200,
      buildArgs: () => ["-c", `sleep 10 & echo $! > ${JSON.stringify(grandchildPidPath)}; wait`],
    });

    const controller = new AbortController();
    const runPromise = adapter.run({
      cwd: dir,
      model: "test-model",
      tools: [],
      systemPrompt: "",
      prompt: "hang",
      maxTurns: 5,
      idleTimeoutSec: 30,
      logPath,
      signal: controller.signal,
    });

    const startDeadline = Date.now() + 2_000;
    while (true) {
      if (existsSync(grandchildPidPath)) {
        const rawPid = readFileSync(grandchildPidPath, "utf-8").trim();
        if (rawPid.length > 0) {
          break;
        }
      }
      if (Date.now() > startDeadline) {
        throw new Error("background grandchild did not start");
      }
      await Bun.sleep(10);
    }
    const grandchildPid = Number(readFileSync(grandchildPidPath, "utf-8").trim());
    expect(isPidAlive(grandchildPid)).toBe(true);

    controller.abort();
    const result = await runPromise;

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);

    const deadDeadline = Date.now() + 2_000;
    while (isPidAlive(grandchildPid) && Date.now() < deadDeadline) {
      await Bun.sleep(10);
    }
    expect(isPidAlive(grandchildPid)).toBe(false);
    expect(readFileSync(logPath, "utf-8")).toContain('"type":"pato_aborted"');
  });

  test("escalates to SIGKILL when child ignores SIGTERM after abort", async () => {
    const dir = makeTempDir("pato-pi-abort-sigkill-");
    const logPath = join(dir, "logs", "abort-sigkill.jsonl");
    const readyPath = join(dir, "ready");

    const adapter = new PiAdapter({
      executable: "sh",
      hardKillGraceMs: 120,
      buildArgs: () => ["-c", `trap '' TERM; echo ready > ${JSON.stringify(readyPath)}; sleep 10`],
    });

    const controller = new AbortController();
    const runPromise = adapter.run({
      cwd: dir,
      model: "test-model",
      tools: [],
      systemPrompt: "",
      prompt: "stubborn",
      maxTurns: 5,
      idleTimeoutSec: 30,
      logPath,
      signal: controller.signal,
    });

    const startDeadline = Date.now() + 2_000;
    while (!existsSync(readyPath) && Date.now() < startDeadline) {
      await Bun.sleep(10);
    }
    expect(existsSync(readyPath)).toBe(true);

    const abortAt = Date.now();
    controller.abort();
    const result = await runPromise;
    const elapsedMs = Date.now() - abortAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(100);
    expect(elapsedMs).toBeLessThan(3_000);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(readFileSync(logPath, "utf-8")).toContain('"type":"pato_aborted"');
  });

  test("kills a grandchild that ignores SIGTERM and redirects output after the direct child closes", async () => {
    const dir = makeTempDir("pato-pi-abort-grandchild-sigkill-");
    const logPath = join(dir, "logs", "abort-grandchild-sigkill.jsonl");
    const grandchildPidPath = join(dir, "grandchild.pid");

    const adapter = new PiAdapter({
      executable: "sh",
      hardKillGraceMs: 150,
      buildArgs: () => [
        "-c",
        `(trap '' TERM; exec sleep 10) >/dev/null 2>&1 & echo $! > ${JSON.stringify(grandchildPidPath)}; sleep 10`,
      ],
    });

    const controller = new AbortController();
    const runPromise = adapter.run({
      cwd: dir,
      model: "test-model",
      tools: [],
      systemPrompt: "",
      prompt: "hang with stubborn tool",
      maxTurns: 5,
      idleTimeoutSec: 30,
      logPath,
      signal: controller.signal,
    });

    const startDeadline = Date.now() + 2_000;
    while (!existsSync(grandchildPidPath)) {
      if (Date.now() > startDeadline) {
        throw new Error("stubborn grandchild did not start");
      }
      await Bun.sleep(10);
    }
    const grandchildPid = Number(readFileSync(grandchildPidPath, "utf-8").trim());
    expect(isPidAlive(grandchildPid)).toBe(true);

    const abortAt = Date.now();
    controller.abort();
    const result = await runPromise;
    const elapsedMs = Date.now() - abortAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(100);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).not.toBe(0);
    expect(isPidAlive(grandchildPid)).toBe(false);
    expect(readFileSync(logPath, "utf-8")).toContain('"type":"pato_aborted"');
  });

  test("does not spawn child when signal is already aborted", async () => {
    const dir = makeTempDir("pato-pi-prealorted-");
    const logPath = join(dir, "logs", "preaborted.jsonl");
    const markerPath = join(dir, "spawned.marker");
    const controller = new AbortController();
    controller.abort();

    let buildArgsCalls = 0;
    const adapter = new PiAdapter({
      executable: "sh",
      buildArgs: () => {
        buildArgsCalls++;
        return ["-c", `echo spawned > ${JSON.stringify(markerPath)}`];
      },
    });

    const result = await adapter.run({
      cwd: dir,
      model: "test-model",
      tools: [],
      systemPrompt: "",
      prompt: "skip",
      maxTurns: 5,
      idleTimeoutSec: 30,
      logPath,
      signal: controller.signal,
    });

    expect(buildArgsCalls).toBe(0);
    expect(result.exitCode).toBe(143);
    expect(result.timedOut).toBe(false);
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(logPath)).toBe(true);
  });

  test("streams JSONL events to onEvent with maxTurns 0, including an unterminated final line", async () => {
    const dir = makeTempDir("pato-pi-on-event-");
    const logPath = join(dir, "logs", "on-event.jsonl");
    const delta = {
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "first" },
    };
    const firstTurn = { type: "turn_end", turn: 1 };
    const secondTurn = { type: "turn_end", turn: 2 };
    const trailing = { type: "agent_end", messages: [] };
    const lines = [
      JSON.stringify(delta),
      "plain progress text",
      "{not valid json",
      "[1,2]",
      JSON.stringify(firstTurn),
      JSON.stringify(secondTurn),
    ];

    const adapter = new PiAdapter({
      executable: "sh",
      buildArgs: () => [
        "-c",
        [
          `printf '%s\\n' ${lines.map((line) => `'${line}'`).join(" ")}`,
          `printf '%s\\n' '{"type":"from_stderr"}' >&2`,
          // Stay alive after the turns so an erroneous termination would be observed.
          "sleep 0.2",
          `printf '%s' '${JSON.stringify(trailing)}'`,
        ].join("; "),
      ],
    });

    const events: Record<string, unknown>[] = [];
    const result = await adapter.run({
      cwd: dir,
      model: "test-model",
      tools: [],
      systemPrompt: "",
      prompt: "single shot",
      maxTurns: 0,
      idleTimeoutSec: 10,
      logPath,
      onEvent: (event) => events.push(event),
    });

    expect(events).toEqual([delta, firstTurn, secondTurn, trailing]);
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(readFileSync(logPath, "utf-8")).not.toContain('"type":"pato_max_turns_exceeded"');
  });

  test("delivers multi-byte characters split across stdout chunks intact to onEvent", async () => {
    const dir = makeTempDir("pato-pi-on-event-utf8-");
    const adapter = new PiAdapter({
      executable: "sh",
      // The two UTF-8 bytes of "é" (0xC3 0xA9) arrive in separate writes.
      buildArgs: () => ["-c", `printf '{"delta":"caf\\303'; sleep 0.2; printf '\\251"}\\n'`],
    });

    const events: Record<string, unknown>[] = [];
    await adapter.run({
      cwd: dir,
      model: "test-model",
      tools: [],
      systemPrompt: "",
      prompt: "accents",
      maxTurns: 0,
      idleTimeoutSec: 10,
      logPath: join(dir, "logs", "utf8.jsonl"),
      onEvent: (event) => events.push(event),
    });

    expect(events).toEqual([{ delta: "café" }]);
  });

  test("extractAssistantTextFromPiJsonl handles agent_end and text_delta fallback", () => {
    const deltaStream = [
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: '{"approved":' },
      }),
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: ' true, "issues": []}' },
      }),
    ].join("\n");

    expect(extractAssistantTextFromPiJsonl(deltaStream)).toBe('{"approved": true, "issues": []}');
  });
});

describe("per-role thinking level pass-through", () => {
  test("buildPiArgs emits --thinking <level> only when thinking is set", () => {
    const base: AgentRunOptions = {
      cwd: "/tmp",
      model: "test-model",
      tools: ["read"],
      systemPrompt: "",
      prompt: "go",
      maxTurns: 5,
      idleTimeoutSec: 10,
      logPath: "/tmp/out.jsonl",
    };

    const withThinking = buildPiArgs({ ...base, thinking: "xhigh" });
    const idx = withThinking.indexOf("--thinking");
    expect(idx).toBeGreaterThan(-1);
    expect(withThinking[idx + 1]).toBe("xhigh");

    const withoutThinking = buildPiArgs({ ...base, thinking: undefined });
    expect(withoutThinking).not.toContain("--thinking");
    expect(buildPiArgs(base)).not.toContain("--thinking");
  });

  test("PiAdapter.run spawns the pi executable with --thinking <level> when set and omits it when unset", async () => {
    const dir = makeTempDir("pato-pi-thinking-");
    const argvFile = join(dir, "argv.txt");
    const fakePi = join(dir, "fake-pi.sh");
    writeFileSync(fakePi, `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\n`, "utf-8");
    chmodSync(fakePi, 0o755);

    const adapter = new PiAdapter({ executable: fakePi });
    const runWith = (thinking: ThinkingLevel | undefined) =>
      adapter.run({
        cwd: dir,
        model: "test-model",
        tools: ["read"],
        systemPrompt: "review",
        prompt: "diff",
        maxTurns: 5,
        idleTimeoutSec: 10,
        logPath: join(dir, "logs", "t1.builder.1.jsonl"),
        thinking,
      });

    const setResult = await runWith("high");
    expect(setResult.exitCode).toBe(0);
    const setArgs = readFileSync(argvFile, "utf-8").split("\n");
    const setIdx = setArgs.indexOf("--thinking");
    expect(setIdx).toBeGreaterThan(-1);
    expect(setArgs[setIdx + 1]).toBe("high");

    const unsetResult = await runWith(undefined);
    expect(unsetResult.exitCode).toBe(0);
    const unsetArgs = readFileSync(argvFile, "utf-8").split("\n");
    expect(unsetArgs).not.toContain("--thinking");
    expect(unsetArgs).toContain("--model");
  });

  test("PiAdapter.run handles >150 KB prompt and system prompt via stdin and prompt files without placing raw text in argv", async () => {
    const dir = makeTempDir("pato-pi-e2big-");
    const argvFile = join(dir, "argv.txt");
    const stdinFile = join(dir, "stdin.txt");
    const fakePi = join(dir, "fake-pi.sh");
    writeFileSync(
      fakePi,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${argvFile}"\ncat > "${stdinFile}"\nprintf '%s\\n' '{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"ok"}]}}'\n`,
      "utf-8",
    );
    chmodSync(fakePi, 0o755);

    const largeSystemPrompt = `SYS_HEADER\n${"S".repeat(160_000)}\nSYS_FOOTER`;
    const largeAppendPrompt = `APP_HEADER\n${"A".repeat(160_000)}\nAPP_FOOTER`;
    const largePrompt = `PROMPT_HEADER\n${"P".repeat(160_000)}\nPROMPT_FOOTER`;

    const logPath = join(dir, "logs", "t3.reviewer.1.jsonl");
    const adapter = new PiAdapter({ executable: fakePi });
    const result = await adapter.run({
      cwd: dir,
      model: "test-model",
      tools: ["read", "grep"],
      systemPrompt: largeSystemPrompt,
      appendSystemPrompt: largeAppendPrompt,
      prompt: largePrompt,
      maxTurns: 5,
      idleTimeoutSec: 15,
      logPath,
    });

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.rawOutput).toBe("ok");

    const args = readFileSync(argvFile, "utf-8")
      .split("\n")
      .filter((line) => line.length > 0);

    // No raw prompt/system-prompt text in argv and every arg stays small
    for (const arg of args) {
      expect(arg.length).toBeLessThan(1_024);
      expect(arg).not.toContain("SYS_HEADER");
      expect(arg).not.toContain("APP_HEADER");
      expect(arg).not.toContain("PROMPT_HEADER");
    }

    const sysIdx = args.indexOf("--system-prompt");
    expect(sysIdx).toBeGreaterThan(-1);
    const sysPath = args[sysIdx + 1]!;
    expect(sysPath).toBe(join(dir, "prompts", "t3.reviewer.1.system.md"));
    expect(readFileSync(sysPath, "utf-8")).toBe(largeSystemPrompt);

    const appIdx = args.indexOf("--append-system-prompt");
    expect(appIdx).toBeGreaterThan(-1);
    const appPath = args[appIdx + 1]!;
    expect(appPath).toBe(join(dir, "prompts", "t3.reviewer.1.append-system.1.md"));
    expect(readFileSync(appPath, "utf-8")).toBe(largeAppendPrompt);

    // User prompt arrived intact via stdin
    expect(readFileSync(stdinFile, "utf-8")).toBe(largePrompt);
  });

  test("runOrchestrator forwards configured builder, reviewer, and investigator thinking levels to adapters", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting",
          acceptance_criteria: ["greet.txt exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const calls: Array<{ role: string; thinking: ThinkingLevel | undefined }> = [];
    let reviewCalls = 0;
    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role } = detectRoleFromLogPath(opts.logPath);
        calls.push({ role, thinking: opts.thinking });
        if (role === "builder") {
          writeFileSync(join(opts.cwd, "greet.txt"), "hello\n", "utf-8");
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          reviewCalls++;
          // Reject once so the investigator is consulted, then approve.
          return {
            rawOutput: JSON.stringify(
              reviewCalls === 1
                ? { approved: false, issues: ["needs work"] }
                : { approved: true, issues: [] },
            ),
            exitCode: 0,
            timedOut: false,
          };
        }
        if (role === "investigator") {
          return {
            rawOutput: JSON.stringify({
              action: "steer",
              root_cause: "missing detail",
              guidance: "add detail",
            }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, { builderMaxRetries: 0 });
    config.roles.builder.thinking = "high";
    config.roles.reviewer.thinking = "low";
    config.roles.investigator.thinking = "medium";

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });
    expect(state.status).toBe("completed");

    const thinkingFor = (role: string) =>
      calls.filter((c) => c.role === role).map((c) => c.thinking);
    expect(thinkingFor("builder").length).toBeGreaterThan(0);
    expect(thinkingFor("builder").every((t) => t === "high")).toBe(true);
    expect(thinkingFor("reviewer")).toEqual(["low", "low"]);
    expect(thinkingFor("investigator")).toEqual(["medium"]);
  });

  test("runOrchestrator passes undefined thinking to adapters when no role thinking is configured", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting",
          acceptance_criteria: ["greet.txt exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const seen: Array<{ role: string; thinking: ThinkingLevel | undefined }> = [];
    let reviewCalls = 0;
    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role } = detectRoleFromLogPath(opts.logPath);
        seen.push({ role, thinking: opts.thinking });
        if (role === "builder") {
          writeFileSync(join(opts.cwd, "greet.txt"), "hello\n", "utf-8");
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          reviewCalls++;
          // Reject once so the investigator is escalated, then approve.
          return {
            rawOutput: JSON.stringify(
              reviewCalls === 1
                ? { approved: false, issues: ["needs work"] }
                : { approved: true, issues: [] },
            ),
            exitCode: 0,
            timedOut: false,
          };
        }
        if (role === "investigator") {
          return {
            rawOutput: JSON.stringify({
              action: "steer",
              root_cause: "missing detail",
              guidance: "add detail",
            }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, { builderMaxRetries: 0 });
    expect(config.roles.builder.thinking).toBeUndefined();
    expect(config.roles.reviewer.thinking).toBeUndefined();
    expect(config.roles.investigator.thinking).toBeUndefined();

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });
    expect(state.status).toBe("completed");
    expect(seen.map((c) => c.role)).toEqual([
      "builder",
      "reviewer",
      "investigator",
      "builder",
      "reviewer",
    ]);
    for (const call of seen) {
      expect(call.thinking).toBeUndefined();
    }
  });

  test("runPlanner forwards the configured planner thinking level to the adapter, and undefined when omitted", async () => {
    const plannerOutput = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting",
          acceptance_criteria: ["greet.txt exists"],
        },
      ],
    };

    const runPlannerWith = async (plannerRoleYaml: string) => {
      const { base, repoRoot } = await initTempRepo();
      // Use a fresh run directory per call so each planner starts from "planning".
      const runDir = join(base, "run");
      mkdirSync(runDir, { recursive: true });
      const globalConfigPath = join(base, "global-config.yaml");
      // `defaults.harness` routes every role to the mock adapter registered below.
      writeFileSync(
        globalConfigPath,
        ["defaults:", "  harness: mock", plannerRoleYaml, ""].join("\n"),
        "utf-8",
      );

      const seen: Array<{ role: string; thinking: ThinkingLevel | undefined }> = [];
      const mockAdapter: AgentAdapter = {
        name: "mock",
        async run(opts: AgentRunOptions): Promise<AgentRunResult> {
          seen.push({ role: "planner", thinking: opts.thinking });
          return {
            rawOutput: JSON.stringify(plannerOutput),
            exitCode: 0,
            timedOut: false,
          };
        },
      };

      await runPlanner({
        runDir,
        runId: "20261227-120000-test",
        spec: "# Spec\nAdd greeting.\n",
        repos: {
          default: {
            path: repoRoot,
            base_branch: "main",
            feature_branch: "feat/20261227-120000-test",
          },
        },
        isSingleRepo: true,
        globalConfigPath,
        gatesConfigPath: join(base, "missing-gates.yaml"),
        adapters: new AdapterRegistry([mockAdapter]),
        log: () => {},
        warn: () => {},
      });
      return seen;
    };

    const configured = await runPlannerWith(
      ["roles:", "  planner:", "    thinking: medium"].join("\n"),
    );
    expect(configured).toHaveLength(1);
    expect(configured[0]?.thinking).toBe("medium");

    const omitted = await runPlannerWith("");
    expect(omitted).toHaveLength(1);
    expect(omitted[0]?.thinking).toBeUndefined();
  });

  test("runPlanner succeeds via the 1-turn repair retry when the planner emits unparseable output on the first call", async () => {
    const plannerOutput = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting",
          acceptance_criteria: ["greet.txt exists"],
        },
      ],
    };

    const { base, repoRoot, runDir } = await initTempRepo();
    const globalConfigPath = join(base, "global-config.yaml");
    writeFileSync(globalConfigPath, ["defaults:", "  harness: mock", ""].join("\n"), "utf-8");

    const calls: AgentRunOptions[] = [];
    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        calls.push(opts);
        // First call: unparseable prose. Repair call: valid planner JSON.
        return {
          rawOutput:
            calls.length === 1
              ? "Sorry, here is my plan... no JSON though."
              : JSON.stringify(plannerOutput),
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const tasksFile = await runPlanner({
      runDir,
      runId: "20261227-120000-test",
      spec: "# Spec\nAdd greeting.\n",
      repos: {
        default: {
          path: repoRoot,
          base_branch: "main",
          feature_branch: "feat/20261227-120000-test",
        },
      },
      isSingleRepo: true,
      globalConfigPath,
      gatesConfigPath: join(base, "missing-gates.yaml"),
      adapters: new AdapterRegistry([mockAdapter]),
      log: () => {},
      warn: () => {},
    });

    expect(tasksFile.tasks).toHaveLength(1);
    expect(calls).toHaveLength(2);
    // The repair turn uses a separate log so planner.jsonl is preserved.
    expect(calls[0]!.logPath).toBe(join(runDir, "logs", "planner.jsonl"));
    expect(calls[1]!.logPath).toBe(join(runDir, "logs", "planner-repair.jsonl"));
    expect(calls[1]!.tools).toEqual([]);
    expect(calls[1]!.maxTurns).toBe(1);
    expect(calls[1]!.prompt).toContain("Parse error: No JSON content found in agent output");
  });
});

describe("Semaphore & atomic state persistence", () => {
  test("Semaphore enforces maxPermits concurrency cap", async () => {
    const sem = new Semaphore(2);
    let active = 0;
    let maxActive = 0;

    await Promise.all(
      Array.from({ length: 6 }, () =>
        sem.runExclusive(async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await Bun.sleep(20);
          active--;
        }),
      ),
    );

    expect(maxActive).toBe(2);
  });

  test("writeStateAtomic writes valid state.json without leaving .tmp files", () => {
    const dir = makeTempDir("pato-state-");
    const statePath = join(dir, "state.json");
    const now = new Date().toISOString();

    writeStateAtomic(statePath, {
      run_id: "20261227-120000-test",
      status: "running",
      pid: 12345,
      started_at: now,
      updated_at: now,
      tasks: {},
    });

    const loaded = readStateFile(statePath);
    expect(loaded.run_id).toBe("20261227-120000-test");
    expect(loaded.pid).toBe(12345);
    expect(loaded.stage).toBe("awaiting_approval");
    expect(loaded.error).toBeNull();
    expect(loaded.e2e_gates).toEqual({ status: "pending", results: [] });
    expect(existsSync(`${statePath}.tmp`)).toBe(false);
  });

  test("readStateFile remains backwards compatible with legacy state.json lacking stage, error, and e2e_gates", () => {
    const dir = makeTempDir("pato-legacy-state-");
    const statePath = join(dir, "state.json");
    const now = new Date().toISOString();
    writeFileSync(
      statePath,
      JSON.stringify({
        run_id: "20261227-120000-legacy",
        status: "completed",
        pid: null,
        started_at: now,
        updated_at: now,
        tasks: {},
      }),
      "utf-8",
    );

    const loaded = readStateFile(statePath);
    expect(loaded.run_id).toBe("20261227-120000-legacy");
    expect(loaded.stage).toBe("awaiting_approval");
    expect(loaded.error).toBeNull();
    expect(loaded.e2e_gates).toEqual({ status: "pending", results: [] });
  });
});

describe("runOrchestrator integration", () => {
  test("happy path: parallel independent tasks + dependent task merge linearly and run e2e_gates", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add module A",
          depends_on: [],
          files: ["src/a.txt"],
          instructions: "Create src/a.txt with A=1",
          acceptance_criteria: ["src/a.txt exists with A=1"],
        },
        {
          id: "t2",
          title: "Add module B",
          depends_on: [],
          files: ["src/b.txt"],
          instructions: "Create src/b.txt with B=2",
          acceptance_criteria: ["src/b.txt exists with B=2"],
        },
        {
          id: "t3",
          title: "Combine A and B",
          depends_on: ["t1", "t2"],
          files: ["src/c.txt"],
          instructions: "Create src/c.txt combining A and B",
          acceptance_criteria: ["src/c.txt references both A and B"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    let activeAgents = 0;
    let maxObservedAgents = 0;

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        activeAgents++;
        maxObservedAgents = Math.max(maxObservedAgents, activeAgents);
        try {
          const { taskId, role } = detectRoleFromLogPath(opts.logPath);
          await Bun.sleep(25);

          if (role === "builder") {
            expect(opts.prompt).toContain("Always write clean code.");
            mkdirSync(join(opts.cwd, "src"), { recursive: true });
            if (taskId === "t1") {
              writeFileSync(join(opts.cwd, "src/a.txt"), "A=1\n", "utf-8");
            } else if (taskId === "t2") {
              writeFileSync(join(opts.cwd, "src/b.txt"), "B=2\n", "utf-8");
            } else if (taskId === "t3") {
              // Verify t3 worktree already has t1 and t2 merged!
              const a = readFileSync(join(opts.cwd, "src/a.txt"), "utf-8").trim();
              const b = readFileSync(join(opts.cwd, "src/b.txt"), "utf-8").trim();
              writeFileSync(join(opts.cwd, "src/c.txt"), `${a}+${b}\n`, "utf-8");
            }
            return { rawOutput: "implemented", exitCode: 0, timedOut: false };
          }

          if (role === "reviewer") {
            return {
              rawOutput: JSON.stringify({ approved: true, issues: [] }),
              exitCode: 0,
              timedOut: false,
            };
          }

          throw new Error(`Unexpected role ${role}`);
        } finally {
          activeAgents--;
        }
      },
    };

    const config = makeTestConfig(worktreeRoot, {
      maxAgents: 2,
      gates: {
        "src/**": ["test -d src"],
      },
      e2eGates: ['grep -q "A=1+B=2" src/c.txt'],
    });

    const registry = new AdapterRegistry([mockAdapter]);
    const { state, e2eResult } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: registry,
    });

    expect(state.status).toBe("completed");
    expect(state.stage).toBe("done");
    expect(state.error).toBeNull();
    expect(state.e2e_gates.status).toBe("passed");
    expect(state.e2e_gates.results).toHaveLength(1);
    expect(state.e2e_gates.results[0]?.exit_code).toBe(0);
    expect(state.pid).toBeNull();
    expect(maxObservedAgents).toBeLessThanOrEqual(2);
    expect(e2eResult?.passed).toBe(true);

    for (const id of ["t1", "t2", "t3"]) {
      expect(state.tasks[id]?.status).toBe("merged");
      expect(state.tasks[id]?.commit_sha).toBeTruthy();
      expect(state.tasks[id]?.worktree).toBeNull();
      expect(state.tasks[id]?.attempts).toBe(1);
    }

    // Verify files exist on feat/<run-id>
    const showC = await runGit(["show", `${tasksFile.feature_branch}:src/c.txt`], repoRoot);
    expect(showC.exitCode).toBe(0);
    expect(showC.stdout.trim()).toBe("A=1+B=2");

    // Verify state.json on disk matches returned state
    const persisted = readStateFile(join(runDir, "state.json"));
    expect(persisted.status).toBe("completed");
    expect(persisted.pid).toBeNull();
  });

  test("gate retry -> Investigator steer -> builder fixes with guidance -> merge", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Write valid token file",
          depends_on: [],
          files: ["backend/token.txt"],
          instructions: "Create backend/token.txt containing VALID_TOKEN",
          acceptance_criteria: ["backend/token.txt contains VALID_TOKEN"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const builderPrompts: string[] = [];
    let investigatorCalled = false;

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role, attempt } = detectRoleFromLogPath(opts.logPath);

        if (role === "builder") {
          builderPrompts.push(opts.prompt);
          mkdirSync(join(opts.cwd, "backend"), { recursive: true });

          if (attempt <= 2) {
            // Fail the gate on attempt 1 (initial) and attempt 2 (retry 1)
            writeFileSync(join(opts.cwd, "backend/token.txt"), "BROKEN_TOKEN\n", "utf-8");
          } else {
            // Attempt 3 is the investigator-steered attempt
            expect(opts.prompt).toContain("Write VALID_TOKEN exactly");
            writeFileSync(join(opts.cwd, "backend/token.txt"), "VALID_TOKEN\n", "utf-8");
          }
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }

        if (role === "investigator") {
          investigatorCalled = true;
          expect(opts.prompt).toContain("BROKEN_TOKEN");
          return {
            rawOutput:
              '```json\n{"action": "steer", "root_cause": "Wrong token string", "guidance": "Write VALID_TOKEN exactly"}\n```',
            exitCode: 0,
            timedOut: false,
          };
        }

        if (role === "reviewer") {
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }

        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, {
      builderMaxRetries: 1, // 1 initial + 1 retry = 2 normal attempts, then investigator
      maxSteeredAttempts: 1,
      gates: {
        "backend/**": ['grep -q "^VALID_TOKEN$" backend/token.txt'],
      },
    });

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(investigatorCalled).toBe(true);
    expect(builderPrompts).toHaveLength(3);
    // Attempt 2 should have received previous gate failure output
    expect(builderPrompts[1]).toContain("Previous Attempt Failure Output");
    // Attempt 3 should have received investigator steering guidance
    expect(builderPrompts[2]).toContain("Investigator Diagnosis & Steering Guidance");

    expect(state.status).toBe("completed");
    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t1?.attempts).toBe(3);
    expect(state.tasks.t1?.investigated).toBe(true);
    expect(state.tasks.t1?.worktree).toBeNull();
  });

  test("Investigator block -> task stays blocked with worktree intact, downstream blocked, independent task merges", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Impossible backend task",
          depends_on: [],
          files: ["backend/fail.txt"],
          instructions: "Requires missing external SDK",
          acceptance_criteria: ["Passes gate"],
        },
        {
          id: "t2",
          title: "Depends on t1",
          depends_on: ["t1"],
          files: ["backend/downstream.txt"],
          instructions: "Use t1 output",
          acceptance_criteria: ["Works"],
        },
        {
          id: "t3",
          title: "Transitive dependent of t1",
          depends_on: ["t2"],
          files: ["backend/transitive.txt"],
          instructions: "Use t2 output",
          acceptance_criteria: ["Works"],
        },
        {
          id: "t4",
          title: "Independent frontend task",
          depends_on: [],
          files: ["frontend/ok.txt"],
          instructions: "Create frontend/ok.txt",
          acceptance_criteria: ["frontend/ok.txt exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const ranTasks = new Set<string>();

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { taskId, role } = detectRoleFromLogPath(opts.logPath);
        ranTasks.add(taskId);

        if (role === "builder") {
          if (taskId === "t1") {
            mkdirSync(join(opts.cwd, "backend"), { recursive: true });
            writeFileSync(join(opts.cwd, "backend/fail.txt"), "nope\n", "utf-8");
            return { rawOutput: "tried", exitCode: 0, timedOut: false };
          }
          if (taskId === "t4") {
            mkdirSync(join(opts.cwd, "frontend"), { recursive: true });
            writeFileSync(join(opts.cwd, "frontend/ok.txt"), "OK\n", "utf-8");
            return { rawOutput: "ok", exitCode: 0, timedOut: false };
          }
        }

        if (role === "investigator") {
          return {
            rawOutput: JSON.stringify({
              action: "block",
              root_cause: "Missing external SDK dependency",
              guidance: "Install proprietary SDK manually",
            }),
            exitCode: 0,
            timedOut: false,
          };
        }

        if (role === "reviewer") {
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }

        throw new Error(`Unexpected call: ${taskId} ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, {
      builderMaxRetries: 0, // immediate escalation to investigator after attempt 1 fails gate
      gates: {
        "backend/**": ["exit 1"],
        "frontend/**": ['grep -q "^OK$" frontend/ok.txt'],
      },
    });

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.status).toBe("partial_failure");
    expect(state.pid).toBeNull();

    // t1 blocked with worktree kept intact for manual inspection
    expect(state.tasks.t1?.status).toBe("blocked");
    expect(state.tasks.t1?.investigated).toBe(true);
    expect(state.tasks.t1?.last_error).toContain("Missing external SDK dependency");
    expect(state.tasks.t1?.worktree).toBeTruthy();
    expect(existsSync(state.tasks.t1!.worktree!)).toBe(true);

    // Downstream tasks t2 and t3 propagated as blocked without ever running
    expect(state.tasks.t2?.status).toBe("blocked");
    expect(state.tasks.t2?.last_error).toContain('Blocked by upstream task "t1"');
    expect(state.tasks.t3?.status).toBe("blocked");
    expect(ranTasks.has("t2")).toBe(false);
    expect(ranTasks.has("t3")).toBe(false);

    // Independent task t4 succeeded and merged!
    expect(state.tasks.t4?.status).toBe("merged");
    expect(state.tasks.t4?.worktree).toBeNull();
    const showOk = await runGit(["show", `${tasksFile.feature_branch}:frontend/ok.txt`], repoRoot);
    expect(showOk.stdout.trim()).toBe("OK");
  });

  test("Reviewer rejection feeds issues back to builder on retry and merges after approval", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting with exclamation mark",
          acceptance_criteria: ["Includes exclamation mark"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    let reviewCalls = 0;

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role, attempt } = detectRoleFromLogPath(opts.logPath);

        if (role === "builder") {
          if (attempt === 1) {
            writeFileSync(join(opts.cwd, "greet.txt"), "hello\n", "utf-8");
          } else {
            expect(opts.prompt).toContain("Code Review Issues to Address");
            expect(opts.prompt).toContain("Missing exclamation mark");
            writeFileSync(join(opts.cwd, "greet.txt"), "hello!\n", "utf-8");
          }
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }

        if (role === "reviewer") {
          reviewCalls++;
          if (reviewCalls === 1) {
            return {
              rawOutput: JSON.stringify({
                approved: false,
                issues: ["Missing exclamation mark"],
              }),
              exitCode: 0,
              timedOut: false,
            };
          }
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }

        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, { builderMaxRetries: 1 });
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.status).toBe("completed");
    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t1?.attempts).toBe(2);
    expect(state.tasks.t1?.investigated).toBe(false);
    expect(reviewCalls).toBe(2);

    const showGreet = await runGit(["show", `${tasksFile.feature_branch}:greet.txt`], repoRoot);
    expect(showGreet.stdout.trim()).toBe("hello!");
  });

  test("Reviewer on attempt 1 receives the full review prompt without scoped-review instruction", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting",
          acceptance_criteria: ["greet.txt exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const reviewerPrompts: string[] = [];

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          writeFileSync(join(opts.cwd, "greet.txt"), "hello\n", "utf-8");
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          reviewerPrompts.push(opts.prompt);
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, { builderMaxRetries: 1 });
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.tasks.t1?.status).toBe("merged");
    expect(reviewerPrompts).toHaveLength(1);
    expect(reviewerPrompts[0]).toContain("## Git Diff");
    expect(reviewerPrompts[0]).not.toContain("Retry Review Scope");
    expect(reviewerPrompts[0]).not.toContain("This is retry attempt");
  });

  test("Review rejection retry passes prior issues and scoped-review instruction for attempt N", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting with exclamation mark",
          acceptance_criteria: ["Includes exclamation mark"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const reviewerPrompts: string[] = [];
    let reviewCalls = 0;

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role, attempt } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          writeFileSync(
            join(opts.cwd, "greet.txt"),
            attempt === 1 ? "hello\n" : "hello!\n",
            "utf-8",
          );
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          reviewerPrompts.push(opts.prompt);
          reviewCalls++;
          if (reviewCalls === 1) {
            return {
              rawOutput: JSON.stringify({
                approved: false,
                issues: ["Missing exclamation mark", "Add tests"],
              }),
              exitCode: 0,
              timedOut: false,
            };
          }
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, { builderMaxRetries: 1 });
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.tasks.t1?.status).toBe("merged");
    expect(reviewerPrompts).toHaveLength(2);
    expect(reviewerPrompts[0]).not.toContain("Retry Review Scope");
    expect(reviewerPrompts[0]).not.toContain("This is retry attempt 1");
    expect(reviewerPrompts[1]).toContain("Retry Review Scope");
    expect(reviewerPrompts[1]).toContain(
      "This is retry attempt 2. Focus only on verifying that the previously reported issues are resolved and that no new functional bugs or regressions were introduced. Do not raise new style, hardening, or minor edge-case nitpicks.",
    );
    expect(reviewerPrompts[1]).toContain("- Missing exclamation mark");
    expect(reviewerPrompts[1]).toContain("- Add tests");
  });

  test("Review rejection followed by investigator steering still scopes the next reviewer prompt", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting with exclamation mark",
          acceptance_criteria: ["Includes exclamation mark"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const reviewerPrompts: string[] = [];
    let reviewCalls = 0;

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role, attempt } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          writeFileSync(
            join(opts.cwd, "greet.txt"),
            attempt === 1 ? "hello\n" : "hello!\n",
            "utf-8",
          );
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "investigator") {
          return {
            rawOutput: JSON.stringify({
              action: "steer",
              root_cause: "Exclamation mark missing",
              guidance: "Add an exclamation mark",
            }),
            exitCode: 0,
            timedOut: false,
          };
        }
        if (role === "reviewer") {
          reviewerPrompts.push(opts.prompt);
          reviewCalls++;
          if (reviewCalls === 1) {
            return {
              rawOutput: JSON.stringify({
                approved: false,
                issues: ["Missing exclamation mark"],
              }),
              exitCode: 0,
              timedOut: false,
            };
          }
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, {
      builderMaxRetries: 0,
      maxSteeredAttempts: 1,
    });
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.tasks.t1?.status).toBe("merged");
    expect(reviewerPrompts).toHaveLength(2);
    expect(reviewerPrompts[1]).toContain(
      "This is retry attempt 2. Focus only on verifying that the previously reported issues are resolved and that no new functional bugs or regressions were introduced. Do not raise new style, hardening, or minor edge-case nitpicks.",
    );
    expect(reviewerPrompts[1]).toContain("- Missing exclamation mark");
  });

  test("Post-gate-failure retry preserves the full review prompt without scoped-review instruction", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Write valid token",
          depends_on: [],
          files: ["backend/token.txt"],
          instructions: "Write backend/token.txt with VALID_TOKEN",
          acceptance_criteria: ["backend/token.txt contains VALID_TOKEN"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const reviewerPrompts: string[] = [];

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role, attempt } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          mkdirSync(join(opts.cwd, "backend"), { recursive: true });
          writeFileSync(
            join(opts.cwd, "backend/token.txt"),
            attempt === 1 ? "BROKEN\n" : "VALID_TOKEN\n",
            "utf-8",
          );
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          reviewerPrompts.push(opts.prompt);
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, {
      builderMaxRetries: 1,
      gates: {
        "backend/**": ['grep -q "^VALID_TOKEN$" backend/token.txt'],
      },
    });
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t1?.attempts).toBe(2);
    expect(reviewerPrompts).toHaveLength(1);
    expect(reviewerPrompts[0]).toContain("## Git Diff");
    expect(reviewerPrompts[0]).not.toContain("Retry Review Scope");
    expect(reviewerPrompts[0]).not.toContain("This is retry attempt");
  });

  test("Post-builder-failure retry preserves the full review prompt without scoped-review instruction", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting",
          acceptance_criteria: ["greet.txt exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const reviewerPrompts: string[] = [];

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role, attempt } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          if (attempt === 1) {
            return { rawOutput: "builder crashed", exitCode: 1, timedOut: false };
          }
          writeFileSync(join(opts.cwd, "greet.txt"), "hello\n", "utf-8");
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          reviewerPrompts.push(opts.prompt);
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, { builderMaxRetries: 1 });
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t1?.attempts).toBe(2);
    expect(reviewerPrompts).toHaveLength(1);
    expect(reviewerPrompts[0]).toContain("## Git Diff");
    expect(reviewerPrompts[0]).not.toContain("Retry Review Scope");
    expect(reviewerPrompts[0]).not.toContain("This is retry attempt");
  });

  test("Review rejection followed by gate failure preserves the full review prompt on the subsequent review", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Write valid token",
          depends_on: [],
          files: ["backend/token.txt"],
          instructions: "Write backend/token.txt with VALID_TOKEN",
          acceptance_criteria: ["backend/token.txt contains VALID_TOKEN"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const reviewerPrompts: string[] = [];
    let reviewCalls = 0;

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role, attempt } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          mkdirSync(join(opts.cwd, "backend"), { recursive: true });
          if (attempt === 1) {
            writeFileSync(join(opts.cwd, "backend/token.txt"), "BROKEN\n", "utf-8");
          } else if (attempt === 2) {
            // Fixes the review issue but fails the verification gate.
            writeFileSync(join(opts.cwd, "backend/token.txt"), "STILL_BROKEN\n", "utf-8");
          } else {
            writeFileSync(join(opts.cwd, "backend/token.txt"), "VALID_TOKEN\n", "utf-8");
          }
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          reviewerPrompts.push(opts.prompt);
          reviewCalls++;
          if (reviewCalls === 1) {
            return {
              rawOutput: JSON.stringify({
                approved: false,
                issues: ["Token should be VALID_TOKEN"],
              }),
              exitCode: 0,
              timedOut: false,
            };
          }
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, {
      builderMaxRetries: 2,
      gates: {
        // Allow the initial rejected attempt through, but fail the retry that writes STILL_BROKEN.
        "backend/**": ['! grep -q "^STILL_BROKEN$" backend/token.txt'],
      },
    });
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t1?.attempts).toBe(3);
    expect(reviewerPrompts).toHaveLength(2);
    // First review saw the initial diff before any rejection.
    expect(reviewerPrompts[0]).not.toContain("Retry Review Scope");
    // Second review follows a gate failure, so the rejection scope was cleared.
    expect(reviewerPrompts[1]).toContain("## Git Diff");
    expect(reviewerPrompts[1]).not.toContain("Retry Review Scope");
    expect(reviewerPrompts[1]).not.toContain("This is retry attempt");
  });

  test("Reviewer execution or parse error retry preserves the full review prompt without scoped-review instruction", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile: TasksFile = {
      run_id: "20261227-120000-test",
      base_branch: "main",
      feature_branch: "feat/20261227-120000-test",
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Add greeting",
          depends_on: [],
          files: ["greet.txt"],
          instructions: "Write greeting",
          acceptance_criteria: ["greet.txt exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const reviewerPrompts: string[] = [];
    let reviewCalls = 0;

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          writeFileSync(join(opts.cwd, "greet.txt"), "hello\n", "utf-8");
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          reviewerPrompts.push(opts.prompt);
          reviewCalls++;
          if (reviewCalls === 1) {
            return { rawOutput: "not valid json", exitCode: 0, timedOut: false };
          }
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const config = makeTestConfig(worktreeRoot, { builderMaxRetries: 1 });
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t1?.attempts).toBe(2);
    expect(reviewerPrompts).toHaveLength(2);
    expect(reviewerPrompts[1]).toContain("## Git Diff");
    expect(reviewerPrompts[1]).not.toContain("Retry Review Scope");
    expect(reviewerPrompts[1]).not.toContain("This is retry attempt");
  });

  test("e2e_gates failure sets stage, e2e_gates, and state.error in state.json and surfaces in pato status", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const runId = "20261227-120000-test";
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Create app file",
          depends_on: [],
          files: ["src/app.txt"],
          instructions: "Write src/app.txt",
          acceptance_criteria: ["src/app.txt exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          mkdirSync(join(opts.cwd, "src"), { recursive: true });
          writeFileSync(join(opts.cwd, "src/app.txt"), "ok\n", "utf-8");
          return { rawOutput: "done", exitCode: 0, timedOut: false };
        }
        if (role === "reviewer") {
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        }
        throw new Error(`Unexpected role ${role}`);
      },
    };

    const failingCmd = 'echo "e2e assertion boom" >&2; exit 2';
    const passingCmd = 'echo "smoke ok"';
    const config = makeTestConfig(worktreeRoot, {
      e2eGates: [passingCmd, failingCmd],
      e2eAutoHeal: false,
    });

    const { state, e2eResult } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(e2eResult?.passed).toBe(false);
    expect(state.status).toBe("partial_failure");
    expect(state.stage).toBe("done");
    expect(state.pid).toBeNull();
    expect(state.e2e_gates.status).toBe("failed");
    expect(state.e2e_gates.results).toHaveLength(2);
    expect(state.e2e_gates.results[0]).toEqual({
      command: passingCmd,
      exit_code: 0,
      output: "smoke ok",
    });
    expect(state.e2e_gates.results[1]).toEqual({
      command: failingCmd,
      exit_code: 2,
      output: "e2e assertion boom",
    });
    expect(state.error).toContain(failingCmd);
    expect(state.error).toContain("e2e assertion boom");

    // Verify persisted state.json on disk
    const persisted = readStateFile(join(runDir, "state.json"));
    expect(persisted.status).toBe("partial_failure");
    expect(persisted.stage).toBe("done");
    expect(persisted.e2e_gates.status).toBe("failed");
    expect(persisted.e2e_gates.results).toHaveLength(2);
    expect(persisted.error).toContain(failingCmd);
    expect(persisted.error).toContain("e2e assertion boom");

    // Verify `pato status` prints stage, e2e_gates.status, and full Errors block
    let statusOut = "";
    const statusCode = await runCli(["status", runId], {
      cwd: repoRoot,
      stdout: (text) => {
        statusOut += text;
      },
      stderr: () => {},
    });
    expect(statusCode).toBe(0);
    expect(statusOut).toContain("Stage:     done");
    expect(statusOut).toContain("E2E Gates: failed");
    expect(statusOut).toContain("Errors:");
    expect(statusOut).toContain("[run]");
    expect(statusOut).toContain(failingCmd);
    expect(statusOut).toContain("e2e assertion boom");

    // Verify `pato status --json` includes all new fields
    let statusJsonOut = "";
    const statusJsonCode = await runCli(["status", runId, "--json"], {
      cwd: repoRoot,
      stdout: (text) => {
        statusJsonOut += text;
      },
      stderr: () => {},
    });
    expect(statusJsonCode).toBe(0);
    const jsonPayload = JSON.parse(statusJsonOut);
    expect(jsonPayload.stage).toBe("done");
    expect(jsonPayload.e2e_gates.status).toBe("failed");
    expect(jsonPayload.e2e_gates.results).toHaveLength(2);
    expect(jsonPayload.error).toContain("e2e assertion boom");
  });

  test("_daemon top-level try/catch persists state.error and status on uncaught exception and surfaces in pato status", async () => {
    const { repoRoot, runDir } = await initTempRepo();
    const runId = "20261227-120000-test";
    const now = new Date().toISOString();

    // Write valid state.json, but corrupt tasks.json so _daemon throws an uncaught error
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "running",
      stage: "executing",
      error: null,
      e2e_gates: { status: "pending", results: [] },
      pid: process.pid,
      started_at: now,
      updated_at: now,
      tasks: {
        t1: {
          status: "blocked",
          attempts: 1,
          investigated: false,
          worktree: null,
          commit_sha: null,
          last_error:
            "Long untruncated task failure message that exceeds eighty characters in length and spans\nmultiple lines for full visibility.",
        },
      },
    });
    writeFileSync(join(runDir, "tasks.json"), "{ invalid json", "utf-8");

    let daemonErr = "";
    const daemonCode = await runCli(["_daemon", runId], {
      cwd: repoRoot,
      stdout: () => {},
      stderr: (text) => {
        daemonErr += text;
      },
    });

    expect(daemonCode).toBe(1);
    expect(daemonErr).toContain("Daemon failed:");

    const persisted = readStateFile(join(runDir, "state.json"));
    expect(persisted.status).toBe("partial_failure");
    expect(persisted.stage).toBe("done");
    expect(persisted.pid).toBeNull();
    expect(persisted.error).toBeTruthy();

    let statusOut = "";
    const statusCode = await runCli(["status", runId], {
      cwd: repoRoot,
      stdout: (text) => {
        statusOut += text;
      },
      stderr: () => {},
    });
    expect(statusCode).toBe(0);
    expect(statusOut).toContain("Errors:");
    expect(statusOut).toContain("[run]");
    expect(statusOut).toContain(persisted.error!);
    expect(statusOut).toContain("[t1]");
    expect(statusOut).toContain(
      "Long untruncated task failure message that exceeds eighty characters in length and spans\nmultiple lines for full visibility.",
    );
  });

  test("resolves a relative worktree_root against repoRoot", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const runId = "20261227-120000-test";
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Relative worktree task",
          depends_on: [],
          files: ["relative.txt"],
          instructions: "Create relative.txt",
          acceptance_criteria: ["relative.txt exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    let builderCwd = "";
    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          builderCwd = opts.cwd;
          writeFileSync(join(opts.cwd, "relative.txt"), "ok\n", "utf-8");
          return { rawOutput: "implemented", exitCode: 0, timedOut: false };
        }
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const config = makeTestConfig("../worktrees");
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.status).toBe("completed");
    expect(isAbsolute(builderCwd)).toBe(true);
    expect(builderCwd).toBe(resolve(repoRoot, "../worktrees", `${runId}-t1`));
    expect(existsSync(worktreeRoot)).toBe(true);
  });

  test("status and _daemon resolve runs from PATO_RUNS_DIR when invoked outside repoRoot", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const runId = "20261227-120000-test";
    const outsideCwd = makeTempDir("pato-runner-outside-");
    const globalConfigPath = join(makeTempDir("pato-runner-cfg-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`].join("\n"),
      "utf-8",
    );

    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [],
    };
    writeRunFiles(runDir, tasksFile);
    const now = new Date().toISOString();
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "awaiting_approval",
      pid: null,
      started_at: now,
      updated_at: now,
      tasks: {},
    });

    // `pato status` reads state from PATO_RUNS_DIR/<run-id> without relying on cwd
    let statusOut = "";
    const statusCode = await runCli(["status", runId], {
      cwd: outsideCwd,
      stdout: (text) => {
        statusOut += text;
      },
      stderr: () => {},
    });
    expect(statusCode).toBe(0);
    expect(statusOut).toContain(`Run:       ${runId}`);
    expect(statusOut).toContain(`Repo:      ${repoRoot}`);
    expect(statusOut).toContain("Status:    awaiting_approval");

    // `pato _daemon` runs against the recorded repo_root from outside the repo
    let daemonErr = "";
    const daemonCode = await runCli(["_daemon", runId], {
      cwd: outsideCwd,
      globalConfigPath,
      stdout: () => {},
      stderr: (text) => {
        daemonErr += text;
      },
    });
    expect(daemonCode).toBe(0);
    expect(daemonErr).not.toContain("Daemon failed:");

    const persisted = readStateFile(join(runDir, "state.json"));
    expect(persisted.status).toBe("completed");
    expect(persisted.stage).toBe("done");
    expect(persisted.repo_root).toBe(repoRoot);
    expect(existsSync(join(repoRoot, ".pato", "runs"))).toBe(false);
  });

  test("legacy state.json lacking repo_root still works via tasks.json or git fallback", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const runId = "20261227-120000-test";
    const outsideCwd = makeTempDir("pato-runner-legacy-outside-");
    const globalConfigPath = join(makeTempDir("pato-runner-legacy-cfg-"), "config.yaml");
    writeFileSync(
      globalConfigPath,
      ["engine:", `  worktree_root: "${worktreeRoot}"`].join("\n"),
      "utf-8",
    );

    // tasks.json records repo_root while state.json is a legacy file without it
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [],
    };
    writeRunFiles(runDir, tasksFile);
    const now = new Date().toISOString();
    writeFileSync(
      join(runDir, "state.json"),
      JSON.stringify({
        run_id: runId,
        status: "awaiting_approval",
        pid: null,
        started_at: now,
        updated_at: now,
        tasks: {},
      }),
      "utf-8",
    );

    // status falls back to tasks.json repo_root when state.json lacks it
    let statusOut = "";
    const statusCode = await runCli(["status", runId], {
      cwd: outsideCwd,
      stdout: (text) => {
        statusOut += text;
      },
      stderr: () => {},
    });
    expect(statusCode).toBe(0);
    expect(statusOut).toContain(`Repo:      ${repoRoot}`);

    // _daemon uses tasks.json repo_root and persists it into state.json
    const daemonCode = await runCli(["_daemon", runId], {
      cwd: outsideCwd,
      globalConfigPath,
      stdout: () => {},
      stderr: () => {},
    });
    expect(daemonCode).toBe(0);
    const persisted = readStateFile(join(runDir, "state.json"));
    expect(persisted.status).toBe("completed");
    expect(persisted.repo_root).toBe(repoRoot);

    // A fully legacy run (no repo_root anywhere) still works when cwd is in the repo
    const legacyRunId = "20261227-120000-legacy";
    const legacyRunDir = join(runsDir, legacyRunId);
    mkdirSync(legacyRunDir, { recursive: true });
    writeRunFiles(legacyRunDir, {
      run_id: legacyRunId,
      base_branch: "main",
      feature_branch: `feat/${legacyRunId}`,
      tasks: [],
    });
    writeFileSync(
      join(legacyRunDir, "state.json"),
      JSON.stringify({
        run_id: legacyRunId,
        status: "awaiting_approval",
        pid: null,
        started_at: now,
        updated_at: now,
        tasks: {},
      }),
      "utf-8",
    );

    const legacyDaemonCode = await runCli(["_daemon", legacyRunId], {
      cwd: repoRoot,
      globalConfigPath,
      stdout: () => {},
      stderr: () => {},
    });
    expect(legacyDaemonCode).toBe(0);
    const legacyPersisted = readStateFile(join(legacyRunDir, "state.json"));
    expect(legacyPersisted.status).toBe("completed");
    expect(legacyPersisted.repo_root).toBe(repoRoot);

    // Without repo_root and outside any git repo, the error is clear
    const unrecordedRunId = "20261227-120000-unrecorded";
    const unrecordedRunDir = join(runsDir, unrecordedRunId);
    mkdirSync(unrecordedRunDir, { recursive: true });
    writeRunFiles(unrecordedRunDir, {
      run_id: unrecordedRunId,
      base_branch: "main",
      feature_branch: `feat/${unrecordedRunId}`,
      tasks: [],
    });
    writeFileSync(
      join(unrecordedRunDir, "state.json"),
      JSON.stringify({
        run_id: unrecordedRunId,
        status: "awaiting_approval",
        pid: null,
        started_at: now,
        updated_at: now,
        tasks: {},
      }),
      "utf-8",
    );

    let unrecordedErr = "";
    const unrecordedCode = await runCli(["_daemon", unrecordedRunId], {
      cwd: outsideCwd,
      globalConfigPath,
      stdout: () => {},
      stderr: (text) => {
        unrecordedErr += text;
      },
    });
    expect(unrecordedCode).toBe(1);
    expect(unrecordedErr).toContain("repo_root");
    const unrecordedState = readStateFile(join(unrecordedRunDir, "state.json"));
    expect(unrecordedState.status).toBe("partial_failure");
    expect(unrecordedState.error).toContain("repo_root");
  });

  test("_daemon reports corrupt tasks.json for a legacy run without repo_root instead of a missing-repo error", async () => {
    await initTempRepo();
    const runId = "20261227-120000-corrupt-tasks";
    const runDir = join(runsDir, runId);
    const outsideCwd = makeTempDir("pato-runner-corrupt-outside-");
    mkdirSync(runDir, { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(
      join(runDir, "state.json"),
      JSON.stringify({
        run_id: runId,
        status: "running",
        pid: process.pid,
        started_at: now,
        updated_at: now,
        tasks: {},
      }),
      "utf-8",
    );
    writeFileSync(join(runDir, "tasks.json"), "{ invalid json", "utf-8");

    let daemonErr = "";
    const daemonCode = await runCli(["_daemon", runId], {
      cwd: outsideCwd,
      stdout: () => {},
      stderr: (text) => {
        daemonErr += text;
      },
    });
    expect(daemonCode).toBe(1);
    expect(daemonErr).toContain("Daemon failed:");

    const persisted = readStateFile(join(runDir, "state.json"));
    expect(persisted.status).toBe("partial_failure");
    expect(persisted.stage).toBe("done");
    expect(persisted.pid).toBeNull();
    expect(persisted.error).toBeTruthy();
    expect(persisted.error).not.toContain("does not record repo_root");
    expect(persisted.error).not.toContain("not inside a git repository");
  });

  test("reuses a recorded detached-HEAD worktree, preserves commits and uncommitted patches, and merges via runner-owned ref", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const runId = "20261227-120000-test";
    const featureBranch = `feat/${runId}`;
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: featureBranch,
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Reuse detached worktree",
          depends_on: [],
          files: ["manual-commit.txt", "uncommitted-patch.txt", "builder.txt"],
          instructions: "Finish task in reused detached worktree",
          acceptance_criteria: ["all files present on feature branch"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    // Create feature branch and a linked worktree in detached-HEAD state
    await runGit(["branch", featureBranch, "main"], repoRoot);
    mkdirSync(worktreeRoot, { recursive: true });
    const wtPath = join(worktreeRoot, `${runId}-t1`);
    const addRes = await runGit(["worktree", "add", "--detach", wtPath, featureBranch], repoRoot);
    expect(addRes.exitCode).toBe(0);

    // Add an existing commit and an uncommitted patch in the detached worktree
    writeFileSync(join(wtPath, "manual-commit.txt"), "existing commit\n", "utf-8");
    await runGit(["add", "manual-commit.txt"], wtPath);
    await runGit(["commit", "-m", "manual work on detached HEAD"], wtPath);
    writeFileSync(join(wtPath, "uncommitted-patch.txt"), "uncommitted patch\n", "utf-8");

    // Advance featureBranch with a disjoint commit so rebase onto featureBranch is exercised
    const otherWtPath = join(worktreeRoot, `${runId}-other`);
    await runGit(["worktree", "add", "--detach", otherWtPath, featureBranch], repoRoot);
    writeFileSync(join(otherWtPath, "upstream.txt"), "upstream change\n", "utf-8");
    await runGit(["add", "upstream.txt"], otherWtPath);
    await runGit(["commit", "-m", "upstream commit"], otherWtPath);
    const upstreamSha = (await runGit(["rev-parse", "HEAD"], otherWtPath)).stdout.trim();
    await runGit(["update-ref", `refs/heads/${featureBranch}`, upstreamSha], repoRoot);
    await runGit(["worktree", "remove", "--force", otherWtPath], repoRoot);

    const now = new Date().toISOString();
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "running",
      pid: null,
      started_at: now,
      updated_at: now,
      tasks: {
        t1: {
          status: "pending",
          attempts: 1,
          investigated: false,
          worktree: wtPath,
          commit_sha: null,
          last_error: "previous failure",
          skip_review: false,
        },
      },
    });

    let builderCwd = "";
    let sawExistingCommitFile = false;
    let sawUncommittedPatchFile = false;
    let reviewerPrompt = "";

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        const { role } = detectRoleFromLogPath(opts.logPath);
        if (role === "builder") {
          builderCwd = opts.cwd;
          sawExistingCommitFile =
            existsSync(join(opts.cwd, "manual-commit.txt")) &&
            readFileSync(join(opts.cwd, "manual-commit.txt"), "utf-8") === "existing commit\n";
          sawUncommittedPatchFile =
            existsSync(join(opts.cwd, "uncommitted-patch.txt")) &&
            readFileSync(join(opts.cwd, "uncommitted-patch.txt"), "utf-8") ===
              "uncommitted patch\n";
          writeFileSync(join(opts.cwd, "builder.txt"), "builder change\n", "utf-8");
          return { rawOutput: "implemented", exitCode: 0, timedOut: false };
        }
        reviewerPrompt = opts.prompt;
        return {
          rawOutput: JSON.stringify({ approved: true, issues: [] }),
          exitCode: 0,
          timedOut: false,
        };
      },
    };

    const config = makeTestConfig(worktreeRoot, {
      gates: {
        "*.txt": [
          "test -f manual-commit.txt && test -f uncommitted-patch.txt && test -f builder.txt",
        ],
      },
    });

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.status).toBe("completed");
    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t1?.worktree).toBeNull();
    expect(state.tasks.t1?.commit_sha).toBeTruthy();

    expect(builderCwd).toBe(wtPath);
    expect(sawExistingCommitFile).toBe(true);
    expect(sawUncommittedPatchFile).toBe(true);
    expect(reviewerPrompt).toContain("manual-commit.txt");
    expect(reviewerPrompt).toContain("uncommitted-patch.txt");
    expect(reviewerPrompt).toContain("builder.txt");

    // Merged feature branch includes upstream commit, preserved manual commit, uncommitted patch, and builder edit
    const filesRes = await runGit(["ls-tree", "-r", "--name-only", featureBranch], repoRoot);
    const mergedFiles = filesRes.stdout.trim().split("\n");
    expect(mergedFiles).toContain("upstream.txt");
    expect(mergedFiles).toContain("manual-commit.txt");
    expect(mergedFiles).toContain("uncommitted-patch.txt");
    expect(mergedFiles).toContain("builder.txt");

    // Worktree and temporary runner-owned merge ref are cleaned up
    expect(existsSync(wtPath)).toBe(false);
    const refCheck = await runGit(
      ["show-ref", "--verify", "--quiet", `refs/pato/${runId}/t1`],
      repoRoot,
    );
    expect(refCheck.exitCode).not.toBe(0);
  });

  test("reuses a recorded worktree on a user-owned branch without mutating, rebasing, or deleting the user branch", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const runId = "20261227-120000-test";
    const featureBranch = `feat/${runId}`;
    const userBranch = "user-manual-fix";
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: featureBranch,
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Reuse user-branch worktree",
          depends_on: [],
          files: ["user-commit.txt", "user-patch.txt", "builder-addition.txt"],
          instructions: "Finish task without touching user branch",
          acceptance_criteria: ["feature branch merged and user branch untouched"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    await runGit(["branch", featureBranch, "main"], repoRoot);
    mkdirSync(worktreeRoot, { recursive: true });
    const wtPath = join(worktreeRoot, `${runId}-t1`);
    const addRes = await runGit(
      ["worktree", "add", "-b", userBranch, wtPath, featureBranch],
      repoRoot,
    );
    expect(addRes.exitCode).toBe(0);

    // Existing commit on user's branch + uncommitted patch
    writeFileSync(join(wtPath, "user-commit.txt"), "from user branch\n", "utf-8");
    await runGit(["add", "user-commit.txt"], wtPath);
    await runGit(["commit", "-m", "user branch commit"], wtPath);
    const userBranchShaBefore = (
      await runGit(["rev-parse", `refs/heads/${userBranch}`], repoRoot)
    ).stdout.trim();
    writeFileSync(join(wtPath, "user-patch.txt"), "user uncommitted patch\n", "utf-8");

    // Advance featureBranch so rebase onto featureBranch is required
    const otherWtPath = join(worktreeRoot, `${runId}-other`);
    await runGit(["worktree", "add", "--detach", otherWtPath, featureBranch], repoRoot);
    writeFileSync(join(otherWtPath, "other-task.txt"), "other task\n", "utf-8");
    await runGit(["add", "other-task.txt"], otherWtPath);
    await runGit(["commit", "-m", "other task commit"], otherWtPath);
    const otherSha = (await runGit(["rev-parse", "HEAD"], otherWtPath)).stdout.trim();
    await runGit(["update-ref", `refs/heads/${featureBranch}`, otherSha], repoRoot);
    await runGit(["worktree", "remove", "--force", otherWtPath], repoRoot);

    const now = new Date().toISOString();
    writeStateAtomic(join(runDir, "state.json"), {
      run_id: runId,
      repo_root: repoRoot,
      status: "running",
      pid: null,
      started_at: now,
      updated_at: now,
      tasks: {
        t1: {
          status: "pending",
          attempts: 1,
          investigated: false,
          worktree: wtPath,
          commit_sha: null,
          last_error: "previous failure",
          skip_review: true,
        },
      },
    });

    const mockAdapter: AgentAdapter = {
      name: "mock",
      async run(opts: AgentRunOptions): Promise<AgentRunResult> {
        // Verify existing user commit and uncommitted patch are preserved
        expect(readFileSync(join(opts.cwd, "user-commit.txt"), "utf-8")).toBe("from user branch\n");
        expect(readFileSync(join(opts.cwd, "user-patch.txt"), "utf-8")).toBe(
          "user uncommitted patch\n",
        );
        // Even if the builder itself creates a commit, the user's branch must remain untouched
        writeFileSync(join(opts.cwd, "builder-addition.txt"), "builder added\n", "utf-8");
        await runGit(["add", "builder-addition.txt"], opts.cwd);
        await runGit(["commit", "-m", "builder wip commit"], opts.cwd);
        return { rawOutput: "implemented", exitCode: 0, timedOut: false };
      },
    };

    const config = makeTestConfig(worktreeRoot, {
      gates: {
        "*.txt": [
          "test -f user-commit.txt && test -f user-patch.txt && test -f builder-addition.txt",
        ],
      },
    });

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters: new AdapterRegistry([mockAdapter]),
    });

    expect(state.status).toBe("completed");
    expect(state.tasks.t1?.status).toBe("merged");
    expect(state.tasks.t1?.worktree).toBeNull();

    // User's branch still exists and points to its exact original commit (not advanced, rebased, or deleted)
    const userBranchAfterRes = await runGit(["rev-parse", `refs/heads/${userBranch}`], repoRoot);
    expect(userBranchAfterRes.exitCode).toBe(0);
    expect(userBranchAfterRes.stdout.trim()).toBe(userBranchShaBefore);

    // Feature branch contains all changes
    const filesRes = await runGit(["ls-tree", "-r", "--name-only", featureBranch], repoRoot);
    const mergedFiles = filesRes.stdout.trim().split("\n");
    expect(mergedFiles).toContain("other-task.txt");
    expect(mergedFiles).toContain("user-commit.txt");
    expect(mergedFiles).toContain("user-patch.txt");
    expect(mergedFiles).toContain("builder-addition.txt");

    // Worktree and temporary merge ref are cleaned up
    expect(existsSync(wtPath)).toBe(false);
    const refCheck = await runGit(
      ["show-ref", "--verify", "--quiet", `refs/pato/${runId}/t1`],
      repoRoot,
    );
    expect(refCheck.exitCode).not.toBe(0);
  });

  test("single-repo plans with an explicit repos map honor gatesConfigPath over repo .pato/gates.yaml", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const runId = "20261227-120000-test";
    const featureBranch = `feat/${runId}`;
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: featureBranch,
      repo_root: repoRoot,
      repos: {
        default: {
          path: repoRoot,
          base_branch: "main",
          feature_branch: featureBranch,
        },
      },
      tasks: [
        {
          id: "t1",
          title: "Write work file",
          repo: "default",
          depends_on: [],
          files: ["work.txt"],
          instructions: "Create work.txt",
          acceptance_criteria: ["work.txt exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);
    writeStateAtomic(
      join(runDir, "state.json"),
      createInitialState(tasksFile, "awaiting_approval", null),
    );

    // Conflicting repo-local gates that would fail every task and E2E gate if loaded.
    mkdirSync(join(repoRoot, ".pato"), { recursive: true });
    writeFileSync(
      join(repoRoot, ".pato", "gates.yaml"),
      [
        "worktree_setup:",
        '  - "echo default-setup > default-setup.txt"',
        "gates:",
        '  "*.txt":',
        '    - "exit 1"',
        "e2e_gates:",
        '  - "exit 1"',
      ].join("\n"),
      "utf-8",
    );

    const configDir = makeTempDir("pato-runner-custom-gates-");
    const globalConfigPath = join(configDir, "config.yaml");
    writeFileSync(
      globalConfigPath,
      JSON.stringify({
        engine: { worktree_root: worktreeRoot },
        defaults: {
          harness: "mock",
          max_turns: 10,
          idle_timeout_sec: 30,
          context_files: [],
        },
        roles: {
          builder: { max_retries: 0 },
          investigator: { max_steered_attempts: 0 },
        },
      }),
      "utf-8",
    );
    const customGatesPath = join(configDir, "custom-gates.yaml");
    writeFileSync(
      customGatesPath,
      [
        "worktree_setup:",
        '  - "echo custom-setup > custom-setup.txt"',
        "gates:",
        '  "*.txt":',
        '    - "test -f custom-setup.txt"',
        "e2e_gates:",
        '  - "test -f custom-setup.txt"',
      ].join("\n"),
      "utf-8",
    );

    let observedSetup = "none";
    const adapters = new AdapterRegistry([
      {
        name: "mock",
        async run(opts: AgentRunOptions): Promise<AgentRunResult> {
          const { role } = detectRoleFromLogPath(opts.logPath);
          if (role === "builder") {
            if (existsSync(join(opts.cwd, "custom-setup.txt"))) {
              observedSetup = "custom";
            } else if (existsSync(join(opts.cwd, "default-setup.txt"))) {
              observedSetup = "default";
            }
            writeFileSync(join(opts.cwd, "work.txt"), "work\n", "utf-8");
            return { rawOutput: "implemented", exitCode: 0, timedOut: false };
          }
          if (role === "reviewer") {
            return {
              rawOutput: JSON.stringify({ approved: true, issues: [] }),
              exitCode: 0,
              timedOut: false,
            };
          }
          throw new Error(`Unexpected role ${role}`);
        },
      },
    ]);

    let stdout = "";
    let stderr = "";
    const code = await runCli(["approve", runId, "--foreground"], {
      cwd: repoRoot,
      globalConfigPath,
      gatesConfigPath: customGatesPath,
      adapters,
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(stderr).not.toContain("failed");
    expect(code).toBe(0);
    expect(stdout).toContain("completed");

    const state = readStateFile(join(runDir, "state.json"));
    expect(state.status).toBe("completed");
    expect(state.tasks.t1?.status).toBe("merged");
    expect(observedSetup).toBe("custom");
    expect(state.e2e_gates.status).toBe("passed");
    expect(state.e2e_gates.results).toEqual([
      {
        command: "test -f custom-setup.txt",
        exit_code: 0,
        output: "",
      },
    ]);
  });

  test("reruns E2E gates when the recorded E2E worktree directory was deleted but still registered", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const runId = "20261227-120000-stale-e2e";
    const featureBranch = `feat/${runId}`;
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: featureBranch,
      repo_root: repoRoot,
      tasks: [],
    };
    writeRunFiles(runDir, tasksFile);

    await runGit(["branch", featureBranch, "main"], repoRoot);
    mkdirSync(worktreeRoot, { recursive: true });
    const e2eWorktreePath = join(worktreeRoot, `${runId}-e2e-${getE2eRepoKey("default")}`);
    const addRes = await runGit(
      ["worktree", "add", "--detach", e2eWorktreePath, featureBranch],
      repoRoot,
    );
    expect(addRes.exitCode).toBe(0);
    // Simulate an interrupted run whose E2E checkout directory was deleted externally,
    // leaving a stale worktree registration in Git.
    rmSync(e2eWorktreePath, { recursive: true, force: true });
    expect(existsSync(e2eWorktreePath)).toBe(false);
    const beforeList = await runGit(["worktree", "list", "--porcelain"], repoRoot);
    expect(beforeList.stdout).toContain(e2eWorktreePath);

    const config = makeTestConfig(worktreeRoot, {
      e2eGates: ["test -f README.md"],
    });
    const { state, e2eResult } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
    });

    expect(state.status).toBe("completed");
    expect(state.e2e_gates.status).toBe("passed");
    expect(state.e2e_gates.results).toHaveLength(1);
    expect(state.e2e_gates.results[0]?.exit_code).toBe(0);
    expect(e2eResult?.passed).toBe(true);
    expect(existsSync(e2eWorktreePath)).toBe(false);
    const afterList = await runGit(["worktree", "list", "--porcelain"], repoRoot);
    expect(afterList.stdout).not.toContain(e2eWorktreePath);
  });

  test("truncates >128 KB task diffs in reviewer prompts and saves the full diff under <runDir>/prompts/", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const runId = "20261228-230000-large-diff";
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Generate large module",
          depends_on: [],
          files: ["big.ts"],
          instructions: "Create big.ts",
          acceptance_criteria: ["big.ts exists"],
        },
      ],
    };
    writeRunFiles(runDir, tasksFile);

    let capturedReviewerPrompt = "";
    const bigContent = Array.from(
      { length: 2_500 },
      (_, i) => `export const entry_${i} = "${"v".repeat(50)}";\n`,
    ).join("");
    expect(bigContent.length).toBeGreaterThan(150_000);

    const adapters = new AdapterRegistry([
      {
        name: "mock",
        async run(opts: AgentRunOptions): Promise<AgentRunResult> {
          const { role } = detectRoleFromLogPath(opts.logPath);
          if (role === "builder") {
            writeFileSync(join(opts.cwd, "big.ts"), bigContent, "utf-8");
            return { rawOutput: "done", exitCode: 0, timedOut: false };
          }
          if (role === "reviewer") {
            capturedReviewerPrompt = opts.prompt;
            return {
              rawOutput: JSON.stringify({ approved: true, issues: [] }),
              exitCode: 0,
              timedOut: false,
            };
          }
          throw new Error(`Unexpected role ${role}`);
        },
      },
    ]);

    const config = makeTestConfig(worktreeRoot);
    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config,
      adapters,
    });

    expect(state.status).toBe("completed");
    expect(state.tasks.t1?.status).toBe("merged");
    expect(capturedReviewerPrompt.length).toBeLessThan(40_000);
    expect(capturedReviewerPrompt).toContain("...[truncated: omitted ");
    expect(capturedReviewerPrompt).toContain("lines of git diff");

    const savedDiffPath = join(runDir, "prompts", "t1.reviewer.1.diff");
    expect(existsSync(savedDiffPath)).toBe(true);
    expect(capturedReviewerPrompt).toContain(savedDiffPath);
    const savedDiff = readFileSync(savedDiffPath, "utf-8");
    expect(savedDiff.length).toBeGreaterThan(150_000);
    expect(savedDiff).toContain("entry_2499");
  });
});

describe("runOrchestrator review loop", () => {
  const runId = "20261229-000000-review";

  function makeReviewTasksFile(repoRoot: string): TasksFile {
    return {
      run_id: runId,
      base_branch: "main",
      feature_branch: `feat/${runId}`,
      repo_root: repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Implement module",
          depends_on: [],
          files: [],
          instructions: "Implement the module",
          acceptance_criteria: ["Module behaves correctly"],
        },
      ],
    };
  }

  /** Builder runs `build(attempt, cwd)`; reviewer rejects with `rejections` in order, then approves. */
  function makeReviewAdapter(
    build: (attempt: number, cwd: string) => void | Promise<void>,
    rejections: string[][] = [],
  ) {
    const reviewerRuns: AgentRunOptions[] = [];
    const adapters = new AdapterRegistry([
      {
        name: "mock",
        async run(opts: AgentRunOptions): Promise<AgentRunResult> {
          const { role, attempt } = detectRoleFromLogPath(opts.logPath);
          if (role === "builder") {
            await build(attempt, opts.cwd);
            return { rawOutput: "done", exitCode: 0, timedOut: false };
          }
          if (role === "reviewer") {
            const issues = rejections[reviewerRuns.length];
            reviewerRuns.push(opts);
            return {
              rawOutput: JSON.stringify({ approved: !issues, issues: issues ?? [] }),
              exitCode: 0,
              timedOut: false,
            };
          }
          throw new Error(`Unexpected role ${role}`);
        },
      },
    ]);
    return { adapters, reviewerRuns };
  }

  async function listPatoRefs(repoRoot: string): Promise<string> {
    const res = await runGit(["for-each-ref", "--format=%(refname)", "refs/pato"], repoRoot);
    return res.stdout.trim();
  }

  test("attempt 1 writes the full diff, injects spec, criteria and passed gates, and records the snapshot", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    writeRunFiles(runDir, makeReviewTasksFile(repoRoot), "# Spec\nUNIQUE_SPEC_LINE\n");
    const { adapters, reviewerRuns } = makeReviewAdapter((_attempt, cwd) => {
      writeFileSync(join(cwd, "module.ts"), "export const small = 1;\n", "utf-8");
    });
    const config = makeTestConfig(worktreeRoot, {
      gates: { "**": ["test -f module.ts", "test -f README.md"] },
    });

    const { state } = await runOrchestrator({ repoRoot, runDir, config, adapters });

    expect(state.tasks.t1?.status).toBe("merged");
    const diffPath = join(runDir, "prompts", "t1.reviewer.1.diff");
    expect(readFileSync(diffPath, "utf-8")).toContain("export const small = 1;");
    const prompt = reviewerRuns[0]!.prompt;
    expect(prompt).toContain("## Review Mode: Attempt 1 (Full Review)");
    expect(prompt).toContain("UNIQUE_SPEC_LINE");
    expect(prompt).toContain("- Module behaves correctly");
    expect(prompt).toContain("## Verification Gates Passed");
    expect(prompt).toContain("- `test -f module.ts`");
    expect(prompt).toContain("- `test -f README.md`");
    expect(prompt).toContain("## Git Diff");
    expect(prompt).toContain("export const small = 1;");

    const history = readStateFile(join(runDir, "state.json")).tasks.t1?.review_history;
    expect(history).toHaveLength(1);
    expect(history![0]).toMatchObject({ attempt: 1, approved: true, issues: [] });
    expect(history![0]!.ref).toMatch(/^[0-9a-f]{40}$/);
    const type = await runGit(["cat-file", "-t", history![0]!.ref], repoRoot);
    expect(type.stdout.trim()).toBe("commit");
  });

  test("attempt 2 reviews only the incremental delta and cleans up review refs after merge", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    writeRunFiles(runDir, makeReviewTasksFile(repoRoot));
    let refsDuringRetry = "";
    const { adapters, reviewerRuns } = makeReviewAdapter(
      async (attempt, cwd) => {
        if (attempt === 1) {
          writeFileSync(join(cwd, "unchanged.ts"), "export const stable = 1;\n", "utf-8");
          writeFileSync(join(cwd, "buggy.ts"), "export const value = 'bug';\n", "utf-8");
        } else {
          refsDuringRetry = await listPatoRefs(repoRoot);
          writeFileSync(join(cwd, "buggy.ts"), "export const value = 'fixed';\n", "utf-8");
        }
      },
      [["value is wrong", "value lacks validation"]],
    );
    const config = makeTestConfig(worktreeRoot, {
      gates: { "**": ["test -f buggy.ts"] },
    });

    const { state } = await runOrchestrator({ repoRoot, runDir, config, adapters });

    expect(state.tasks.t1?.status).toBe("merged");
    expect(reviewerRuns).toHaveLength(2);
    const promptsDir = join(runDir, "prompts");
    const delta = readFileSync(join(promptsDir, "t1.reviewer.2.delta.diff"), "utf-8");
    expect(delta).toContain("buggy.ts");
    expect(delta).not.toContain("unchanged.ts");
    const fullPath = join(promptsDir, "t1.reviewer.2.diff");
    const full = readFileSync(fullPath, "utf-8");
    expect(full).toContain("unchanged.ts");
    expect(full).toContain("buggy.ts");

    const prompt = reviewerRuns[1]!.prompt;
    expect(prompt).toContain("Attempt 2 — Delta Verification");
    expect(prompt).toContain("- value is wrong\n- value lacks validation");
    expect(prompt).toContain("## Incremental Delta Diff");
    expect(prompt).toContain("buggy.ts");
    expect(prompt).not.toContain("unchanged.ts");
    expect(prompt).toContain("- `test -f buggy.ts`");
    expect(prompt).toContain(fullPath);
    expect(prompt).not.toContain("## Delta Diff Unavailable");

    const history = state.tasks.t1!.review_history!;
    expect(history.map((h) => [h.attempt, h.approved, h.issues])).toEqual([
      [1, false, ["value is wrong", "value lacks validation"]],
      [2, true, []],
    ]);
    expect(history[0]!.ref).not.toBe(history[1]!.ref);
    expect(refsDuringRetry).toContain(`refs/pato/${runId}/review-t1-1`);
    expect(await listPatoRefs(repoRoot)).toBe("");
  });

  test("resumed run with an unreachable previous ref falls back to the full diff", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile = makeReviewTasksFile(repoRoot);
    writeRunFiles(runDir, tasksFile);
    const seeded = createInitialState(tasksFile, "running");
    seeded.tasks.t1!.review_history = [
      {
        attempt: 1,
        ref: "0000000000000000000000000000000000000000",
        approved: false,
        issues: ["Fix validation"],
      },
    ];
    writeStateAtomic(join(runDir, "state.json"), seeded);
    const { adapters, reviewerRuns } = makeReviewAdapter((_attempt, cwd) => {
      writeFileSync(join(cwd, "module.ts"), "export const ok = true;\n", "utf-8");
    });

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config: makeTestConfig(worktreeRoot),
      adapters,
    });

    expect(state.tasks.t1?.status).toBe("merged");
    const prompt = reviewerRuns[0]!.prompt;
    expect(prompt).toContain("## Delta Diff Unavailable");
    expect(prompt).toContain("is not available");
    expect(prompt).toContain("- Fix validation");
    expect(prompt).toContain("## Git Diff");
    expect(prompt).toContain("export const ok = true;");
    expect(existsSync(join(runDir, "prompts", "t1.reviewer.2.diff"))).toBe(true);
    expect(existsSync(join(runDir, "prompts", "t1.reviewer.2.delta.diff"))).toBe(false);
    expect(state.tasks.t1?.review_history?.map((h) => h.attempt)).toEqual([1, 2]);
  });

  test("a failed snapshot is not used as the next delta baseline", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    writeRunFiles(runDir, makeReviewTasksFile(repoRoot));
    // A ref nested under the first snapshot ref name makes anchoring that snapshot fail.
    await runGit(["update-ref", `refs/pato/${runId}/review-t1-1/blocker`, "HEAD"], repoRoot);
    const { adapters, reviewerRuns } = makeReviewAdapter(
      (attempt, cwd) => {
        writeFileSync(join(cwd, "module.ts"), "export const ok = true;\n", "utf-8");
        if (attempt === 1) {
          writeFileSync(join(cwd, "stray.ts"), "export const stray = 1;\n", "utf-8");
        } else {
          rmSync(join(cwd, "stray.ts"));
        }
      },
      [["Delete stray.ts"]],
    );

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config: makeTestConfig(worktreeRoot),
      adapters,
    });

    expect(state.tasks.t1?.status).toBe("merged");
    const prompt = reviewerRuns[1]!.prompt;
    expect(prompt).toContain("## Delta Diff Unavailable");
    expect(prompt).toContain("- Delete stray.ts");
    expect(prompt).toContain("## Git Diff");
    expect(prompt).toContain("export const ok = true;");
    expect(prompt).not.toContain("(no changes since previous review)");
    expect(existsSync(join(runDir, "prompts", "t1.reviewer.2.delta.diff"))).toBe(false);
    const history = readStateFile(join(runDir, "state.json")).tasks.t1?.review_history;
    expect(history?.map((h) => h.snapshot_failed)).toEqual([true, undefined]);
  });

  test("resumed run does not use a recorded HEAD fallback as the delta baseline", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile = makeReviewTasksFile(repoRoot);
    writeRunFiles(runDir, tasksFile);
    const head = await runGit(["rev-parse", "HEAD"], repoRoot);
    const seeded = createInitialState(tasksFile, "running");
    seeded.tasks.t1!.review_history = [
      {
        attempt: 1,
        ref: head.stdout.trim(),
        snapshot_failed: true,
        approved: false,
        issues: ["Fix validation"],
      },
    ];
    writeStateAtomic(join(runDir, "state.json"), seeded);
    const { adapters, reviewerRuns } = makeReviewAdapter((_attempt, cwd) => {
      writeFileSync(join(cwd, "module.ts"), "export const ok = true;\n", "utf-8");
    });

    await runOrchestrator({ repoRoot, runDir, config: makeTestConfig(worktreeRoot), adapters });

    const prompt = reviewerRuns[0]!.prompt;
    expect(prompt).toContain("## Delta Diff Unavailable");
    expect(prompt).toContain("- Fix validation");
    expect(prompt).toContain("## Git Diff");
    expect(existsSync(join(runDir, "prompts", "t1.reviewer.2.delta.diff"))).toBe(false);
  });

  test("a base ref change between attempts falls back to the full diff", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    const tasksFile = makeReviewTasksFile(repoRoot);
    writeRunFiles(runDir, tasksFile);
    const { adapters, reviewerRuns } = makeReviewAdapter(
      async (attempt, cwd) => {
        if (attempt === 1) {
          writeFileSync(join(cwd, "module.ts"), "export const ok = false;\n", "utf-8");
          return;
        }
        // Advance the feature branch underneath the task, moving its merge base.
        writeFileSync(join(cwd, "upstream.txt"), "upstream\n", "utf-8");
        await runGit(["add", "upstream.txt"], cwd);
        await runGit(["commit", "-m", "upstream change"], cwd);
        await runGit(["update-ref", `refs/heads/${tasksFile.feature_branch}`, "HEAD"], cwd);
        writeFileSync(join(cwd, "module.ts"), "export const ok = true;\n", "utf-8");
      },
      [["ok must be true"]],
    );

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config: makeTestConfig(worktreeRoot),
      adapters,
    });

    expect(state.tasks.t1?.status).toBe("merged");
    const prompt = reviewerRuns[1]!.prompt;
    expect(prompt).toContain("## Delta Diff Unavailable");
    expect(prompt).toContain("rebase detected");
    expect(prompt).toContain("- ok must be true");
    expect(prompt).toContain("## Git Diff");
    expect(prompt).toContain("export const ok = true;");
  });

  test("truncates an oversized delta diff in the prompt and keeps it whole on disk", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    writeRunFiles(runDir, makeReviewTasksFile(repoRoot));
    const bigContent = Array.from(
      { length: 2_500 },
      (_, i) => `export const entry_${i} = "${"v".repeat(50)}";\n`,
    ).join("");
    const { adapters, reviewerRuns } = makeReviewAdapter(
      (attempt, cwd) => {
        writeFileSync(
          join(cwd, "big.ts"),
          attempt === 1 ? "export const entry = 0;\n" : bigContent,
          "utf-8",
        );
      },
      [["Add all entries"]],
    );

    const { state } = await runOrchestrator({
      repoRoot,
      runDir,
      config: makeTestConfig(worktreeRoot),
      adapters,
    });

    expect(state.tasks.t1?.status).toBe("merged");
    const deltaPath = join(runDir, "prompts", "t1.reviewer.2.delta.diff");
    const prompt = reviewerRuns[1]!.prompt;
    expect(prompt.length).toBeLessThan(40_000);
    expect(prompt).toMatch(/\.\.\.\[truncated: omitted \d+ bytes \/ \d+ lines of delta diff/);
    expect(prompt).toContain(deltaPath);
    for (const path of [deltaPath, join(runDir, "prompts", "t1.reviewer.2.diff")]) {
      const saved = readFileSync(path, "utf-8");
      expect(saved.length).toBeGreaterThan(128 * 1024);
      expect(saved).toContain("entry_2499");
    }
  });

  test("caps a multibyte delta diff by UTF-8 bytes and keeps it whole on disk", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    writeRunFiles(runDir, makeReviewTasksFile(repoRoot));
    // 20,000 CJK characters: under the cap in code units, about 60 KB in UTF-8.
    const content = `${"漢".repeat(100)}\n`.repeat(200);
    const { adapters, reviewerRuns } = makeReviewAdapter(
      (attempt, cwd) => {
        writeFileSync(join(cwd, "text.md"), attempt === 1 ? "draft\n" : content, "utf-8");
      },
      [["Add the text"]],
    );

    await runOrchestrator({ repoRoot, runDir, config: makeTestConfig(worktreeRoot), adapters });

    const deltaPath = join(runDir, "prompts", "t1.reviewer.2.delta.diff");
    const prompt = reviewerRuns[1]!.prompt;
    expect(Buffer.byteLength(prompt, "utf-8")).toBeLessThan(40_000);
    expect(prompt).toMatch(/\.\.\.\[truncated: omitted \d+ bytes \/ \d+ lines of delta diff/);
    expect(prompt).toContain(deltaPath);
    expect(readFileSync(deltaPath, "utf-8").split("漢")).toHaveLength(20_001);
  });

  test("forwards the configured reviewer max_turns to the adapter", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    writeRunFiles(runDir, makeReviewTasksFile(repoRoot));
    const { adapters, reviewerRuns } = makeReviewAdapter((_attempt, cwd) => {
      writeFileSync(join(cwd, "module.ts"), "export const ok = true;\n", "utf-8");
    });
    const config = makeTestConfig(worktreeRoot);
    config.roles.reviewer.max_turns = 3;

    await runOrchestrator({ repoRoot, runDir, config, adapters });

    expect(reviewerRuns.map((run) => run.maxTurns)).toEqual([3]);
  });

  test("reviewer output repair retry recovers invalid JSON via a 1-turn no-tool repair turn", async () => {
    const { repoRoot, worktreeRoot, runDir } = await initTempRepo();
    writeRunFiles(runDir, makeReviewTasksFile(repoRoot));

    const reviewerRuns: AgentRunOptions[] = [];
    const adapters = new AdapterRegistry([
      {
        name: "mock",
        async run(opts: AgentRunOptions): Promise<AgentRunResult> {
          const filename = opts.logPath.split("/").pop() ?? "";
          if (filename.includes(".builder.")) {
            writeFileSync(join(opts.cwd, "module.ts"), "export const ok = true;\n", "utf-8");
            return { rawOutput: "done", exitCode: 0, timedOut: false };
          }
          if (filename.includes(".reviewer.")) {
            reviewerRuns.push(opts);
            if (filename.endsWith(".repair.jsonl")) {
              // The 1-turn repair call returns valid review JSON.
              return {
                rawOutput: '{"approved": true, "issues": []}',
                exitCode: 0,
                timedOut: false,
              };
            }
            // Initial review: unrecoverably malformed JSON.
            return {
              rawOutput: '```json\n{"approved": \\true, "issues": []}\n```',
              exitCode: 0,
              timedOut: false,
            };
          }
          throw new Error(`Unexpected logPath ${opts.logPath}`);
        },
      },
    ]);

    const config = makeTestConfig(worktreeRoot);
    const { state } = await runOrchestrator({ repoRoot, runDir, config, adapters });

    expect(state.tasks.t1?.status).toBe("merged");
    expect(reviewerRuns).toHaveLength(2);
    expect(reviewerRuns[0]!.logPath).toBe(join(runDir, "logs", "t1.reviewer.1.jsonl"));
    // The repair turn logs separately so the original reviewer JSONL is preserved.
    expect(reviewerRuns[1]!.logPath).toBe(join(runDir, "logs", "t1.reviewer.1.repair.jsonl"));
    expect(reviewerRuns[1]!.tools).toEqual([]);
    expect(reviewerRuns[1]!.mcpTools).toEqual([]);
    expect(reviewerRuns[1]!.maxTurns).toBe(1);
    expect(reviewerRuns[1]!.prompt).toContain("Failed to parse valid JSON from agent output");
    expect(reviewerRuns[1]!.prompt).toContain('{"approved": \\true, "issues": []}');
  });
});

describe("runOrchestrator final E2E coordinator", () => {
  /** A run whose only task is already merged into its feature branch. */
  async function initMergedRun() {
    const repo = await initTempRepo();
    const runId = "20261227-120000-test";
    const featureBranch = `feat/${runId}`;
    await runGit(["branch", featureBranch, "main"], repo.repoRoot);
    const head = (await runGit(["rev-parse", featureBranch], repo.repoRoot)).stdout.trim();
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: featureBranch,
      repo_root: repo.repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Already merged",
          depends_on: [],
          files: [],
          instructions: "Nothing left to do",
          acceptance_criteria: ["done"],
        },
      ],
    };
    writeRunFiles(repo.runDir, tasksFile);
    const state = createInitialState(tasksFile, "running", process.pid);
    state.tasks.t1 = { ...state.tasks.t1!, status: "merged", commit_sha: head };
    const statePath = join(repo.runDir, "state.json");
    writeStateAtomic(statePath, state);

    /** Runs the orchestrator with a builder that writes `fixed.txt`, recording each agent call. */
    const run = async (config: PatoConfig, options: Partial<RunOrchestratorOptions> = {}) => {
      const calls: Array<{ role: string; state: ReturnType<typeof readStateFile> }> = [];
      const adapter: AgentAdapter = {
        name: "mock",
        async run(opts: AgentRunOptions): Promise<AgentRunResult> {
          const role = opts.model.replace("mock/", "");
          calls.push({ role, state: readStateFile(statePath) });
          if (role === "builder") {
            writeFileSync(join(opts.cwd, "fixed.txt"), "fixed\n", "utf-8");
          }
          return {
            rawOutput: JSON.stringify({ approved: true, issues: [] }),
            exitCode: 0,
            timedOut: false,
          };
        },
      };
      const result = await runOrchestrator({
        repoRoot: repo.repoRoot,
        runDir: repo.runDir,
        config,
        adapters: new AdapterRegistry([adapter]),
        ...options,
      });
      return { ...result, calls };
    };
    const featureHead = async () =>
      (await runGit(["rev-parse", featureBranch], repo.repoRoot)).stdout.trim();
    return { ...repo, statePath, featureBranch, head, run, featureHead };
  }

  const failingGate = "test -f fixed.txt";

  test("a baseline pass records the verified head and gate fingerprint without agents", async () => {
    const merged = await initMergedRun();
    const config = makeTestConfig(merged.worktreeRoot, { e2eGates: ["test -f README.md"] });

    const { state, calls } = await merged.run(config);

    expect(calls).toEqual([]);
    expect(state.status).toBe("completed");
    expect(state.e2e_gates.status).toBe("passed");
    expect(state.e2e_gates.verified_head).toBe(merged.head);
    expect(state.e2e_gates.gate_fingerprint).toBe(
      computeE2eGateFingerprint(["test -f README.md"], []),
    );
    expect(state.e2e_gates.last_log).toMatch(/^e2e\..+\.gate\.a1\.log$/);
  });

  test("opting out by config or CLI override spends no agent calls", async () => {
    for (const cli of [false, true]) {
      const merged = await initMergedRun();
      const config = makeTestConfig(merged.worktreeRoot, {
        e2eGates: [failingGate],
        e2eAutoHeal: cli,
      });

      const { state, calls } = await merged.run(
        config,
        cli ? { repoConfigs: { default: config }, cliOverrides: { e2eAutoHeal: false } } : {},
      );

      expect(calls).toEqual([]);
      expect(state.status).toBe("partial_failure");
      expect(state.e2e_gates.status).toBe("failed");
      expect(state.e2e_gates.results[0]?.exit_code).not.toBe(0);
      expect(state.e2e_gates.healing).toBeUndefined();
      expect(state.error).toContain(failingGate);
    }
  });

  test("heals a failing gate, keeping the baseline results until publication", async () => {
    const merged = await initMergedRun();
    const config = makeTestConfig(merged.worktreeRoot, {
      e2eGates: [failingGate],
      e2eAutoHeal: false,
    });

    // The CLI override re-enables healing on a pre-resolved repo config.
    const { state, e2eResult, calls } = await merged.run(config, {
      repoConfigs: { default: config },
      cliOverrides: { e2eAutoHeal: true },
    });

    expect(calls.map((call) => call.role)).toEqual(["builder", "reviewer"]);
    for (const [index, phase] of (["building", "reviewing"] as const).entries()) {
      const during = calls[index]!.state.e2e_gates;
      expect(during.status).toBe("running");
      expect(during.results[0]?.exit_code).not.toBe(0);
      expect(during.healing?.phase).toBe(phase);
      expect(during.last_log).toContain(`.${calls[index]!.role}.a1.jsonl`);
    }
    const head = await merged.featureHead();
    expect(head).not.toBe(merged.head);
    expect(state.status).toBe("completed");
    expect(state.e2e_gates.status).toBe("passed");
    expect(state.e2e_gates.results[0]?.exit_code).toBe(0);
    expect(state.e2e_gates.verified_head).toBe(head);
    expect(state.e2e_gates.healing?.fix_commit).toBe(head);
    expect(e2eResult?.passed).toBe(true);
    expect(state.tasks.t1?.commit_sha).toBe(merged.head);
    expect(state.merge_commit).toBeNull();
    expect(Object.keys(state.tasks)).toEqual(["t1"]);
  });

  test("an E2E retry heals without review when skipReview is set and leaves tasks alone", async () => {
    const merged = await initMergedRun();
    const config = makeTestConfig(merged.worktreeRoot, { e2eGates: [failingGate] });
    const first = await merged.run(config, { cliOverrides: { e2eAutoHeal: false } });

    const { state, calls } = await merged.run(config, { e2eRetry: { skipReview: true } });

    expect(calls.map((call) => call.role)).toEqual(["builder"]);
    expect(calls[0]?.state.stage).toBe("e2e_gates");
    expect(state.status).toBe("completed");
    expect(state.error).toBeNull();
    expect(state.tasks).toEqual(first.state.tasks);
  });

  test("an E2E retry preserves the failure when gates were removed or the branch is gone", async () => {
    const merged = await initMergedRun();
    const config = makeTestConfig(merged.worktreeRoot, {
      e2eGates: [failingGate],
      e2eAutoHeal: false,
    });
    const first = await merged.run(config);

    const removed = await merged.run(makeTestConfig(merged.worktreeRoot), {
      e2eRetry: { skipReview: false },
    });
    expect(removed.state.status).toBe("partial_failure");
    expect(removed.state.e2e_gates).toEqual(first.state.e2e_gates);
    expect(removed.state.error).toContain("no longer configured");

    await runGit(["branch", "-D", merged.featureBranch], merged.repoRoot);
    await expect(merged.run(config, { e2eRetry: { skipReview: false } })).rejects.toThrow(
      "does not exist",
    );
    const persisted = readStateFile(merged.statePath);
    expect(persisted.status).toBe("partial_failure");
    expect(persisted.pid).toBeNull();
    expect(persisted.e2e_gates).toEqual(first.state.e2e_gates);
    expect((await runGit(["branch", "--list", merged.featureBranch], merged.repoRoot)).stdout).toBe(
      "",
    );
  });
});

describe("runOrchestrator auto-PR", () => {
  const runId = "20261227-120000-test";
  const featureBranch = `feat/${runId}`;
  const prUrl = "https://github.com/acme/repo/pull/7";

  /** A run whose only task is already merged, with `origin` optionally set to a bare repo. */
  async function initPrRun(options: { remote?: boolean; autoPr?: boolean } = {}) {
    const repo = await initTempRepo();
    await runGit(["branch", featureBranch, "main"], repo.repoRoot);
    const bare = join(repo.base, "origin.git");
    if (options.remote !== false) {
      await runGit(["init", "--bare", bare], repo.base);
      await runGit(["remote", "add", "origin", bare], repo.repoRoot);
    }
    const tasksFile: TasksFile = {
      run_id: runId,
      base_branch: "main",
      feature_branch: featureBranch,
      repo_root: repo.repoRoot,
      tasks: [
        {
          id: "t1",
          title: "Already merged",
          depends_on: [],
          files: [],
          instructions: "Nothing left to do",
          acceptance_criteria: ["done"],
        },
      ],
    };
    writeRunFiles(repo.runDir, tasksFile);
    const state = createInitialState(tasksFile, "running", process.pid);
    state.tasks.t1 = { ...state.tasks.t1!, status: "merged" };
    if (options.autoPr !== undefined) {
      state.auto_pr = options.autoPr;
    }
    const statePath = join(repo.runDir, "state.json");
    writeStateAtomic(statePath, state);
    return { ...repo, bare, statePath };
  }

  /**
   * Real git, including the push to the bare remote. `gh` is faked, and with `github` the push
   * URL of `origin` reads as a GitHub repo, since a bare directory is never one.
   */
  function createPrRunner(options: { github?: boolean; fail?: "auth" | "pr create" } = {}) {
    const ghCalls: string[] = [];
    const gitCalls: string[] = [];
    const statesAtCreate: Array<ReturnType<typeof readStateFile>> = [];
    let statePath = "";
    const runner: PrCommandRunner = {
      async runGit(args, cwd) {
        gitCalls.push(args.join(" "));
        const res = await defaultPrCommandRunner.runGit(args, cwd);
        const isPushUrl = args.join(" ") === "remote get-url --push origin";
        if (options.github !== false && isPushUrl && res.exitCode === 0) {
          return { ...res, stdout: `https://github.com/acme/${basename(cwd)}.git\n` };
        }
        return res;
      },
      async runGh(args) {
        const command = args.slice(0, 2).join(" ");
        ghCalls.push(command);
        if (command === "auth status") {
          return options.fail === "auth"
            ? { exitCode: 1, stdout: "", stderr: "not logged in to github.com" }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        if (command === "pr create") {
          statesAtCreate.push(readStateFile(statePath));
          return options.fail === "pr create"
            ? { exitCode: 1, stdout: "", stderr: "GraphQL: rate limited" }
            : { exitCode: 0, stdout: `${prUrl}\n`, stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "no pull requests found" };
      },
    };
    const watch = (path: string) => {
      statePath = path;
      return runner;
    };
    return { watch, ghCalls, gitCalls, statesAtCreate };
  }

  const autoPrConfig = (worktreeRoot: string, autoPr: boolean): PatoConfig => {
    const config = makeTestConfig(worktreeRoot);
    return { ...config, engine: { ...config.engine, auto_pr: autoPr } };
  };

  test("pushes and records the PR when enabled by config, state.auto_pr, or the CLI", async () => {
    for (const source of ["config", "state", "cli"] as const) {
      const run = await initPrRun({ autoPr: source === "state" ? true : undefined });
      const pr = createPrRunner();

      const { state, prResult } = await runOrchestrator({
        runDir: run.runDir,
        config: autoPrConfig(run.worktreeRoot, source === "config"),
        cliOverrides: source === "cli" ? { autoPr: true } : undefined,
        prRunner: pr.watch(run.statePath),
      });

      expect(prResult?.result?.outcomes.map((o) => o.status)).toEqual(["created"]);
      // The run reads as completed but still owned while the PR is being opened.
      expect(pr.statesAtCreate.map((s) => [s.status, s.stage, s.pid])).toEqual([
        ["completed", "done", process.pid],
      ]);
      expect((await runGit(["branch", "--list", featureBranch], run.bare)).stdout).toContain(
        featureBranch,
      );
      const persisted = readStateFile(run.statePath);
      for (const recorded of [state, persisted]) {
        expect(recorded.status).toBe("completed");
        expect(recorded.error).toBeNull();
        expect(recorded.pid).toBeNull();
        expect(recorded.pr_url).toBe(prUrl);
        expect(recorded.pr_urls).toEqual({ default: prUrl });
        expect(recorded.pr_created_at).toEqual(expect.any(String));
        expect(recorded.pr).toEqual({ url: prUrl, number: 7, state: "open" });
        expect(recorded.prs).toEqual({ default: { url: prUrl, number: 7, state: "open" } });
      }
    }
  });

  test("the CLI override beats state.auto_pr, which beats config", async () => {
    const cases = [
      { cli: false, plan: true, config: true, opens: false },
      { cli: true, plan: false, config: false, opens: true },
      { cli: undefined, plan: false, config: true, opens: false },
      { cli: undefined, plan: true, config: false, opens: true },
    ];
    for (const { cli, plan, config, opens } of cases) {
      const run = await initPrRun({ autoPr: plan });
      const pr = createPrRunner();

      const { state } = await runOrchestrator({
        runDir: run.runDir,
        config: autoPrConfig(run.worktreeRoot, config),
        cliOverrides: { autoPr: cli },
        prRunner: pr.watch(run.statePath),
      });

      expect(state.status).toBe("completed");
      expect(state.pr_url).toBe(opens ? prUrl : undefined);
      expect(pr.ghCalls.includes("pr create")).toBe(opens);
    }
  });

  test("skips a repo with no remote or a local path remote without recording an error", async () => {
    for (const [remote, reason] of [
      [false, 'git remote "origin" is not configured'],
      [true, 'git remote "origin" is not a GitHub remote'],
    ] as const) {
      const run = await initPrRun({ remote });
      const pr = createPrRunner({ github: false });
      const logs: string[] = [];

      const { state, prResult } = await runOrchestrator({
        runDir: run.runDir,
        config: autoPrConfig(run.worktreeRoot, true),
        prRunner: pr.watch(run.statePath),
        log: (message) => logs.push(message),
      });

      expect(state.status).toBe("completed");
      expect(state.error).toBeNull();
      expect(state.pr_url).toBeUndefined();
      expect(prResult?.result).toBeNull();
      expect(logs).toContain(`[auto-pr] Skipping repo "default": ${reason}`);
      expect(pr.ghCalls).toEqual([]);
    }
  });

  test("never attempts auto-PR for a partial_failure or already merged run", async () => {
    for (const merged of [false, true]) {
      const run = await initPrRun();
      if (merged) {
        const recorded = readStateFile(run.statePath);
        writeStateAtomic(run.statePath, { ...recorded, merged_at: recorded.started_at });
      }
      const pr = createPrRunner();
      const config = autoPrConfig(run.worktreeRoot, true);

      const { state, prResult } = await runOrchestrator({
        runDir: run.runDir,
        config: {
          ...config,
          e2e_gates: merged ? [] : ["false"],
          engine: { ...config.engine, e2e_auto_heal: false },
        },
        prRunner: pr.watch(run.statePath),
      });

      expect(state.status).toBe(merged ? "completed" : "partial_failure");
      expect(prResult).toBeUndefined();
      expect([...pr.gitCalls, ...pr.ghCalls]).toEqual([]);
    }
  });

  test("keeps the run completed and records gh auth or PR creation failures", async () => {
    for (const [fail, message] of [
      ["auth", "not logged in to github.com"],
      ["pr create", "GraphQL: rate limited"],
    ] as const) {
      const run = await initPrRun();
      const pr = createPrRunner({ fail });

      const { state } = await runOrchestrator({
        runDir: run.runDir,
        config: autoPrConfig(run.worktreeRoot, true),
        prRunner: pr.watch(run.statePath),
      });

      const persisted = readStateFile(run.statePath);
      expect(persisted.status).toBe("completed");
      expect(persisted.pid).toBeNull();
      expect(persisted.error).toStartWith("Auto-PR failed:");
      expect(persisted.error).toContain(message);
      expect(persisted.error).toBe(state.error);
      expect(persisted.pr_url).toBeUndefined();
    }
  });
});
