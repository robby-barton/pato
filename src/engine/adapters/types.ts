import { jsonrepair } from "jsonrepair";
import type { z } from "zod";
import type { ThinkingLevel } from "../../schemas.ts";

export interface AgentRunOptions {
  cwd: string;
  model: string;
  tools: string[];
  mcpTools?: string[];
  systemPrompt: string;
  /** Optional appended system prompt text(s), passed to `pi` via `--append-system-prompt <file>`. */
  appendSystemPrompt?: string | string[];
  prompt: string;
  maxTurns: number;
  idleTimeoutSec: number;
  logPath: string;
  /** Optional Pi thinking level; when undefined, `--thinking` is omitted. */
  thinking?: ThinkingLevel;
  /** Optional cancellation signal used to terminate the adapter process group. */
  signal?: AbortSignal;
  /** Optional listener for each JSON object event the agent writes to stdout, in order. */
  onEvent?: (event: Record<string, unknown>) => void;
}

export interface AgentRunResult {
  rawOutput: string;
  exitCode: number;
  timedOut: boolean;
}

export interface AgentAdapter {
  name: string;
  run(opts: AgentRunOptions): Promise<AgentRunResult>;
}

export class StructuredOutputError extends Error {
  readonly rawOutput: string;

  constructor(message: string, rawOutput: string) {
    super(message);
    this.name = "StructuredOutputError";
    this.rawOutput = rawOutput;
  }
}

/**
 * Extracts balanced top-level `{...}` or `[...]` JSON substrings from text,
 * respecting JSON string escaping. Returned in reverse order (last block first).
 */
function extractBalancedJsonSnippets(text: string): string[] {
  const snippets: string[] = [];
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch !== "{" && ch !== "[") {
      i++;
      continue;
    }

    const stack: string[] = [ch === "{" ? "}" : "]"];
    let inString = false;
    let escaped = false;
    let j = i + 1;

    while (j < text.length && stack.length > 0) {
      const c = text[j]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (c === "\\") {
          escaped = true;
        } else if (c === '"') {
          inString = false;
        }
      } else {
        if (c === '"') {
          inString = true;
        } else if (c === "{") {
          stack.push("}");
        } else if (c === "[") {
          stack.push("]");
        } else if (c === "}" || c === "]") {
          if (stack[stack.length - 1] === c) {
            stack.pop();
          } else {
            break;
          }
        }
      }
      j++;
    }

    if (stack.length === 0) {
      snippets.push(text.slice(i, j));
      i = j;
    } else {
      i++;
    }
  }

  return snippets.reverse();
}

/**
 * Collects candidate JSON strings from raw agent output:
 * 1. Direct JSON if the whole output is JSON
 * 2. Fenced ```json ... ``` or ``` ... ``` blocks (last block first)
 * 3. Balanced `{...}` / `[...]` substrings embedded in prose (last first)
 */
export function extractJsonCandidates(rawOutput: string): string[] {
  const trimmed = rawOutput.trim();
  if (trimmed.length === 0) {
    return [];
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string) => {
    const normalized = candidate.trim();
    if (normalized.length > 0 && !seen.has(normalized)) {
      seen.add(normalized);
      candidates.push(normalized);
    }
  };

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    add(trimmed);
  }

  // Prefer ```json fenced blocks (last-to-first), then generic ``` blocks (last-to-first)
  const jsonFenceRegex = /```json\s*\r?\n([\s\S]*?)```/gi;
  const jsonBlocks: string[] = [];
  for (const match of trimmed.matchAll(jsonFenceRegex)) {
    if (match[1]) {
      jsonBlocks.push(match[1]);
    }
  }
  for (let idx = jsonBlocks.length - 1; idx >= 0; idx--) {
    add(jsonBlocks[idx]!);
  }

  const genericFenceRegex = /```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)```/g;
  const genericBlocks: string[] = [];
  for (const match of trimmed.matchAll(genericFenceRegex)) {
    if (match[1]) {
      genericBlocks.push(match[1]);
    }
  }
  for (let idx = genericBlocks.length - 1; idx >= 0; idx--) {
    add(genericBlocks[idx]!);
  }

  for (const snippet of extractBalancedJsonSnippets(trimmed)) {
    add(snippet);
  }

  return candidates;
}

