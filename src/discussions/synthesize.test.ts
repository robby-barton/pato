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
import { dirname, join } from "node:path";
import { PiAdapter } from "../engine/adapters/pi.ts";
import type { AgentAdapter, AgentRunOptions, AgentRunResult } from "../engine/adapters/types.ts";
import { runGit } from "../engine/git.ts";
import { createInitialState, writeStateAtomic } from "../engine/runner.ts";
import { UiApiError } from "../ui/runs.ts";
import { appendMessage, createDiscussion, type Discussion, updateDiscussion } from "./store.ts";
import {
  type SynthesisTarget,
  type SynthesizeDiscussionOptions,
  synthesizeFromDiscussion,
} from "./synthesize.ts";

const RUN_ID = "20270101-101010-add-widgets";

let tmp: string;
let repo: string;
let dir: string;
let runsRoot: string;
let globalConfigPath: string;

beforeEach(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "pato-synthesize-test-")));
  repo = join(tmp, "widget-repo");
  dir = join(tmp, "discussions");
  runsRoot = join(tmp, "runs");
  globalConfigPath = join(tmp, "config.yaml");
  writeFileSync(
    globalConfigPath,
    "roles:\n  planner:\n    model: test/planner-model\n    thinking: high\n    max_turns: 7\n    idle_timeout_sec: 33\n",
  );
  mkdirSync(repo);
  expect((await runGit(["init", "-b", "trunk"], repo)).exitCode).toBe(0);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function discuss(scope: "repo" | "run" = "repo"): Discussion {
  const { id } = createDiscussion(dir, {
    scope,
    repoPath: repo,
    runId: scope === "run" ? RUN_ID : undefined,
    title: "Widget caching",
  });
  appendMessage(dir, id, { role: "user", content: "How should widgets be cached?" });
  return appendMessage(dir, id, {
    role: "assistant",
    content: "Use an LRU cache in the widget store.",
    toolCalls: [{ name: "read", summary: "read src/widgets.ts", status: "done" }],
  });
}

function fakeAdapter(result: Partial<AgentRunResult> = {}) {
  const calls: AgentRunOptions[] = [];
  const adapter: AgentAdapter = {
    name: "fake",
    async run(opts) {
      calls.push(opts);
      writeFileSync(opts.logPath, "log");
      return { rawOutput: "Synthesized text", exitCode: 0, timedOut: false, ...result };
    },
  };
  return { adapter, calls };
}

function synthesize(
  id: string,
  target: SynthesisTarget,
  options: Partial<SynthesizeDiscussionOptions> = {},
) {
  return synthesizeFromDiscussion(id, target, {
    discussionsDir: dir,
    runsRoot,
    globalConfigPath,
    ...options,
  });
}

function snapshot(discussion: Discussion): [string, string] {
  return [
    readFileSync(join(dir, `${discussion.id}.json`), "utf-8"),
    readFileSync(discussion.piSessionPath, "utf-8"),
  ];
}

