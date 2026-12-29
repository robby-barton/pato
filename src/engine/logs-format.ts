/**
 * Formatting helpers for `pato logs`.
 *
 * Renders Pi `--mode json` / Pato `PiAdapter` JSONL agent logs as a concise timeline,
 * passes plain-text `.log` files through, and applies `--raw` / `--tail` semantics.
 *
 * Everything here is pure (no I/O) so the CLI can stream it incrementally.
 */

export type LogFormat = "jsonl" | "text";

type JsonObject = Record<string, unknown>;

const TOOL_ARG_MAX = 120;
const ERROR_OUTPUT_MAX = 300;
const USER_PROMPT_MAX = 200;

const ANSI_RESET = "\u001b[0m";
const ANSI = {
  bold: "\u001b[1m",
  dim: "\u001b[2m",
  red: "\u001b[31m",
  yellow: "\u001b[33m",
  cyan: "\u001b[36m",
} as const;

export interface ShouldUseColorOptions {
  /** Whether stdout is a TTY. Falsy disables color. */
  isTTY?: boolean;
  /** Environment to inspect for `NO_COLOR` (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** `--raw` output never carries ANSI styling. */
  raw?: boolean;
}

/**
 * Decides whether ANSI styling should be used. Color is disabled when `raw` is set,
 * when output is not a TTY, or when `NO_COLOR` is set to a non-empty string.
 */
export function shouldUseColor(options: ShouldUseColorOptions = {}): boolean {
  if (options.raw === true) {
    return false;
  }
  if (!options.isTTY) {
    return false;
  }
  const noColor = (options.env ?? process.env).NO_COLOR;
  if (typeof noColor === "string" && noColor.length > 0) {
    return false;
  }
  return true;
}

function paint(text: string, style: string, color: boolean): string {
  if (!color || style === "" || text === "") {
    return text;
  }
  return `${style}${text}${ANSI_RESET}`;
}

/** Applies subtle bold/cyan styling to a section header when `color` is true. */
export function styleLogHeader(header: string, color: boolean): string {
  return paint(header, ANSI.bold + ANSI.cyan, color);
}

export interface JsonlFormatterOptions {
  /** Include tool arguments/outputs, thinking blocks, and metadata. */
  verbose?: boolean;
  /** Emit ANSI styling. */
  color?: boolean;
  /** IANA time zone used for `[HH:MM:SS]` prefixes (defaults to the local zone). */
  timeZone?: string;
}

export interface JsonlFormatter {
  /**
   * Formats one raw JSONL line into zero or more rendered entries. Each entry is one
   * logical item (a message, a tool call with its payload, ...) and may span several
   * lines. Never throws.
   */
  formatLine(rawLine: string): string[];
  /** Emits any buffered output that was not yet rendered (e.g. a stream cut off mid-message). */
  flush(): string[];
}

interface PendingToolCall {
  name: string;
  args: unknown;
  date: Date | null;
}

