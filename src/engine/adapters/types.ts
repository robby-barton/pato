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
  let match: RegExpExecArray | null;
  while ((match = jsonFenceRegex.exec(trimmed)) !== null) {
    if (match[1]) {
      jsonBlocks.push(match[1]);
    }
  }
  for (let idx = jsonBlocks.length - 1; idx >= 0; idx--) {
    add(jsonBlocks[idx]!);
  }

  const genericFenceRegex = /```[a-zA-Z0-9_-]*\s*\r?\n([\s\S]*?)```/g;
  const genericBlocks: string[] = [];
  while ((match = genericFenceRegex.exec(trimmed)) !== null) {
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
 * Extracts JSON from `rawOutput` (supporting plain JSON, fenced ```json blocks,
 * and JSON embedded in prose) and validates it against the provided Zod schema.
 */
export function parseStructuredOutput<T>(rawOutput: string, schema: z.ZodType<T>): T {
  const candidates = extractJsonCandidates(rawOutput);
  if (candidates.length === 0) {
    throw new StructuredOutputError(
      "No JSON content found in agent output",
      rawOutput,
    );
  }

  let lastValidationError: string | null = null;
  let parsedAnyJson = false;

  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      try {
        parsed = JSON.parse(repairUnrecognizedEscapes(candidate));
      } catch {
        continue;
      }
    }
    parsedAnyJson = true;

    const result = schema.safeParse(parsed);
    if (result.success) {
      return result.data;
    }

    lastValidationError = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
  }

  if (!parsedAnyJson) {
    throw new StructuredOutputError(
      "Failed to parse valid JSON from agent output",
      rawOutput,
    );
  }

  throw new StructuredOutputError(
    `Agent JSON output failed schema validation: ${lastValidationError ?? "unknown error"}`,
    rawOutput,
  );
}