describe("synthesizeFromDiscussion", () => {
  test("synthesizes a plan read-only without touching the discussion or session", async () => {
    const discussion = discuss();
    writeFileSync(discussion.piSessionPath, '{"type":"session"}\n');
    const before = snapshot(discussion);
    const { adapter, calls } = fakeAdapter({
      rawOutput: "\n# Cache widgets\n\n## Goal\n\nCache them.\n",
    });

    const result = await synthesize(discussion.id, "plan", { adapter });

    expect(result).toEqual({
      prompt: "# Cache widgets\n\n## Goal\n\nCache them.",
      title: "Cache widgets",
    });
    const opts = calls[0]!;
    expect(opts).toMatchObject({
      cwd: repo,
      model: "test/planner-model",
      thinking: "high",
      maxTurns: 7,
      idleTimeoutSec: 33,
      tools: ["read", "grep", "find", "ls"],
      mcpTools: [],
    });
    expect(opts.systemPrompt).toContain(`Path: ${repo}`);
    for (const expected of [
      "`New Plan` prompt",
      "## Goal",
      "## Files to Inspect",
      "numbered list",
      "## Non-Goals",
      "## Verification",
      "### User\n\nHow should widgets be cached?",
      "### Assistant\n\nUse an LRU cache in the widget store.\n\nTools used: read src/widgets.ts",
    ]) {
      expect(opts.prompt).toContain(expected);
    }
    expect(snapshot(discussion)).toEqual(before);
    expect(existsSync(dirname(opts.logPath))).toBe(false);
  });

  test("synthesizes a general discussion without tools or code references", async () => {
    mkdirSync(join(repo, ".pato"));
    writeFileSync(
      join(repo, ".pato", "gates.yaml"),
      "roles:\n  planner:\n    model: test/cwd-model\n",
    );
    const { id } = createDiscussion(dir, { scope: "general", title: "Naming" });
    appendMessage(dir, id, { role: "user", content: "What should the tool be called?" });
    const { adapter, calls } = fakeAdapter({ rawOutput: "# Pick a name\n\n## Goal\n\nName it." });
    const originalCwd = process.cwd();
    process.chdir(repo);
    let result: Awaited<ReturnType<typeof synthesize>>;
    try {
      result = await synthesize(id, "plan", { adapter });
    } finally {
      process.chdir(originalCwd);
    }

    expect(result).toEqual({
      prompt: "# Pick a name\n\n## Goal\n\nName it.",
      title: "Pick a name",
    });
    const opts = calls[0]!;
    expect(opts).toMatchObject({ cwd: dir, model: "test/planner-model", tools: [], mcpTools: [] });
    expect(opts.systemPrompt).toContain("not attached to a repository");
    expect(opts.prompt).toContain("## Goal\n## Requirements");
    expect(opts.prompt).toContain("What should the tool be called?");
    expect(opts.prompt).not.toContain("## Files to Inspect");
    expect(opts.prompt).not.toContain("against the code");
  });

  test("asks for Revise Plan feedback with run context", async () => {
    const tasksFile = {
      run_id: RUN_ID,
      base_branch: "trunk",
      feature_branch: "feat/add-widgets",
      repo_root: repo,
      tasks: [],
    };
    writeStateAtomic(
      join(runsRoot, RUN_ID, "state.json"),
      createInitialState(tasksFile, "partial_failure"),
    );
    const discussion = discuss("run");
    const { adapter, calls } = fakeAdapter({ rawOutput: "Split t1.\n\n# Not a leading heading" });

    const result = await synthesize(discussion.id, "revise", { adapter });

    expect(result).toEqual({
      prompt: "Split t1.\n\n# Not a leading heading",
      title: "Widget caching",
    });
    expect(calls[0]!.systemPrompt).toContain(`Run ID: ${RUN_ID}`);
    expect(calls[0]!.prompt).toContain("Revise Plan (replan)");
    expect(calls[0]!.prompt).not.toContain("New Plan");
  });

  test("bounds a long transcript, keeping the opening request and newest messages", async () => {
    const { id } = discuss();
    for (let index = 0; index < 60; index++) {
      appendMessage(dir, id, { role: "user", content: `turn-${index} ${"x".repeat(1_000)}` });
    }
    const { adapter, calls } = fakeAdapter();

    await synthesize(id, "plan", { adapter });
    await synthesize(id, "plan", { adapter, maxTranscriptChars: 3_000 });

    const [byDefault, small] = calls.map(
      (call) => call.prompt.split("## Discussion transcript")[1]!,
    );
    expect(byDefault!.length).toBeLessThan(24_200);
    expect(byDefault!.length).toBeGreaterThan(20_000);
    expect(small!.length).toBeLessThan(3_200);
    for (const transcript of [byDefault!, small!]) {
      expect(transcript).toContain("How should widgets be cached?");
      expect(transcript).toContain("turn-59 ");
      expect(transcript).not.toContain("turn-0 ");
      expect(transcript).toContain("earlier messages omitted");
      expect(transcript).toContain("truncated: omitted");
    }
  });

  test("runs Pi without a session and removes its temporary files", async () => {
    const executable = join(tmp, "fake-pi");
    const argsFile = join(tmp, "args");
    const event = { type: "message_end", message: { role: "assistant", content: "# From Pi" } };
    writeFileSync(
      executable,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\ncat > /dev/null\necho '${JSON.stringify(event)}'\n`,
    );
    chmodSync(executable, 0o755);
    const discussion = discuss();

    const result = await synthesize(discussion.id, "plan", {
      adapter: new PiAdapter({ executable }),
    });

    expect(result).toEqual({ prompt: "# From Pi", title: "From Pi" });
    const args = readFileSync(argsFile, "utf-8").trim().split("\n");
    expect(args).toContain("--no-session");
    expect(args).toContain("--no-mcp");
    expect(args).not.toContain("--session");
    expect(args[args.indexOf("--tools") + 1]).toBe("read,grep,find,ls");
    expect(existsSync(args[args.indexOf("--system-prompt") + 1]!)).toBe(false);
    expect(existsSync(discussion.piSessionPath)).toBe(false);
  });

  test("reports agent failures and still cleans up", async () => {
    const { id } = discuss();
    for (const [result, reason] of [
      [{ exitCode: 2 }, "exited with code 2"],
      [{ timedOut: true, exitCode: 124 }, "timed out after 33s"],
      [{ rawOutput: "  \n" }, "returned no output"],
    ] as const) {
      const { adapter, calls } = fakeAdapter(result);
      await expect(synthesize(id, "plan", { adapter })).rejects.toThrow(reason);
      expect(existsSync(dirname(calls[0]!.logPath))).toBe(false);
    }

    let logDir = "";
    const adapter: AgentAdapter = {
      name: "broken",
      async run(opts) {
        logDir = dirname(opts.logPath);
        throw new Error("spawn pi ENOENT");
      },
    };
    await expect(synthesize(id, "plan", { adapter })).rejects.toThrow("spawn pi ENOENT");
    expect(logDir).not.toBe("");
    expect(existsSync(logDir)).toBe(false);
  });

  test("rejects unknown, busy, and empty discussions without running the agent", async () => {
    const { adapter, calls } = fakeAdapter();
    const expectStatus = async (
      id: string,
      status: number,
      isRunning?: (id: string) => boolean,
    ) => {
      const error = await synthesize(id, "plan", { adapter, isRunning }).catch((err) => err);
      expect(error).toBeInstanceOf(UiApiError);
      expect(error.status).toBe(status);
    };
    const empty = createDiscussion(dir, { scope: "repo", repoPath: repo });
    const busy = discuss();

    await expectStatus("missing", 404);
    await expectStatus(empty.id, 400);
    await expectStatus(busy.id, 409, (id) => id === busy.id);
    updateDiscussion(dir, busy.id, { status: "running" });
    await expectStatus(busy.id, 409);
    expect(calls).toHaveLength(0);
  });
});