/** Strips the backslash from unrecognized escapes inside JSON strings. */
function repairUnrecognizedEscapes(candidate: string): string {
  const validEscapes = '"\\/bfnrtu';
  let repaired = "";
  let inString = false;

  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i]!;
    if (inString && ch === "\\" && i + 1 < candidate.length) {
      // Consume both characters so escaped quotes and backslashes aren't rescanned.
      const next = candidate[++i]!;
      if (next === "u" && !/^[0-9a-f]{4}$/i.test(candidate.slice(i + 1, i + 5))) {
        // Don't accidentally repair a malformed Unicode escape by removing a later backslash.
        return candidate;
      }
      repaired += validEscapes.includes(next) ? ch + next : next;
    } else {
      if (ch === '"') inString = !inString;
      repaired += ch;
    }
  }

  return repaired;
}

/**
 * Re-escapes unescaped double quotes inside JSON string values. A double quote
 * inside a string is treated as an inner (content) quote when it is not
 * followed by a structural delimiter (`,` `}` `]` `:`, or end of input); such
 * quotes are escaped as `\"`. This targets the common LLM failure mode of
 * emitting Markdown shell snippets such as
 * `` `git rev-parse --short "$GITHUB_SHA"` `` inside JSON string values.
 */
function repairUnescapedQuotes(candidate: string): string {
  let repaired = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < candidate.length; i++) {
    const ch = candidate[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        let j = i + 1;
        while (j < candidate.length && /\s/.test(candidate[j]!)) j++;
        const next = candidate[j];
        if (next === undefined || next === "," || next === "}" || next === "]" || next === ":") {
          inString = false;
        } else {
          repaired += '\\"';
          continue;
        }
      }
    } else if (ch === '"') {
      inString = true;
    }
    repaired += ch;
  }

  return repaired;
}

/**
 * Parse strategies applied to each extracted JSON candidate, from least to
 * most invasive:
 * 1. `JSON.parse` (fast path)
 * 2. strip unrecognized escapes (e.g. `\.` inside strings)
 * 3. re-escape unescaped inner double quotes (e.g. `"$GITHUB_SHA"` in shell snippets)
 * 4. both of the above combined
 * 5. `jsonrepair` (handles missing commas, truncation, single quotes, etc.)
 */
const parseStrategies: Array<(candidate: string) => unknown> = [
  (candidate) => JSON.parse(candidate),
  (candidate) => JSON.parse(repairUnrecognizedEscapes(candidate)),
  (candidate) => JSON.parse(repairUnescapedQuotes(candidate)),
  (candidate) => JSON.parse(repairUnescapedQuotes(repairUnrecognizedEscapes(candidate))),
  (candidate) => JSON.parse(jsonrepair(candidate)),
];

/**
 * Extracts JSON from `rawOutput` (supporting plain JSON, fenced ```json blocks,
 * and JSON embedded in prose), applies escalating JSON repair strategies when
 * plain parsing fails, and validates the result against the provided Zod schema.
 */
export function parseStructuredOutput<T>(rawOutput: string, schema: z.ZodType<T>): T {
  const candidates = extractJsonCandidates(rawOutput);
  if (candidates.length === 0) {
    throw new StructuredOutputError("No JSON content found in agent output", rawOutput);
  }

  let lastValidationError: string | null = null;
  let parsedAnyJson = false;
  let firstParseError: string | null = null;

  for (const candidate of candidates) {
    for (const [strategyIndex, parseStrategy] of parseStrategies.entries()) {
      let parsed: unknown;
      try {
        parsed = parseStrategy(candidate);
      } catch (err) {
        if (strategyIndex === 0 && firstParseError === null) {
          firstParseError = err instanceof Error ? err.message : String(err);
        }
        continue;
      }
      parsedAnyJson = true;

      const result = schema.safeParse(parsed);
      if (result.success) {
        return result.data;
      }

      // A strategy may recover parseable-but-wrong JSON; keep trying the more
      // invasive strategies before giving up on this candidate.
      lastValidationError = result.error.issues
        .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
        .join("; ");
    }
  }

  if (!parsedAnyJson) {
    throw new StructuredOutputError(
      firstParseError !== null
        ? `Failed to parse valid JSON from agent output: ${firstParseError}`
        : "Failed to parse valid JSON from agent output",
      rawOutput,
    );
  }

  throw new StructuredOutputError(
    `Agent JSON output failed schema validation: ${lastValidationError ?? "unknown error"}`,
    rawOutput,
  );
}

