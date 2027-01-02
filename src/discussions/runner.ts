/**
 * Runs discussion turns as read-only, resumable `pi` sessions: one active turn per discussion,
 * with text and tool activity streamed to the SSE hub and the result persisted to the store.
 */
import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { loadConfig, resolveChatConfig } from "../config.ts";
import { extractAssistantTextFromPiJsonl } from "../engine/adapters/pi.ts";
import type { ThinkingLevel } from "../schemas.ts";
import type { DiscussionSseEventName, UiEventHub } from "../ui/events.ts";
import type { PushNotificationPayload } from "../ui/push.ts";
import { UiApiError } from "../ui/runs.ts";
import { buildDiscussionContext } from "./context.ts";
import {
  appendMessage,
  type Discussion,
  type DiscussionMessage,
  type DiscussionToolCall,
  getDiscussion,
  updateDiscussion,
} from "./store.ts";

/** The only tools a discussion may use; role config can never widen this. */
export const READ_ONLY_DISCUSSION_TOOLS = ["read", "grep", "find", "ls"] as const;

const MAX_SUMMARY_CHARS = 200;
const MAX_STDERR_CHARS = 2_000;

export interface DiscussionPiArgsOptions {
  piSessionPath: string;
  model: string;
  thinking?: ThinkingLevel;
  systemPromptPath: string;
  /** Defaults to `READ_ONLY_DISCUSSION_TOOLS`; an empty list disables all tools. */
  tools?: readonly string[];
}

/** The user message is not an argument: it is delivered over `stdin`. */
export function buildDiscussionPiArgs(opts: DiscussionPiArgsOptions): string[] {
  const tools = opts.tools ?? READ_ONLY_DISCUSSION_TOOLS;
  return [
    "-p",
    "--mode",
    "json",
    "--session",
    opts.piSessionPath,
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--no-mcp",
    "--model",
    opts.model,
    ...(opts.thinking ? ["--thinking", opts.thinking] : []),
    ...(tools.length > 0 ? ["--tools", tools.join(",")] : ["--no-tools"]),
    "--system-prompt",
    opts.systemPromptPath,
  ];
}

export type SpawnPi = (args: string[], options: SpawnOptions) => ChildProcess;

export interface DiscussionRunnerOptions {
  discussionsDir: string;
  runsRoot: string;
  hub: UiEventHub;
  globalConfigPath?: string;
  /** Called when a turn completes or fails, but not when it is aborted. */
  onNotify?: (payload: PushNotificationPayload) => unknown;
  spawnPi?: SpawnPi;
  /** These three override the chat config (`chats`, falling back to the planner role). */
  model?: string;
  thinking?: ThinkingLevel;
  idleTimeoutSec?: number;
  /** Grace period in ms between SIGTERM and SIGKILL (default: 5000). */
  hardKillGraceMs?: number;
}

export interface StartedDiscussionTurn {
  /** The discussion as it stands when the turn starts. */
  discussion: Discussion;
  /** The appended user message. */
  message: DiscussionMessage;
  /** Resolves with the persisted result, or `null` if the discussion was deleted meanwhile. */
  done: Promise<Discussion | null>;
}

export type DiscussionRunner = ReturnType<typeof createDiscussionRunner>;

interface ActiveTurn {
  aborted: boolean;
  /** Set while the Pi process is running. */
  terminate?: () => void;
  done: Promise<Discussion | null>;
  text: string;
  /** Whether the next text delta belongs to a new assistant message. */
  newMessage: boolean;
  /** Keyed by Pi's tool call ID. */
  toolCalls: Map<string, DiscussionToolCall>;
  /** Pi exits 0 in JSON mode when the model request fails, so the events carry the error. */
  modelError?: string;
}

type JsonObject = Record<string, unknown>;

function parseJsonObject(line: string): JsonObject | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as JsonObject) : null;
  } catch {
    return null;
  }
}

/** E.g. `read src/ui/server.ts` or `grep "foo" src/`, with paths relative to `cwd`. */
function toolSummary(name: string, args: unknown, cwd: string): string {
  const { pattern, path } = (args ?? {}) as JsonObject;
  const parts = [name];
  if (typeof pattern === "string") parts.push(JSON.stringify(pattern));
  if (typeof path === "string") {
    parts.push(path.startsWith(`${cwd}${sep}`) ? relative(cwd, path) : path);
  }
  const summary = parts.join(" ");
  return summary.length > MAX_SUMMARY_CHARS
    ? `${summary.slice(0, MAX_SUMMARY_CHARS - 1)}…`
    : summary;
}

/** Pi refuses to resume a session whose recorded cwd is gone, such as a pruned run worktree. */
function repointSessionCwd(sessionPath: string, cwd: string): void {
  if (!existsSync(sessionPath)) return;
  const session = readFileSync(sessionPath, "utf-8");
  const end = session.indexOf("\n");
  const header = parseJsonObject(session.slice(0, end));
  if (header?.type !== "session" || typeof header.cwd !== "string" || existsSync(header.cwd))
    return;
  writeFileSync(sessionPath, `${JSON.stringify({ ...header, cwd })}${session.slice(end)}`);
}

