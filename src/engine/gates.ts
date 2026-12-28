import { spawn } from "node:child_process";
import picomatch from "picomatch";

export interface MatchedGateGroup {
  pattern: string;
  matchedFiles: string[];
  commands: string[];
}

export interface MatchGatesResult {
  matchedGroups: MatchedGateGroup[];
  /** Deduplicated commands in first-seen order across all matched patterns. */
  commands: string[];
}

export interface GateCommandResult {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  passed: boolean;
  durationMs: number;
  timedOut: boolean;
}

export interface GateRunResult {
  passed: boolean;
  matchedGroups: MatchedGateGroup[];
  results: GateCommandResult[];
}

export interface RunCommandsOptions {
  cwd: string;
  /** Stop executing remaining commands after the first failure (default: false). */
  failFast?: boolean;
  /** Optional per-command timeout in milliseconds. */
  timeoutMs?: number;
  /** Optional environment variable overrides. */
  env?: Record<string, string | undefined>;
}

export interface RunGatesOptions extends RunCommandsOptions {
  changedFiles: string[];
  gates: Record<string, string[]>;
}

function normalizePath(filePath: string): string {
  return filePath
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .trim();
}

/**
 * Matches normalized changed file paths against path-scoped glob patterns from `.pato/gates.yaml`.
 * Returns the matched groups and a deduplicated ordered list of commands to execute.
 */
export function matchGates(
  changedFiles: string[],
  gates: Record<string, string[]>,
): MatchGatesResult {
  const normalizedFiles = [
    ...new Set(changedFiles.map(normalizePath).filter((p) => p.length > 0)),
  ];

  const matchedGroups: MatchedGateGroup[] = [];
  const commands: string[] = [];
  const seenCommands = new Set<string>();

  if (normalizedFiles.length === 0) {
    return { matchedGroups, commands };
  }

  for (const [pattern, patternCommands] of Object.entries(gates)) {
    const isMatch = picomatch(pattern, { dot: true });
    const matchedFiles = normalizedFiles.filter((file) => isMatch(file));
    if (matchedFiles.length === 0) {
      continue;
    }

    matchedGroups.push({
      pattern,
      matchedFiles,
      commands: [...patternCommands],
    });

    for (const cmd of patternCommands) {
      if (!seenCommands.has(cmd)) {
        seenCommands.add(cmd);
        commands.push(cmd);
      }
    }
  }

  return { matchedGroups, commands };
}

/**
 * Runs a single shell gate command inside `options.cwd`, capturing stdout, stderr, exit code,
 * duration, and optional timeout enforcement (terminating the entire process group on timeout).
 */
export async function runGateCommand(
  command: string,
  options: RunCommandsOptions,
): Promise<GateCommandResult> {
  const start = Date.now();
  const useProcessGroup = process.platform !== "win32";

  return new Promise<GateCommandResult>((resolve, reject) => {
    const child = spawn("sh", ["-c", command], {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      detached: useProcessGroup,
      env: options.env ? { ...process.env, ...options.env } : process.env,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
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

    const cleanupTimers = () => {
      if (killTimer) {
        clearTimeout(killTimer);
      }
      if (hardKillTimer) {
        clearTimeout(hardKillTimer);
      }
    };

    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      killTimer = setTimeout(() => {
        timedOut = true;
        killTree("SIGTERM");
        hardKillTimer = setTimeout(() => {
          killTree("SIGKILL");
        }, 5_000);
      }, options.timeoutMs);
    }

    child.on("error", (err) => {
      cleanupTimers();
      reject(err);
    });

    child.on("close", (code) => {
      cleanupTimers();
      const exitCode = code ?? 1;
      resolve({
        command,
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        passed: !timedOut && exitCode === 0,
        durationMs: Date.now() - start,
        timedOut,
      });
    });
  });
}

/**
 * Executes a list of verification commands sequentially (usable for matched gates or `e2e_gates`).
 */
export async function runCommands(
  commands: string[],
  options: RunCommandsOptions,
): Promise<GateRunResult> {
  const results: GateCommandResult[] = [];
  const failFast = options.failFast ?? false;

  for (const command of commands) {
    const result = await runGateCommand(command, options);
    results.push(result);
    if (failFast && !result.passed) {
      break;
    }
  }

  return {
    passed: results.every((r) => r.passed),
    matchedGroups: [],
    results,
  };
}

/**
 * Matches `changedFiles` against `gates` glob patterns and runs all matching verification commands.
 */
export async function runGates(options: RunGatesOptions): Promise<GateRunResult> {
  const { matchedGroups, commands } = matchGates(options.changedFiles, options.gates);
  if (commands.length === 0) {
    return {
      passed: true,
      matchedGroups,
      results: [],
    };
  }

  const runResult = await runCommands(commands, options);
  return {
    ...runResult,
    matchedGroups,
  };
}

/**
 * Formats failing gate command results into a truncated summary suitable for feeding back
 * to `builder` or `investigator` prompts.
 */
export function formatGateFailures(result: GateRunResult, maxChars = 8_000): string {
  const failed = result.results.filter((r) => !r.passed);
  if (failed.length === 0) {
    return "";
  }

  const sections = failed.map((item) => {
    const lines = [
      `Command: ${item.command}`,
      `Exit Code: ${item.exitCode}${item.timedOut ? " (timed out)" : ""}`,
    ];
    if (item.stdout.trim().length > 0) {
      lines.push(`STDOUT:\n${item.stdout.trimEnd()}`);
    }
    if (item.stderr.trim().length > 0) {
      lines.push(`STDERR:\n${item.stderr.trimEnd()}`);
    }
    return lines.join("\n");
  });

  const combined = sections.join("\n\n---\n\n");
  if (combined.length <= maxChars) {
    return combined;
  }

  const suffix = "\n...[truncated]";
  const budget = Math.max(0, maxChars - suffix.length);
  return `${combined.slice(0, budget)}${suffix}`;
}
