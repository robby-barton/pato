import { createHash } from "node:crypto";
import { formatLocalTimestamp } from "./time.ts";

/** Default (and minimum displayed) length of a Git-style short run hash. */
export const MIN_SHORT_ID_LENGTH = 7;

/** Shortest hex prefix accepted when resolving a run ID by prefix. */
export const MIN_PREFIX_LENGTH = 4;

const FULL_HASH_LENGTH = 64;
const HEX_PATTERN = /^[0-9a-f]+$/i;

export type RunIdErrorCode = "NOT_FOUND" | "AMBIGUOUS" | "PREFIX_TOO_SHORT";

export class RunIdError extends Error {
  readonly code: RunIdErrorCode;
  readonly matches?: string[];

  constructor(code: RunIdErrorCode, message: string, matches?: string[]) {
    super(message);
    this.name = "RunIdError";
    this.code = code;
    if (matches !== undefined) {
      this.matches = matches;
    }
  }
}

/** Returns the full 64-char lowercase hex SHA-256 digest of a canonical run ID. */
export function computeRunHash(runId: string): string {
  return createHash("sha256").update(runId).digest("hex");
}

/**
 * Hash source used for deterministic collision testing. A map is consulted first
 * (falling back to `computeRunHash` for missing keys); a function is called directly.
 */
export type RunHashLookup = ReadonlyMap<string, string> | ((runId: string) => string);

function resolveHash(runId: string, hashLookup?: RunHashLookup): string {
  let hash: string | undefined;
  if (hashLookup === undefined) {
    hash = computeRunHash(runId);
  } else if (typeof hashLookup === "function") {
    hash = hashLookup(runId);
  } else {
    hash = hashLookup.get(runId) ?? computeRunHash(runId);
  }
  return hash.toLowerCase();
}

function uniqueRunIds(runIds: string[]): string[] {
  return [...new Set(runIds)];
}

/**
 * Computes Git-style unique short IDs for each run.
 *
 * Every run starts at `max(1, minLength)` characters (capped at the hash length). Runs whose
 * prefix collides with another run's prefix are extended one character at a time until unique,
 * so non-colliding runs keep the minimum length while colliding runs grow to 8, 9, ... chars.
 *
 * @returns Map from canonical `run_id` to its unique short hash.
 */
export function formatShortIds(
  runIds: string[],
  minLength = MIN_SHORT_ID_LENGTH,
  hashLookup?: RunHashLookup,
): Map<string, string> {
  const baseLength = Math.max(1, minLength);
  const unique = uniqueRunIds(runIds);
  const hashes = new Map<string, string>();
  for (const runId of unique) {
    hashes.set(runId, resolveHash(runId, hashLookup));
  }

  const result = new Map<string, string>();
  for (const runId of unique) {
    const hash = hashes.get(runId) ?? "";
    const others = unique
      .filter((other) => other !== runId)
      .map((other) => hashes.get(other) ?? "");

    let len = Math.min(baseLength, hash.length);
    while (len < hash.length && others.some((other) => other.startsWith(hash.slice(0, len)))) {
      len++;
    }
    result.set(runId, hash.slice(0, len));
  }
  return result;
}

export interface RunIdCandidateInfo {
  run_id: string;
  status?: string;
  started_at?: string;
}

export interface ResolveRunIdOptions {
  /** Extra per-run info (derived status, start time) used to render ambiguity errors. */
  candidates?: ReadonlyMap<string, RunIdCandidateInfo>;
  /** Hash source override, primarily for deterministic collision tests. */
  hashLookup?: RunHashLookup;
  /** Minimum short-ID length used when listing colliding runs. Default: 7. */
  minShortLength?: number;
  /** Minimum hex prefix length accepted for resolution. Default: 4. */
  minPrefixLength?: number;
  /** IANA time zone for rendered timestamps. Default: system local zone. */
  timeZone?: string;
}

function notFound(input: string): RunIdError {
  return new RunIdError("NOT_FOUND", `Run "${input}" not found`);
}

function describeCandidate(
  runId: string,
  shortId: string,
  options: ResolveRunIdOptions | undefined,
): string {
  const info = options?.candidates?.get(runId);
  const status = info?.status ?? "-";
  const started = info?.started_at ? formatLocalTimestamp(info.started_at, options?.timeZone) : "-";
  return `  ${shortId}  ${status}  ${started}  ${runId}`;
}

/**
 * Resolves user input to a canonical `run_id`.
 *
 * Resolution order:
 * 1. Exact full `run_id` match.
 * 2. Case-insensitive hex prefix of `sha256(run_id)` (at least `minPrefixLength` chars).
 *
 * @throws {RunIdError} `PREFIX_TOO_SHORT` for short hex input, `NOT_FOUND` when nothing
 *   matches (or input is not hex), `AMBIGUOUS` when 2+ runs match (message lists each run).
 */
export function resolveRunId(
  input: string,
  runIds: string[],
  options?: ResolveRunIdOptions,
): string {
  const unique = uniqueRunIds(runIds);
  if (unique.includes(input)) {
    return input;
  }

  const minPrefixLength = options?.minPrefixLength ?? MIN_PREFIX_LENGTH;
  if (HEX_PATTERN.test(input)) {
    if (input.length < minPrefixLength) {
      throw new RunIdError(
        "PREFIX_TOO_SHORT",
        `Short hash prefix "${input}" is too short: short hash prefixes must be at least ${minPrefixLength} hex characters`,
      );
    }
  }
  if (!HEX_PATTERN.test(input) || input.length > FULL_HASH_LENGTH) {
    throw notFound(input);
  }

  const prefix = input.toLowerCase();
  const matches = unique.filter((runId) =>
    resolveHash(runId, options?.hashLookup).startsWith(prefix),
  );

  if (matches.length === 0) {
    throw notFound(input);
  }
  const [only] = matches;
  if (matches.length === 1 && only !== undefined) {
    return only;
  }

  const shortIds = formatShortIds(
    unique,
    options?.minShortLength ?? MIN_SHORT_ID_LENGTH,
    options?.hashLookup,
  );
  const lines = matches.map((runId) =>
    describeCandidate(runId, shortIds.get(runId) ?? runId, options),
  );
  const message = [
    `Run ID prefix "${input}" is ambiguous; it matches ${matches.length} runs:`,
    ...lines,
    "Use a longer short hash or the full run ID.",
  ].join("\n");
  throw new RunIdError("AMBIGUOUS", message, matches);
}