interface PartialAssistantText {
  date: Date | null;
  parts: string[];
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** C0 and C1 control characters, DEL, and vertical tab / form feed (tab and LF are kept). */
const TERMINAL_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/**
 * Makes decoded log text safe to write to a terminal. CR and CRLF become newlines so they
 * cannot overwrite the current line, and every other control character (ESC, BEL, OSC/CSI
 * introducers, ...) is shown as a visible `\xNN` escape instead of being interpreted.
 */
function sanitizeText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(TERMINAL_CONTROLS, (ch) => `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

/** Malformed or non-event lines are shown as plain text, with terminal controls escaped. */
function plainLine(rawLine: string): string {
  return sanitizeText(rawLine.replace(/\r$/, ""));
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? sanitizeText(value) : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text;
}

function safeJson(value: unknown, indent?: number): string {
  try {
    const json = JSON.stringify(value, null, indent);
    return sanitizeText(typeof json === "string" ? json : String(value));
  } catch {
    return sanitizeText(String(value));
  }
}

/** Returns content blocks; plain string content becomes a single text block. */
function contentBlocks(content: unknown): JsonObject[] {
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  return content.filter(isRecord);
}

/** Concatenates the text of every non-empty text block (joined with newlines). */
function resultText(result: unknown): string {
  if (typeof result === "string") {
    return sanitizeText(result);
  }
  const blocks = isRecord(result)
    ? contentBlocks(result.content)
    : contentBlocks(result);
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => asString(block.text) ?? "")
    .filter((text) => text.trim().length > 0)
    .join("\n");
}

/**
 * Fingerprint of the content a final assistant message shows: its text and its error. Used to
 * recognise the same message repeated by turn_end/agent_end. Error state is part of the key so a
 * distinct error is never hidden just because its text blocks are empty (or identical).
 */
function assistantMessageKey(message: JsonObject): string {
  const texts = contentBlocks(message.content)
    .filter((block) => block.type === "text")
    .map((block) => (asString(block.text) ?? "").trim())
    .filter((text) => text.length > 0);
  const errorMessage = (asString(message.errorMessage) ?? "").trim();
  const failed = message.stopReason === "error" || errorMessage.length > 0;
  return safeJson([texts, failed ? errorMessage : null]);
}

/** Extracts a human-readable message from loosely-typed error payloads. */
function errorText(value: unknown): string {
  if (typeof value === "string") {
    return sanitizeText(value).trim();
  }
  if (value === undefined || value === null) {
    return "";
  }
  if (!isRecord(value)) {
    return sanitizeText(String(value));
  }
  for (const key of ["message", "errorMessage", "error", "text", "reason"]) {
    const found = errorText(value[key]);
    if (found.length > 0) {
      return found;
    }
  }
  return safeJson(value);
}

/** Picks the most relevant argument for a tool call so the summary stays compact. */
function toolKeyArg(name: string, args: unknown): string {
  if (isRecord(args)) {
    switch (name) {
      case "read": {
        const path = asString(args.path);
        if (path !== undefined) {
          const extras: string[] = [];
          const offset = asNumber(args.offset);
          const limit = asNumber(args.limit);
          if (offset !== undefined) extras.push(`offset=${offset}`);
          if (limit !== undefined) extras.push(`limit=${limit}`);
          return [path, ...extras].join(" ");
        }
        break;
      }
      case "write":
      case "edit": {
        const path = asString(args.path);
        if (path !== undefined) return path;
        break;
      }
      case "bash": {
        const command = asString(args.command);
        if (command !== undefined) return command;
        break;
      }
      case "grep": {
        const pattern = asString(args.pattern);
        if (pattern !== undefined) {
          const parts = [JSON.stringify(pattern)];
          const path = asString(args.path);
          const glob = asString(args.glob);
          if (path) parts.push(path);
          if (glob) parts.push(`glob=${glob}`);
          return parts.join(" ");
        }
        break;
      }
      case "find": {
        const pattern = asString(args.pattern);
        if (pattern !== undefined) {
          const parts = [JSON.stringify(pattern)];
          const path = asString(args.path);
          if (path) parts.push(path);
          return parts.join(" ");
        }
        break;
      }
      default:
        break;
    }
  }
  return args === undefined ? "" : safeJson(args);
}

function formatCost(cost: number): string {
  return cost.toFixed(4);
}

/** Compact `model/tokens/cost/duration/stopReason` summary for `--verbose`. */
function metaLine(message: JsonObject, event: JsonObject | undefined): string | undefined {
  const parts: string[] = [];
  const model = asString(message.model);
  if (model) parts.push(`model=${model}`);
  const provider = asString(message.provider);
  if (provider) parts.push(`provider=${provider}`);

  if (isRecord(message.usage)) {
    const usage = message.usage;
    const tokens: string[] = [];
    const input = asNumber(usage.input);
    const output = asNumber(usage.output);
    const total = asNumber(usage.totalTokens);
    if (input !== undefined) tokens.push(`in=${input}`);
    if (output !== undefined) tokens.push(`out=${output}`);
    if (total !== undefined) tokens.push(`total=${total}`);
    if (tokens.length > 0) parts.push(`tokens ${tokens.join(" ")}`);

    const costField = usage.cost;
    const cost = isRecord(costField) ? asNumber(costField.total) : asNumber(costField);
    if (cost !== undefined) parts.push(`cost=$${formatCost(cost)}`);
  }

  const durationMs = asNumber(event?.durationMs) ?? asNumber(message.durationMs);
  if (durationMs !== undefined) parts.push(`durationMs=${durationMs}`);

  const stopReason = asString(message.stopReason);
  if (stopReason) parts.push(`stopReason=${stopReason}`);

  return parts.length > 0 ? parts.join(" ") : undefined;
}

/** Builds a fixed-zone `HH:MM:SS` formatter; invalid time zones fall back to local time. */
function createClock(timeZone: string | undefined): (date: Date) => string {
  const options: Intl.DateTimeFormatOptions = {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  };
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", { ...options, timeZone });
  } catch {
    formatter = new Intl.DateTimeFormat("en-US", options);
  }
  return (date: Date) => {
    const parts: Record<string, string> = {};
    for (const part of formatter.formatToParts(date)) {
      parts[part.type] = part.value;
    }
    const hour = parts.hour === "24" ? "00" : (parts.hour ?? "00");
    return `${hour}:${parts.minute ?? "00"}:${parts.second ?? "00"}`;
  };
}

function toDate(value: unknown): Date | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  return null;
}

/** Event timestamp (`event.timestamp`), falling back to `event.message.timestamp`. */
function eventDate(event: JsonObject): Date | null {
  const direct = toDate(event.timestamp);
  if (direct) return direct;
  if (isRecord(event.message)) {
    return toDate(event.message.timestamp);
  }
  return null;
}

/**
 * Creates a stateful formatter for Pi/Pato JSONL. Feed lines in order with
 * `formatLine`, then call `flush()` once the stream ends.
 */
export function createJsonlFormatter(options: JsonlFormatterOptions = {}): JsonlFormatter {
  const verbose = options.verbose === true;
  const color = options.color === true;
  const clock = createClock(options.timeZone);
  const c = (text: string, style: string): string => paint(text, style, color);

  const stamp = (date: Date | null): string =>
    date ? `${c(`[${clock(date)}]`, ANSI.dim)} ` : "";

  const indentLines = (text: string, style = ""): string[] =>
    text.split("\n").map((line) => `  ${c(line, style)}`);

  /** Renders `label body`, indenting continuation lines of multi-line bodies. */
  const labeled = (
    prefix: string,
    label: string,
    labelStyle: string,
    body: string,
    bodyStyle = "",
  ): string => {
    const lines = body.split("\n");
    const head = `${prefix}${c(label, labelStyle)} ${c(lines[0] ?? "", bodyStyle)}`.trimEnd();
    if (lines.length <= 1) {
      return head;
    }
    return [head, ...lines.slice(1).map((line) => `  ${c(line, bodyStyle)}`)].join("\n");
  };

  // Last timestamp seen; events without their own timestamp (e.g. tool events) borrow it.
  let lastDate: Date | null = null;
  // Whether the current turn already rendered an assistant message_end.
  let turnHasAssistantEnd = false;
  // Content fingerprint of the most recently rendered assistant message (null before the first one).
  let lastRenderedAssistantKey: string | null = null;
  // Streaming text_delta fallback; cleared when a complete assistant message arrives.
  let partial: PartialAssistantText | null = null;
  // Tool calls recorded from assistant message_end, keyed by toolCall.id.
  const pending = new Map<string, PendingToolCall>();

  /** One entry per tool call: the heading and its (verbose) arguments stay together. */
  const renderToolStart = (name: string, args: unknown, date: Date | null): string[] => {
    const prefix = stamp(date);
    const key = normalizeWhitespace(toolKeyArg(name, args));
    if (!verbose) {
      const summary = truncate(key, TOOL_ARG_MAX);
      return [`${prefix}tool ${c(name, ANSI.bold + ANSI.cyan)}${summary ? ` ${summary}` : ""}`];
    }
    const heading = `${prefix}tool ${c(name, ANSI.bold + ANSI.cyan)}${key ? ` ${key}` : ""}`;
    if (args === undefined) {
      return [heading];
    }
    return [[heading, ...indentLines(safeJson(args, 2))].join("\n")];
  };

  const drainPending = (): string[] => {
    const out: string[] = [];
    for (const call of pending.values()) {
      out.push(...renderToolStart(call.name, call.args, call.date));
    }
    pending.clear();
    return out;
  };

  /** One entry per tool result: the heading and its output stay together for `--tail`. */
  const renderToolEnd = (event: JsonObject, date: Date | null): string[] => {
    const prefix = stamp(date);
    const name = asString(event.toolName) ?? "tool";
    const text = resultText(event.result).trimEnd();

    if (event.isError === true) {
      const heading = `${prefix}${c(`error: tool ${name} failed`, ANSI.red + ANSI.bold)}`;
      if (text.trim().length === 0) {
        return [heading];
      }
      const body = indentLines(verbose ? text : truncate(text, ERROR_OUTPUT_MAX), ANSI.red);
      return [[heading, ...body].join("\n")];
    }

    if (!verbose) {
      return [];
    }
    const durationMs = asNumber(event.durationMs);
    const header = `${prefix}tool ${name} done${durationMs !== undefined ? ` in ${durationMs}ms` : ""}`;
    return text.trim().length > 0 ? [[header, ...indentLines(text)].join("\n")] : [header];
  };

  const renderToolUpdate = (event: JsonObject, date: Date | null): string[] => {
    if (!verbose) {
      return [];
    }
    const name = asString(event.toolName) ?? "tool";
    const text = resultText(event.partialResult).trimEnd();
    if (text.trim().length === 0) {
      return [];
    }
    return [[`${stamp(date)}tool ${name} update`, ...indentLines(text)].join("\n")];
  };

  /**
   * Renders a complete assistant message (text, errors, and in verbose mode thinking and
   * metadata). Tool calls are recorded as pending when `recordTools` is true.
   */
  const renderAssistant = (
    message: JsonObject,
    date: Date | null,
    recordTools: boolean,
    event?: JsonObject,
  ): string[] => {
    lastRenderedAssistantKey = assistantMessageKey(message);
    // A complete message supersedes any streamed fallback text.
    partial = null;

    const prefix = stamp(date);
    const out: string[] = [];
    const blocks = contentBlocks(message.content);

    if (verbose) {
      for (const block of blocks) {
        if (block.type !== "thinking") continue;
        const thinking = asString(block.thinking)?.trim();
        if (thinking) {
          out.push(labeled(prefix, "thinking:", ANSI.dim, thinking, ANSI.dim));
        }
      }
    }

    for (const block of blocks) {
      if (block.type !== "text") continue;
      const text = asString(block.text)?.trim();
      if (text) {
        out.push(labeled(prefix, "assistant:", ANSI.bold, text));
      }
    }

    if (recordTools) {
      for (const block of blocks) {
        if (block.type !== "toolCall") continue;
        const name = asString(block.name) ?? "tool";
        const args = block.arguments ?? block.args ?? block.input;
        const id = asString(block.id);
        if (id) {
          pending.set(id, { name, args, date });
        } else {
          out.push(...renderToolStart(name, args, date));
        }
      }
    }

    const errorMessage = asString(message.errorMessage)?.trim();
    if (message.stopReason === "error" || (errorMessage !== undefined && errorMessage.length > 0)) {
      out.push(
        labeled(
          prefix,
          "error:",
          ANSI.red + ANSI.bold,
          errorMessage || "assistant stopped with an error",
          ANSI.red,
        ),
      );
    }

    if (verbose) {
      const meta = metaLine(message, event);
      if (meta) {
        out.push(labeled(prefix, "meta:", ANSI.dim, meta, ANSI.dim));
      }
    }

    return out;
  };

  /**
   * Renders a final assistant message seen only at turn_end/agent_end, unless the same message
   * was already rendered most recently (so `message_end` + `turn_end` + `agent_end` show once).
   */
  const renderFinalAssistant = (message: JsonObject, date: Date | null): string[] => {
    if (assistantMessageKey(message) === lastRenderedAssistantKey) {
      return [];
    }
    return renderAssistant(message, date, false);
  };

  const renderSession = (event: JsonObject, date: Date | null): string[] => {
    const cwd = asString(event.cwd);
    const suffix = verbose && cwd ? ` cwd=${cwd}` : "";
    return [`${stamp(date)}${c("session started", ANSI.bold)}${suffix}`];
  };

  const renderUserPrompt = (message: JsonObject, date: Date | null): string[] => {
    if (!verbose) {
      return [];
    }
    const text = normalizeWhitespace(
      contentBlocks(message.content)
        .filter((block) => block.type === "text")
        .map((block) => asString(block.text) ?? "")
        .join(" "),
    );
    if (text.length === 0) {
      return [];
    }
    return [labeled(stamp(date), "user:", ANSI.bold, truncate(text, USER_PROMPT_MAX))];
  };

  const handleEvent = (event: JsonObject, type: string, date: Date | null): string[] => {
    switch (type) {
      case "session":
        return renderSession(event, date);

      case "agent_start":
      case "message_start":
        return [];

      case "turn_start": {
        const out = drainPending();
        turnHasAssistantEnd = false;
        return out;
      }

      case "message_update": {
        const sub = event.assistantMessageEvent;
        if (isRecord(sub) && sub.type === "text_delta" && typeof sub.delta === "string") {
          if (partial === null) {
            partial = { date, parts: [] };
          }
          // Kept raw; sanitized once the whole fallback text is assembled.
          partial.parts.push(sub.delta);
        }
        // Other streaming deltas (thinking/toolcall/text start/end) are noise.
        return [];
      }

      case "message_end": {
        const message = isRecord(event.message) ? event.message : {};
        const role = asString(message.role);
        if (role === "assistant") {
          turnHasAssistantEnd = true;
          return renderAssistant(message, date, true, event);
        }
        if (role === "user") {
          return renderUserPrompt(message, date);
        }
        return [];
      }

      case "tool_execution_start": {
        const id = asString(event.toolCallId);
        if (id !== undefined) {
          pending.delete(id);
        }
        return renderToolStart(asString(event.toolName) ?? "tool", event.args, date);
      }

      case "tool_execution_update":
        return renderToolUpdate(event, date);

      case "tool_execution_end":
        return renderToolEnd(event, date);

      case "turn_end": {
        const out = drainPending();
        const message = event.message;
        if (!turnHasAssistantEnd && isRecord(message) && message.role === "assistant") {
          out.push(...renderFinalAssistant(message, eventDate(message) ?? date));
        }
        turnHasAssistantEnd = false;
        return out;
      }

      case "agent_end": {
        const out = drainPending();
        const messages: unknown[] = Array.isArray(event.messages) ? event.messages : [];
        for (let i = messages.length - 1; i >= 0; i--) {
          const msg = messages[i];
          if (isRecord(msg) && msg.role === "assistant") {
            out.push(...renderFinalAssistant(msg, eventDate(msg) ?? date));
            break;
          }
        }
        if (event.error !== undefined && event.error !== null) {
          const text = errorText(event.error);
          if (text.length > 0) {
            out.push(labeled(stamp(date), "error:", ANSI.red + ANSI.bold, text, ANSI.red));
          }
        }
        turnHasAssistantEnd = false;
        return out;
      }

      case "stderr": {
        const text = (asString(event.text) ?? "").trimEnd();
        if (text.trim().length === 0) {
          return [];
        }
        return [labeled(stamp(date), "stderr:", ANSI.yellow + ANSI.bold, text, ANSI.yellow)];
      }

      case "pato_idle_timeout": {
        const seconds = asNumber(event.idleTimeoutSec);
        const detail = seconds !== undefined ? ` after ${seconds}s` : "";
        return [
          labeled(
            stamp(date),
            "pato:",
            ANSI.red + ANSI.bold,
            `idle timeout${detail}; agent terminated`,
            ANSI.red,
          ),
        ];
      }

      case "pato_max_turns_exceeded": {
        const turns = asNumber(event.turns);
        const maxTurns = asNumber(event.maxTurns);
        const detail =
          turns !== undefined && maxTurns !== undefined ? ` (${turns}/${maxTurns})` : "";
        return [
          labeled(
            stamp(date),
            "pato:",
            ANSI.yellow + ANSI.bold,
            `max turns reached${detail}; agent terminated`,
            ANSI.yellow,
          ),
        ];
      }

      case "pato_aborted":
        return [
          labeled(
            stamp(date),
            "pato:",
            ANSI.yellow + ANSI.bold,
            "run aborted; agent terminated",
            ANSI.yellow,
          ),
        ];

      case "error":
        return [labeled(stamp(date), "error:", ANSI.red + ANSI.bold, errorText(event), ANSI.red)];

      default:
        return verbose ? [`${stamp(date)}${c(`event ${type}`, ANSI.dim)}`] : [];
    }
  };

  return {
    formatLine(rawLine: string): string[] {
      try {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) {
          return [];
        }
        if (!trimmed.startsWith("{")) {
          return [plainLine(rawLine)];
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          // Malformed or truncated JSON: keep the raw line visible as plain text.
          return [plainLine(rawLine)];
        }
        if (!isRecord(parsed)) {
          return [plainLine(rawLine)];
        }
        const type = asString(parsed.type);
        if (type === undefined) {
          return [plainLine(rawLine)];
        }

        const ownDate = eventDate(parsed);
        if (ownDate) {
          lastDate = ownDate;
        }
        return handleEvent(parsed, type, ownDate ?? lastDate);
      } catch {
        return [plainLine(String(rawLine))];
      }
    },

    flush(): string[] {
      try {
        const out = drainPending();
        if (partial !== null) {
          const text = sanitizeText(partial.parts.join("")).trim();
          if (text.length > 0) {
            out.push(
              labeled(stamp(partial.date), "assistant (partial):", ANSI.yellow + ANSI.bold, text),
            );
          }
        }
        partial = null;
        turnHasAssistantEnd = false;
        return out;
      } catch {
        pending.clear();
        partial = null;
        return [];
      }
    },
  };
}

export interface RenderLogContentOptions {
  format: LogFormat;
  /** Return the content unmodified (no headers, no ANSI, no pretty-printing). */
  raw?: boolean;
  verbose?: boolean;
  color?: boolean;
  /** Keep only the last N entries (JSONL pretty mode) or lines (raw/text modes). */
  tail?: number;
  timeZone?: string;
}

/** Splits content into lines, ignoring the empty string after a trailing newline. */
function splitLines(content: string): string[] {
  if (content.length === 0) {
    return [];
  }
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function normalizeTail(tail: number | undefined): number | undefined {
  if (tail === undefined || Number.isNaN(tail)) {
    return undefined;
  }
  return Math.max(0, Math.floor(tail));
}

/** Keeps the last `tail` raw lines, preserving each line's original content. */
function tailRawLines(content: string, tail: number): string {
  if (tail === 0 || content.length === 0) {
    return "";
  }
  const selected = splitLines(content).slice(-tail);
  if (selected.length === 0) {
    return "";
  }
  return selected.join("\n") + (content.endsWith("\n") ? "\n" : "");
}

/**
 * Renders a whole log file for display.
 *
 * - `raw: true` returns the content unmodified (optionally only the last `tail` lines).
 * - `format: "text"` passes plain-text lines through (optionally only the last `tail` lines).
 * - `format: "jsonl"` pretty-prints every line and applies `tail` to rendered entries.
 */
export function renderLogContent(content: string, options: RenderLogContentOptions): string {
  const tail = normalizeTail(options.tail);

  if (options.raw === true) {
    return tail === undefined ? content : tailRawLines(content, tail);
  }

  if (options.format === "text") {
    return tail === undefined ? content : tailRawLines(content, tail);
  }

  const formatter = createJsonlFormatter({
    verbose: options.verbose,
    color: options.color,
    timeZone: options.timeZone,
  });
  const entries: string[] = [];
  for (const line of splitLines(content)) {
    entries.push(...formatter.formatLine(line));
  }
  entries.push(...formatter.flush());

  const selected =
    tail === undefined ? entries : tail === 0 ? [] : entries.slice(-tail);
  return selected.length > 0 ? `${selected.join("\n")}\n` : "";
}

/** Outcome of looking for the model that actually served an agent session. */
export type ActualModelResult =
  | { status: "detected"; model: string }
  | { status: "no_model_response"; model: null }
  | { status: "not_applicable"; model: null };

interface ModelCandidate {
  model: string;
  provider: string | undefined;
}

function nonBlankString(value: unknown): string | undefined {
  // Collapse whitespace so a sanitized CR/LF cannot split a header line.
  const text = normalizeWhitespace(asString(value) ?? "");
  return text ? text : undefined;
}

/** Reads model/provider from one assistant event; nested `message` fields win over top-level ones. */
function modelCandidate(event: JsonObject): ModelCandidate | undefined {
  const message = isRecord(event.message) ? event.message : {};
  const role = typeof message.role === "string" ? message.role : event.role;
  if (typeof role === "string" && role !== "assistant") {
    return undefined;
  }
  const model = nonBlankString(message.model) ?? nonBlankString(event.model);
  if (model === undefined) {
    return undefined;
  }
  const provider = nonBlankString(message.provider) ?? nonBlankString(event.provider);
  return { model, provider };
}

/**
 * Qualifies `candidate` as `provider/model`, keeping `previous` when the candidate merely repeats
 * its full model identifier without naming the provider.
 */
function mergeModel(previous: ModelCandidate | undefined, candidate: ModelCandidate): ModelCandidate {
  const { model, provider } = candidate;
  if (provider !== undefined) {
    const qualified = model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
    return { model: qualified, provider };
  }
  // Only the known provider prefix may differ: model IDs can contain slashes of their own.
  const repeated =
    previous?.provider !== undefined &&
    (previous.model === model || previous.model === `${previous.provider}/${model}`);
  return repeated ? previous : candidate;
}

/**
 * Finds the model that served an agent session from its JSONL log. The latest `message_end` /
 * `turn_end` model wins; `message_start` is only used when neither carries one (e.g. a session
 * interrupted mid-turn). Unparseable lines are skipped. Never throws.
 */
export function extractActualModel(
  content: string,
  format: LogFormat = "jsonl",
): ActualModelResult {
  if (format !== "jsonl") {
    return { status: "not_applicable", model: null };
  }

  let completed: ModelCandidate | undefined;
  let started: ModelCandidate | undefined;
  for (const line of content.split(/\r?\n/)) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) {
      continue;
    }
    const isStart = event.type === "message_start";
    if (!isStart && event.type !== "message_end" && event.type !== "turn_end") {
      continue;
    }
    const candidate = modelCandidate(event);
    if (candidate === undefined) {
      continue;
    }
    if (isStart) {
      started = mergeModel(started, candidate);
    } else {
      completed = mergeModel(completed, candidate);
    }
  }

  const model = (completed ?? started)?.model;
  return model === undefined
    ? { status: "no_model_response", model: null }
    : { status: "detected", model };
}
