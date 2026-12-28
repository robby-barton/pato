import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentAdapter, AgentRunOptions, AgentRunResult } from "./types.ts";

export interface PiAdapterOptions {
  /** Executable to spawn (default: "pi"). */
  executable?: string;
  /** Grace period in ms between SIGTERM and SIGKILL on idle timeout (default: 5000). */
  hardKillGraceMs?: number;
  /** Optional custom argument builder (useful for testing). */
  buildArgs?: (opts: AgentRunOptions) => string[];
  /** Optional extra environment variables merged with `process.env`. */
  env?: Record<string, string | undefined>;
}

/**
 * Builds the default CLI arguments for headless `pi -p --mode json`.
 */
export function buildPiArgs(opts: AgentRunOptions): string[] {
  const args: string[] = [
    "-p",
    "--mode",
    "json",
    "--no-session",
    "--no-extensions",
    "--no-skills",
    "--no-context-files",
    "--model",
    opts.model,
  ];

  if (opts.thinking !== undefined) {
    args.push("--thinking", opts.thinking);
  }

  const mcpTools = opts.mcpTools ?? [];
  if (mcpTools.length === 0) {
    args.push("--no-mcp");
  }

  const allTools = [...opts.tools, ...mcpTools];
  if (allTools.length > 0) {
    args.push("--tools", allTools.join(","));
  } else {
    args.push("--no-tools");
  }

  if (opts.systemPrompt.trim().length > 0) {
    args.push("--system-prompt", opts.systemPrompt);
  }

  args.push("--", opts.prompt);
  return args;
}

/**
 * Returns true if a parsed Pi `--mode json` JSONL event represents a completed assistant turn.
 */
export function isAssistantTurnEvent(event: Record<string, unknown>): boolean {
  return event.type === "turn_end";
}

function extractTextFromMessageContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      "type" in block &&
      (block as { type?: unknown }).type === "text" &&
      "text" in block &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join("");
}

/**
 * Extracts the final assistant text message from a `pi --mode json` JSONL event stream.
 * Returns `null` if stdout does not contain recognizable Pi JSONL assistant events.
 */
export function extractAssistantTextFromPiJsonl(stdout: string): string | null {
  const lines = stdout.split(/\r?\n/);
  let lastAssistantText: string | null = null;
  const textDeltas: string[] = [];
  let sawPiEvent = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) {
      continue;
    }

    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        continue;
      }
      event = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = event.type;
    if (typeof type !== "string") {
      continue;
    }

    if (type === "message_end") {
      sawPiEvent = true;
      const msg = event.message as { role?: unknown; content?: unknown } | undefined;
      if (msg && msg.role === "assistant") {
        const text = extractTextFromMessageContent(msg.content);
        if (text.length > 0) {
          lastAssistantText = text;
        }
      }
    } else if (type === "agent_end" && Array.isArray(event.messages)) {
      sawPiEvent = true;
      for (let i = event.messages.length - 1; i >= 0; i--) {
        const msg = event.messages[i] as { role?: unknown; content?: unknown } | undefined;
        if (msg && msg.role === "assistant") {
          const text = extractTextFromMessageContent(msg.content);
          if (text.length > 0) {
            lastAssistantText = text;
            break;
          }
        }
      }
    } else if (type === "message_update") {
      sawPiEvent = true;
      const sub = event.assistantMessageEvent as
        | { type?: unknown; delta?: unknown }
        | undefined;
      if (sub && sub.type === "text_delta" && typeof sub.delta === "string") {
        textDeltas.push(sub.delta);
      }
    }
  }

  if (lastAssistantText !== null) {
    return lastAssistantText;
  }
  if (sawPiEvent && textDeltas.length > 0) {
    return textDeltas.join("");
  }
  return null;
}

export class PiAdapter implements AgentAdapter {
  readonly name = "pi";
  private readonly executable: string;
  private readonly hardKillGraceMs: number;
  private readonly buildArgsFn: (opts: AgentRunOptions) => string[];
  private readonly env?: Record<string, string | undefined>;

  constructor(options: PiAdapterOptions = {}) {
    this.executable = options.executable ?? "pi";
    this.hardKillGraceMs = options.hardKillGraceMs ?? 5_000;
    this.buildArgsFn = options.buildArgs ?? buildPiArgs;
    this.env = options.env;
  }