export function createDiscussionRunner(options: DiscussionRunnerOptions) {
  const { runsRoot, hub, onNotify, hardKillGraceMs = 5_000 } = options;
  // Pi runs in the repository or a worktree, so the paths passed to it must be absolute.
  const dir = resolve(options.discussionsDir);
  const spawnPi: SpawnPi = options.spawnPi ?? ((args, opts) => spawn("pi", args, opts));
  const activeTurns = new Map<string, ActiveTurn>();

  const emit = (event: DiscussionSseEventName, { id, runId }: Discussion, data: JsonObject): void =>
    hub.emit(event, { discussionId: id, runId, ...data });

  function handleLine(discussion: Discussion, turn: ActiveTurn, cwd: string, line: string): void {
    const event = parseJsonObject(line);
    if (!event) return;
    const toolCallId = String(event.toolCallId);
    const emitTool = (tool: DiscussionToolCall): void => {
      turn.toolCalls.set(toolCallId, tool);
      emit("discussion.tool", discussion, { toolCallId, tool });
    };

    if (event.type === "message_update") {
      const update = event.assistantMessageEvent as JsonObject | undefined;
      if (update?.type !== "text_delta" || typeof update.delta !== "string") return;
      const delta = `${turn.newMessage && turn.text ? "\n\n" : ""}${update.delta}`;
      turn.newMessage = false;
      turn.text += delta;
      emit("discussion.delta", discussion, { delta });
    } else if (event.type === "message_end") {
      turn.newMessage = true;
      const message = event.message as JsonObject | undefined;
      if (message?.role !== "assistant") return;
      const failed = message.stopReason === "error" || message.stopReason === "aborted";
      turn.modelError = failed
        ? String(message.errorMessage || `Request ${message.stopReason}`)
        : undefined;
    } else if (event.type === "tool_execution_start") {
      const name = String(event.toolName);
      emitTool({ name, summary: toolSummary(name, event.args, cwd), status: "running" });
    } else if (event.type === "tool_execution_end") {
      const tool = turn.toolCalls.get(toolCallId);
      if (tool) emitTool({ ...tool, status: event.isError === true ? "error" : "done" });
    }
  }

  /** Runs the Pi process to completion; returns what went wrong, if anything. */
  function runPi(
    discussion: Discussion,
    turn: ActiveTurn,
    cwd: string,
    args: string[],
    prompt: string,
    idleTimeoutSec: number,
  ): Promise<string | undefined> {
    return new Promise((settle, reject) => {
      const useProcessGroup = process.platform !== "win32";
      const child = spawnPi(args, {
        cwd,
        stdio: ["pipe", "pipe", "pipe"],
        detached: useProcessGroup,
        env: process.env,
      });

      let stdout = "";
      let pendingLine = "";
      let stderr = "";
      let timedOut = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let hardKillTimer: ReturnType<typeof setTimeout> | undefined;

      const killTree = (signal: NodeJS.Signals): void => {
        if (child.pid !== undefined && useProcessGroup) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch {
            // The process group is already gone; fall through to a direct kill.
          }
        }
        child.kill(signal);
      };
      turn.terminate = () => {
        if (hardKillTimer) return;
        clearTimeout(idleTimer);
        killTree("SIGTERM");
        hardKillTimer = setTimeout(() => killTree("SIGKILL"), hardKillGraceMs);
      };
      const resetIdleTimer = (): void => {
        if (idleTimeoutSec <= 0 || hardKillTimer) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          timedOut = true;
          turn.terminate?.();
        }, idleTimeoutSec * 1_000);
      };
      const cleanup = (): void => {
        clearTimeout(idleTimer);
        clearTimeout(hardKillTimer);
        turn.terminate = undefined;
      };

      // Ignore EPIPE when Pi exits before consuming the prompt.
      child.stdin?.on("error", () => {});
      child.stdin?.end(prompt, "utf-8");
      child.stdout?.setEncoding("utf-8").on("data", (chunk: string) => {
        resetIdleTimer();
        stdout += chunk;
        const lines = (pendingLine + chunk).split("\n");
        pendingLine = lines.pop()!;
        for (const line of lines) handleLine(discussion, turn, cwd, line);
      });
      child.stderr?.setEncoding("utf-8").on("data", (chunk: string) => {
        resetIdleTimer();
        stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS);
      });
      child.on("error", (err) => {
        cleanup();
        reject(err);
      });
      child.on("close", (code, signal) => {
        // Reap anything in the group that outlived Pi after ignoring SIGTERM.
        if (hardKillTimer && child.pid !== undefined) killTree("SIGKILL");
        cleanup();
        handleLine(discussion, turn, cwd, pendingLine);
        turn.text ||= extractAssistantTextFromPiJsonl(stdout) ?? "";
        if (timedOut) return settle(`Pi was idle for more than ${idleTimeoutSec}s`);
        if (code === 0) return settle(turn.modelError);
        const reason = code === null ? `was terminated by ${signal}` : `exited with code ${code}`;
        settle([`Pi ${reason}`, stderr.trim()].filter(Boolean).join(": "));
      });
      resetIdleTimer();
    });
  }

  /** Persists the turn's outcome on top of the latest stored discussion and announces it. */
  function finish(
    started: Discussion,
    turn: ActiveTurn,
    failure: string | undefined,
  ): Discussion | null {
    const { id } = started;
    activeTurns.delete(id);
    // Re-read so that a rename or a spawned run recorded during the turn is kept.
    if (!getDiscussion(dir, id)) return null;
    const error = turn.aborted ? undefined : failure;
    const toolCalls = [...turn.toolCalls.values()].map(
      (tool): DiscussionToolCall =>
        tool.status === "running" ? { ...tool, status: "error" } : tool,
    );
    if (turn.text || toolCalls.length > 0) {
      appendMessage(dir, id, {
        role: "assistant",
        content: turn.text,
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
      });
    }
    const discussion = updateDiscussion(dir, id, {
      status: error ? "error" : "idle",
      lastError: error,
    });

    if (error) emit("discussion.error", discussion, { error });
    else emit("discussion.done", discussion, { aborted: turn.aborted });
    emit("discussion.updated", discussion, { discussion });

    if (onNotify && !turn.aborted) {
      const payload: PushNotificationPayload = {
        title: error ? "Chat failed" : "Chat reply ready",
        body: discussion.title,
        url: `/#/chats/${id}`,
        tag: `pato-discussion-${id}`,
      };
      void Promise.resolve(payload)
        .then(onNotify)
        .catch((err) => console.error(`Discussion notification failed: ${err}`));
    }
    return discussion;
  }

  function loadSettings(repoRoot?: string) {
    const chat = resolveChatConfig(
      loadConfig({
        globalConfigPath: options.globalConfigPath,
        repoRoot: repoRoot ?? null,
        warn: () => {},
      }),
    );
    return {
      model: options.model ?? chat.model,
      thinking: options.thinking ?? chat.thinking,
      idleTimeoutSec: options.idleTimeoutSec ?? chat.idleTimeoutSec,
    };
  }

  async function runTurn(
    discussion: Discussion,
    turn: ActiveTurn,
    prompt: string,
    settings: ReturnType<typeof loadSettings>,
  ): Promise<Discussion | null> {
    let error: string | undefined;
    try {
      const { cwd, systemPrompt } = await buildDiscussionContext(discussion, { runsRoot });
      const systemPromptPath = join(dir, `${discussion.id}.system.md`);
      writeFileSync(systemPromptPath, systemPrompt, "utf-8");
      repointSessionCwd(discussion.piSessionPath, cwd);
      const args = buildDiscussionPiArgs({
        ...settings,
        piSessionPath: discussion.piSessionPath,
        systemPromptPath,
        tools: discussion.repoPath ? READ_ONLY_DISCUSSION_TOOLS : [],
      });
      // An abort while the context was being built means Pi is never started.
      if (!turn.aborted) {
        error = await runPi(discussion, turn, cwd, args, prompt, settings.idleTimeoutSec);
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    return finish(discussion, turn, error);
  }

  /** Appends the user message and starts Pi in the background. */
  function startTurn(id: string, content: string): StartedDiscussionTurn {
    const current = getDiscussion(dir, id);
    if (!current) throw new UiApiError(404, "NOT_FOUND", `Discussion not found: ${id}`);
    if (activeTurns.has(id) || current.status === "running") {
      throw new UiApiError(409, "CONFLICT", "A turn is already running for this discussion");
    }
    const settings = loadSettings(current.repoPath);
    appendMessage(dir, id, { role: "user", content });
    const discussion = updateDiscussion(dir, id, { status: "running", lastError: undefined });

    const turn: ActiveTurn = {
      aborted: false,
      done: Promise.resolve(null),
      text: "",
      newMessage: false,
      toolCalls: new Map(),
    };
    activeTurns.set(id, turn);
    turn.done = runTurn(discussion, turn, content, settings);
    // A caller need not await `done`, so a failure to persist must not go unhandled.
    turn.done.catch((err) => console.error(`Discussion ${id} turn failed: ${err}`));
    emit("discussion.updated", discussion, { discussion });
    return { discussion, message: discussion.messages.at(-1)!, done: turn.done };
  }

  /** Stops the running turn, keeping its partial reply; returns `false` if none is running. */
  async function abortTurn(id: string): Promise<boolean> {
    const turn = activeTurns.get(id);
    if (!turn) return false;
    turn.aborted = true;
    turn.terminate?.();
    await turn.done;
    return true;
  }

  return {
    startTurn,
    abortTurn,
    /** For server shutdown. */
    async abortAll(): Promise<void> {
      await Promise.all([...activeTurns.keys()].map(abortTurn));
    },
  };
}