/**
 * Builds the prompt for a one-shot structured output repair turn. Includes the
 * exact parse error and the previous raw output so the model can fix the JSON
 * without re-running any tools.
 */
export function buildStructuredOutputRepairPrompt(parseError: string, rawOutput: string): string {
  return [
    "Your previous response could not be parsed as valid JSON.",
    "",
    `Parse error: ${parseError}`,
    "",
    "Your previous response was:",
    "```",
    rawOutput,
    "```",
    "",
    "Return ONLY a single valid JSON value that conforms to the expected schema.",
    'Escape every double quote and backslash inside a string value as \\" and \\\\.',
    "Do not include any prose, explanations, or surrounding text.",
  ].join("\n");
}

export interface StructuredOutputRepairOptions {
  /** Adapter used for the single no-tool repair turn. */
  adapter: AgentAdapter;
  cwd: string;
  model: string;
  idleTimeoutSec: number;
  thinking?: ThinkingLevel;
  /** System prompt for the repair turn (typically the same role's system prompt). */
  systemPrompt: string;
  /**
   * Log path for the repair turn. Must be distinct from the primary adapter
   * log so the original JSONL log is not overwritten.
   */
  repairLogPath: string;
  /** Optional cancellation signal propagated to the repair adapter. */
  signal?: AbortSignal;
}

/**
 * Parses `rawOutput` against `schema`; on `StructuredOutputError` runs a single
 * 1-turn, no-tool repair turn and parses the repaired output instead. When the
 * repair turn itself fails (throws, times out, or exits non-zero) the error is
 * surfaced with the original parse error preserved as its prefix so the root
 * cause is never hidden.
 */
export async function parseOrRepairStructuredOutput<T>(
  rawOutput: string,
  schema: z.ZodType<T>,
  options: StructuredOutputRepairOptions,
): Promise<T> {
  let originalError: StructuredOutputError;
  try {
    return parseStructuredOutput(rawOutput, schema);
  } catch (err) {
    if (!(err instanceof StructuredOutputError)) {
      throw err;
    }
    originalError = err;
  }

  let repairResult: AgentRunResult;
  try {
    repairResult = await options.adapter.run({
      cwd: options.cwd,
      model: options.model,
      tools: [],
      mcpTools: [],
      systemPrompt: options.systemPrompt,
      prompt: buildStructuredOutputRepairPrompt(originalError.message, rawOutput),
      maxTurns: 1,
      idleTimeoutSec: options.idleTimeoutSec,
      thinking: options.thinking,
      logPath: options.repairLogPath,
      signal: options.signal,
    });
  } catch (runErr) {
    // Propagate cancellation so aborts are never swallowed by the repair path.
    if (options.signal?.aborted || (runErr instanceof Error && runErr.name === "AbortError")) {
      throw runErr;
    }
    const runMessage = runErr instanceof Error ? runErr.message : String(runErr);
    throw new StructuredOutputError(
      `${originalError.message}. Structured output repair turn failed: ${runMessage}`,
      rawOutput,
    );
  }

  if (repairResult.timedOut || repairResult.exitCode !== 0) {
    const reason = repairResult.timedOut
      ? `repair turn timed out after ${options.idleTimeoutSec}s`
      : `repair turn exited with code ${repairResult.exitCode}`;
    throw new StructuredOutputError(`${originalError.message}. ${reason}`, rawOutput);
  }

  try {
    return parseStructuredOutput(repairResult.rawOutput, schema);
  } catch (repairErr) {
    const repairMessage = repairErr instanceof Error ? repairErr.message : String(repairErr);
    throw new StructuredOutputError(
      `${originalError.message}. Repair turn output also failed to parse: ${repairMessage}`,
      rawOutput,
    );
  }
}
