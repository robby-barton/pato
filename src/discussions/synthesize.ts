/**
 * Turns a discussion into a ready-to-use `New Plan` prompt or Revise Plan feedback with a one-shot,
 * read-only agent turn. The discussion and its Pi session are never modified.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { PiAdapter } from "../engine/adapters/pi.ts";
import type { AgentAdapter } from "../engine/adapters/types.ts";
import { truncatePromptContext } from "../prompts.ts";
import { UiApiError } from "../ui/runs.ts";
import { type BuildDiscussionContextOptions, buildDiscussionContext } from "./context.ts";
import { type DiscussionMessage, getDiscussion } from "./store.ts";

export type SynthesisTarget = "plan" | "revise";

export interface SynthesisResult {
  prompt: string;
  title?: string;
}

export interface SynthesizeDiscussionOptions extends BuildDiscussionContextOptions {
  discussionsDir: string;
  /** Reports a turn that is in flight in this process. */
  isRunning?: (id: string) => boolean;
  adapter?: AgentAdapter;
  globalConfigPath?: string;
  maxTranscriptChars?: number;
}

const READ_ONLY_TOOLS = ["read", "grep", "find", "ls"];
const DEFAULT_MAX_TRANSCRIPT_CHARS = 24_000;

const TARGET_INSTRUCTIONS: Record<SynthesisTarget, string> = {
  plan: `Write a \`New Plan\` prompt that a planner with no access to this discussion can act on. It must be clean, self-contained Markdown: a \`# \` title heading followed by these sections:

## Goal
## Files to Inspect
## Requirements (a numbered list)
## Non-Goals
## Verification`,
  revise: `Write revision feedback for the run's Revise Plan (replan) flow, where a planner updates the existing task plan from your text. Be concise and actionable: state which tasks, dependencies, or acceptance criteria to add, change, or remove and why. Do not restate the parts of the plan that should stay as they are.`,
};

/**
 * Renders the conversation within roughly `maxChars`. When it does not fit, keeps the opening
 * request and fills the rest with the newest messages, which hold the latest decisions.
 */
function renderTranscript(messages: DiscussionMessage[], maxChars: number): string {
  const blocks = messages.map(({ role, content, toolCalls }) => {
    const tools = toolCalls?.map((call) => call.summary).join("; ");
    const speaker = role === "user" ? "User" : "Assistant";
    return `### ${speaker}\n\n${content.trim()}${tools ? `\n\nTools used: ${tools}` : ""}`;
  });
  const full = blocks.join("\n\n");
  if (full.length <= maxChars) return full;

  const clip = (text: string, limit: number) =>
    truncatePromptContext(text, limit, { label: "transcript message" }).text;
  const [opening = "", ...later] = blocks;
  const head = clip(opening, later.length > 0 ? Math.floor(maxChars / 4) : maxChars);
  const recent: string[] = [];
  let remaining = maxChars - head.length;
  while (later.length > 0 && remaining > 0) {
    const block = clip(later.pop()!, remaining);
    recent.unshift(block);
    remaining -= block.length + 2;
  }
  const omitted = later.length > 0 ? `[${later.length} earlier messages omitted]` : "";
  return [head, omitted, ...recent].filter(Boolean).join("\n\n");
}

export async function synthesizeFromDiscussion(
  id: string,
  target: SynthesisTarget,
  options: SynthesizeDiscussionOptions,
): Promise<SynthesisResult> {
  const discussion = getDiscussion(options.discussionsDir, id);
  if (!discussion) {
    throw new UiApiError(404, "NOT_FOUND", `Discussion not found: ${id}`);
  }
  if (discussion.status === "running" || options.isRunning?.(id)) {
    throw new UiApiError(409, "TURN_IN_PROGRESS", "Wait for the current turn to finish");
  }
  if (discussion.messages.length === 0) {
    throw new UiApiError(400, "EMPTY_DISCUSSION", "The discussion has no messages to synthesize");
  }

  const context = await buildDiscussionContext(discussion, options);
  const { planner } = loadConfig({
    repoRoot: discussion.repoPath ?? null,
    globalConfigPath: options.globalConfigPath,
    warn: () => {},
  }).roles;
  const transcript = renderTranscript(
    discussion.messages,
    options.maxTranscriptChars ?? DEFAULT_MAX_TRANSCRIPT_CHARS,
  );
  // Without a repository there is no code to verify against or files to list.
  const verify = discussion.repoPath
    ? " Verify file paths and claims against the code where useful."
    : "";
  const instructions = discussion.repoPath
    ? TARGET_INSTRUCTIONS[target]
    : TARGET_INSTRUCTIONS[target].replace("## Files to Inspect\n", "");
  const prompt = `Synthesize the discussion below.${verify}

${instructions}

Reply with the Markdown document only: no preamble, commentary, or surrounding code fence.

## Discussion transcript

${transcript}`;

  const logDir = mkdtempSync(join(tmpdir(), "pato-synthesize-"));
  try {
    const result = await (options.adapter ?? new PiAdapter()).run({
      cwd: context.cwd,
      model: planner.model,
      thinking: planner.thinking,
      tools: discussion.repoPath ? [...READ_ONLY_TOOLS] : [],
      mcpTools: [],
      systemPrompt: context.systemPrompt,
      prompt,
      maxTurns: planner.max_turns,
      idleTimeoutSec: planner.idle_timeout_sec,
      logPath: join(logDir, "synthesize.jsonl"),
    });
    const output = result.rawOutput.trim();
    if (result.timedOut || result.exitCode !== 0 || !output) {
      const reason = result.timedOut
        ? `timed out after ${planner.idle_timeout_sec}s without output`
        : result.exitCode !== 0
          ? `agent exited with code ${result.exitCode}`
          : "agent returned no output";
      throw new UiApiError(500, "SYNTHESIS_FAILED", `Synthesis failed: ${reason}`);
    }
    const heading = /^# +(.+)/.exec(output)?.[1]?.trim();
    return { prompt: output, title: heading || discussion.title };
  } finally {
    rmSync(logDir, { recursive: true, force: true });
  }
}
