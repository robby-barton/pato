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
    "--model",
    opts.model,
  ];

  if (opts.tools.length > 0) {
    args.push("--tools", opts.tools.join(","));
  } else {
    args.push("--no-tools");
  }

  if (opts.systemPrompt.trim().length > 0) {
    args.push("--system-prompt", opts.systemPrompt);
  }

  args.push("--", opts.prompt);
  return args;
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

      const resetIdleTimer = () => {
        if (idleTimeoutMs <= 0 || timedOut) {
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
          killTree("SIGTERM");
          hardKillTimer = setTimeout(() => {
            killTree("SIGKILL");
          }, this.hardKillGraceMs);
        }, idleTimeoutMs);
      };

      resetIdleTimer();

      child.stdout?.on("data", (chunk: Buffer) => {
        resetIdleTimer();
        stdoutChunks.push(chunk);
        logStream.write(chunk);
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

      child.on("error", (err) => {
        clearTimers();
        closeLogAnd(() => reject(err));
      });

      child.on("close", (code) => {
        clearTimers();
        const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
        const stderr = Buffer.concat(stderrChunks).toString("utf-8");
        const extracted = extractAssistantTextFromPiJsonl(stdout);
        const rawOutput = extracted ?? (stdout.length > 0 ? stdout : stderr);
        const exitCode = timedOut ? (code ?? 124) : (code ?? 1);

        closeLogAnd(() => {
          resolve({
            rawOutput,
            exitCode,
            timedOut,
          });
        });
      });
    });
  }
}