  async run(opts: AgentRunOptions): Promise<AgentRunResult> {
    mkdirSync(dirname(opts.logPath), { recursive: true });
    const logStream = createWriteStream(opts.logPath, { flags: "w" });
    if (opts.signal?.aborted) {
      await new Promise<void>((resolve) => logStream.end(() => resolve()));
      return { rawOutput: "", exitCode: 143, timedOut: false };
    }
    const useProcessGroup = process.platform !== "win32";
    const args = this.buildArgsFn(opts);
    const idleTimeoutMs = opts.idleTimeoutSec > 0 ? opts.idleTimeoutSec * 1_000 : 0;

    return new Promise<AgentRunResult>((resolve, reject) => {
      const child = spawn(this.executable, args, {
        cwd: opts.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: useProcessGroup,
        env: this.env ? { ...process.env, ...this.env } : process.env,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let timedOut = false;
      let maxTurnsReached = false;
      let aborted = false;
      let terminating = false;
      let hardKillSent = false;
      let finalized = false;
      let assistantTurns = 0;
      let stdoutLineBuffer = "";
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let hardKillTimer: ReturnType<typeof setTimeout> | undefined;

      const killTree = (signal: NodeJS.Signals) => {
        if (child.pid !== undefined && useProcessGroup) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch {
            // Process group may already be gone; fall through to direct kill
          }
        }
        try {
          child.kill(signal);
        } catch {
          // Process already exited
        }
      };

      const clearTimers = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
        if (hardKillTimer) {
          clearTimeout(hardKillTimer);
          hardKillTimer = undefined;
        }
      };

      const terminateChild = () => {
        if (terminating) {
          return;
        }
        terminating = true;
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
        killTree("SIGTERM");
        hardKillTimer = setTimeout(() => {
          hardKillSent = true;
          hardKillTimer = undefined;
          killTree("SIGKILL");
        }, this.hardKillGraceMs);
      };

      const isProcessGroupAlive = (pgid: number): boolean => {
        try {
          process.kill(-pgid, 0);
          return true;
        } catch (err: unknown) {
          return (err as NodeJS.ErrnoException)?.code === "EPERM";
        }
      };

      const resetIdleTimer = () => {
        if (idleTimeoutMs <= 0 || timedOut || maxTurnsReached || aborted) {
          return;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
        }
        idleTimer = setTimeout(() => {
          timedOut = true;
          logStream.write(
            `${JSON.stringify({
              type: "loom_idle_timeout",
              idleTimeoutSec: opts.idleTimeoutSec,
              timestamp: new Date().toISOString(),
            })}\n`,
          );
          terminateChild();
        }, idleTimeoutMs);
      };

      const processJsonlLine = (line: string) => {
        if (maxTurnsReached || timedOut || aborted || opts.maxTurns <= 0) {
          return;
        }
        if (!line.startsWith("{")) {
          return;
        }
        let event: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(line);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return;
          }
          event = parsed as Record<string, unknown>;
        } catch {
          return;
        }

        if (isAssistantTurnEvent(event)) {
          assistantTurns++;
          if (assistantTurns >= opts.maxTurns) {
            maxTurnsReached = true;
            logStream.write(
              `${JSON.stringify({
                type: "loom_max_turns_exceeded",
                maxTurns: opts.maxTurns,
                turns: assistantTurns,
                timestamp: new Date().toISOString(),
              })}\n`,
            );
            terminateChild();
          }
        }
      };

      const abortHandler = () => {
        if (aborted) {
          return;
        }
        aborted = true;
        logStream.write(
          `${JSON.stringify({
            type: "loom_aborted",
            timestamp: new Date().toISOString(),
          })}\n`,
        );
        terminateChild();
      };
      opts.signal?.addEventListener("abort", abortHandler, { once: true });
      if (opts.signal?.aborted) {
        abortHandler();
      }

      resetIdleTimer();

      child.stdout?.on("data", (chunk: Buffer) => {
        resetIdleTimer();
        stdoutChunks.push(chunk);
        logStream.write(chunk);

        stdoutLineBuffer += chunk.toString("utf-8");
        let newlineIdx: number;
        while ((newlineIdx = stdoutLineBuffer.indexOf("\n")) !== -1) {
          const line = stdoutLineBuffer.slice(0, newlineIdx).trim();
          stdoutLineBuffer = stdoutLineBuffer.slice(newlineIdx + 1);
          if (line.length > 0) {
            processJsonlLine(line);
          }
        }
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        resetIdleTimer();
        stderrChunks.push(chunk);
        const text = chunk.toString("utf-8");
        logStream.write(`${JSON.stringify({ type: "stderr", text })}\n`);
      });

      const closeLogAnd = (cb: () => void) => {
        logStream.end(() => cb());
      };

      const removeAbortListener = () => {
        opts.signal?.removeEventListener("abort", abortHandler);
      };

      const finalize = (code: number | null) => {
        if (finalized) {
          return;
        }
        finalized = true;
        const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
        const stderr = Buffer.concat(stderrChunks).toString("utf-8");
        const extracted = extractAssistantTextFromPiJsonl(stdout);
        const rawOutput = extracted ?? (stdout.length > 0 ? stdout : stderr);
        const exitCode = aborted
          ? (code && code !== 0 ? code : 143)
          : timedOut
            ? (code ?? 124)
            : maxTurnsReached
              ? (code && code !== 0 ? code : 1)
              : (code ?? 1);

        closeLogAnd(() => {
          resolve({
            rawOutput,
            exitCode,
            timedOut,
          });
        });
      };

      child.on("error", (err) => {
        removeAbortListener();
        clearTimers();
        closeLogAnd(() => reject(err));
      });

      child.on("close", (code) => {
        removeAbortListener();
        if (!terminating || !useProcessGroup || child.pid === undefined) {
          clearTimers();
          finalize(code);
          return;
        }
        // The direct child closing does not mean the whole process group is gone:
        // a grandchild that ignores SIGTERM and redirects its output can outlive
        // it. Keep the SIGKILL timer armed and only resolve once the group is gone.
        const pgid = child.pid;
        let hardKillSentAt: number | null = null;
        const waitForGroupExit = () => {
          if (!isProcessGroupAlive(pgid)) {
            clearTimers();
            finalize(code);
            return;
          }
          if (hardKillSent && hardKillSentAt === null) {
            hardKillSentAt = Date.now();
          }
          // SIGKILL was delivered; give reaping a moment, then stop waiting so a
          // zombie that this process cannot reap never hangs the adapter.
          if (hardKillSentAt !== null && Date.now() - hardKillSentAt >= 1_000) {
            clearTimers();
            finalize(code);
            return;
          }
          setTimeout(waitForGroupExit, 10);
        };
        waitForGroupExit();
      });
    });
  }
}
