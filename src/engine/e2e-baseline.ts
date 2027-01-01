/**
 * Building blocks for final E2E verification: gate fingerprinting and logging, plan context
 * assembly, detached baseline runs, and stale E2E worktree reclamation.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { E2ePlanContext, E2eRepoDiffContext, LoadedContextFile } from "../prompts.ts";
import type {
  E2eGateResult,
  E2eHealingWorktree,
  ReposMap,
  StateFile,
  TasksFile,
} from "../schemas.ts";
import { formatGateFailures, type GateRunResult, runCommands } from "./gates.ts";
import {
  type CommandResult,
  getWorktreePath,
  isRegisteredLinkedWorktree,
  listGitWorktrees,
  removeWorktree,
  runGit,
  runShellCommand,
} from "./git.ts";
import { allocateE2eLogAttempt, formatE2eLogFilename, getE2eRepoKey } from "./logs-discovery.ts";

const MAX_RECORDED_OUTPUT_CHARS = 4_000;
const TRUNCATED_SUFFIX = "\n...[truncated]";

export type E2eCheckType = "baseline" | "scoped" | "e2e";

export interface E2eInfrastructureError {
  stage: string;
  command?: string;
  message: string;
}

/** Identifies the gate configuration a verification ran with; order-sensitive. */
export function computeE2eGateFingerprint(
  e2eGates: readonly string[],
  worktreeSetup: readonly string[],
): string {
  return createHash("sha256")
    .update(JSON.stringify([e2eGates, worktreeSetup]))
    .digest("hex");
}

/** Converts a gate run into the bounded per-command results persisted in `state.json`. */
export function recordE2eGateResults(result: GateRunResult): E2eGateResult[] {
  return result.results.map((r) => {
    const parts = [r.stdout.trim(), r.stderr.trim(), r.timedOut ? "[timed out]" : ""];
    let output = parts.filter(Boolean).join("\n");
    if (output.length > MAX_RECORDED_OUTPUT_CHARS) {
      output = `${output.slice(0, MAX_RECORDED_OUTPUT_CHARS - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
    }
    return { command: r.command, exit_code: r.exitCode, output };
  });
}

/** Represents a failure to run gates at all as a single failed command result. */
export function createE2eInfrastructureFailure(command: string, error: unknown): GateRunResult {
  const stderr = error instanceof Error ? error.message : String(error);
  return {
    passed: false,
    matchedGroups: [],
    results: [
      { command, exitCode: 1, stdout: "", stderr, passed: false, durationMs: 0, timedOut: false },
    ],
  };
}

/** Writes the next numbered `e2e.<repoKey>.gate.a<N>.log`. `filename` is the basename. */
export function writeE2eGateLog(options: {
  logsDir: string;
  repoKey: string;
  checkType: E2eCheckType;
  result?: GateRunResult;
  infrastructureError?: E2eInfrastructureError;
}): { filename: string; path: string } {
  const { logsDir, repoKey, checkType, result, infrastructureError } = options;
  mkdirSync(logsDir, { recursive: true });
  const attempt = allocateE2eLogAttempt(logsDir, repoKey, "gate");
  const filename = formatE2eLogFilename(repoKey, "gate", attempt);
  const path = resolve(logsDir, filename);

  const sections = [`check_type: ${checkType}\ntimestamp: ${new Date().toISOString()}`];
  for (const r of result?.results ?? []) {
    sections.push(
      `command: ${r.command}\nexit_code: ${r.exitCode}\ntimed_out: ${r.timedOut}\nduration_ms: ${r.durationMs}\n--- stdout ---\n${r.stdout.trimEnd()}\n--- stderr ---\n${r.stderr.trimEnd()}`,
    );
  }
  if (infrastructureError) {
    const { stage, command, message } = infrastructureError;
    sections.push(
      `infrastructure_error\nstage: ${stage}${command ? `\ncommand: ${command}` : ""}\nmessage: ${message}`,
    );
  }
  writeFileSync(path, `${sections.join("\n\n")}\n`, { encoding: "utf-8", flag: "wx" });
  return { filename, path };
}

function realPathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Removes a recorded E2E heal worktree and its branch, but only when both verifiably belong to
 * this run and repo. Returns whether anything was removed.
 */
export async function reclaimStaleE2eWorktree(options: {
  repoRoot: string;
  runId: string;
  repoKey: string;
  worktree?: E2eHealingWorktree;
  log?: (msg: string) => void;
}): Promise<boolean> {
  const { repoRoot, runId, repoKey, worktree, log } = options;
  if (!worktree) {
    return false;
  }
  const worktreePath = resolve(repoRoot, worktree.path);
  const refuse = (reason: string): false => {
    log?.(`[warn] Not removing E2E worktree "${worktreePath}": ${reason}`);
    return false;
  };

  if (!worktree.branch.startsWith(`pato/${runId}/e2e-heal-${repoKey}-`)) {
    return refuse(`branch "${worktree.branch}" is not owned by this run and repo`);
  }
  if (!(await isRegisteredLinkedWorktree(repoRoot, worktreePath))) {
    return refuse("not a registered linked worktree of this repository");
  }
  const target = realPathOrSelf(worktreePath);
  const entry = (await listGitWorktrees(repoRoot)).find(
    (candidate) => realPathOrSelf(candidate.path) === target,
  );
  // A detached HEAD (e.g. an interrupted rebase) is still the recorded worktree.
  if (!entry || (!entry.detached && entry.branch !== `refs/heads/${worktree.branch}`)) {
    return refuse(`it does not have branch "${worktree.branch}" checked out`);
  }

  await removeWorktree({ repoRoot, worktreePath, branch: worktree.branch });
  log?.(`Removed stale E2E worktree "${worktreePath}"`);
  return true;
}

/** The free-form request of legacy `tasks.json` files, which the schema does not retain. */
function readLegacyGoal(tasksPath: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(tasksPath, "utf-8"));
    return [raw?.goal, raw?.prompt].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    );
  } catch {
    return undefined;
  }
}

/** Assembles the full-plan context shared by all E2E healing prompts. */
export async function collectE2ePlanContext(options: {
  runDir: string;
  tasksFile: TasksFile;
  state: StateFile;
  spec: string;
  targetRepoAlias: string;
  repos: ReposMap;
  pinnedTargetSha: string;
  contextFiles?: LoadedContextFile[];
}): Promise<E2ePlanContext> {
  const { runDir, tasksFile, state, spec, targetRepoAlias, repos, pinnedTargetSha } = options;
  const promptsDir = join(runDir, "prompts");

  const collectDiff = async (alias: string): Promise<E2eRepoDiffContext> => {
    try {
      const repo = repos[alias];
      if (!repo) {
        throw new Error(`unknown repo alias "${alias}"`);
      }
      const git = async (...args: string[]) => {
        const res = await runGit(args, repo.path);
        if (res.exitCode !== 0) {
          throw new Error(res.stderr.trim() || `git ${args[0]} failed (exit ${res.exitCode})`);
        }
        return res.stdout;
      };
      const baseRef = (await git("rev-parse", "--verify", `${repo.base_branch}^{commit}`)).trim();
      const head = alias === targetRepoAlias ? pinnedTargetSha : repo.feature_branch;
      const diff = await git("diff", "--no-color", "--no-ext-diff", `${baseRef}..${head}`, "--");
      if (!diff) {
        return { repoAlias: alias, diff, baseRef };
      }
      mkdirSync(promptsDir, { recursive: true });
      const fullDiffPath = resolve(
        promptsDir,
        `e2e.${getE2eRepoKey(targetRepoAlias)}.${getE2eRepoKey(alias)}.feature.diff`,
      );
      writeFileSync(fullDiffPath, diff, "utf-8");
      return { repoAlias: alias, diff, baseRef, fullDiffPath };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { repoAlias: alias, diff: `(diff unavailable: ${message})` };
    }
  };

  const otherAliases = Object.keys(repos).filter((alias) => alias !== targetRepoAlias);
  return {
    spec,
    legacyGoal: readLegacyGoal(join(runDir, "tasks.json")),
    targetRepoAlias,
    repos,
    tasks: tasksFile.tasks.map((task) => ({ task, commitSha: state.tasks[task.id]?.commit_sha })),
    targetRepoDiff: await collectDiff(targetRepoAlias),
    otherRepoDiffs: await Promise.all(otherAliases.map(collectDiff)),
    contextFiles: options.contextFiles,
  };
}

export interface E2eBaselineOutcome {
  /** `null` when the feature branch could not be resolved. */
  pinnedHeadSha: string | null;
  gateFingerprint: string;
  kind: "passed" | "gate_failed" | "infra_failed";
  result: GateRunResult;
  recordedResults: E2eGateResult[];
  logFilename: string;
  logPath: string;
  errorMessage?: string;
}

/**
 * Runs `e2e_gates` against the pinned feature branch tip in a throwaway detached worktree,
 * never in the primary checkout. Failures are returned and logged rather than thrown.
 */
export async function runDetachedE2eBaseline(options: {
  repoRoot: string;
  worktreeRoot: string;
  runId: string;
  repoAlias: string;
  repoKey: string;
  featureBranch: string;
  worktreeSetup: string[];
  e2eGates: string[];
  logsDir: string;
  runWithGatePermit: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<E2eBaselineOutcome> {
  const { repoRoot, runId, repoKey, featureBranch, worktreeSetup, e2eGates } = options;
  const worktreePath = getWorktreePath(
    resolve(repoRoot, options.worktreeRoot),
    runId,
    `e2e-${repoKey}`,
  );
  let pinnedHeadSha: string | null = null;
  let result: GateRunResult;
  let infrastructureError: E2eInfrastructureError | undefined;

  // The step in progress and its failed command output, reported if it throws.
  let step = { stage: "git", command: `git rev-parse --verify refs/heads/${featureBranch}` };
  let failedOutput: CommandResult | undefined;
  const requireSuccess = (res: CommandResult): CommandResult => {
    if (res.exitCode !== 0) {
      failedOutput = res;
      const detail = (res.stderr || res.stdout).trim();
      throw new Error(
        `"${step.command}" failed (exit ${res.exitCode})${detail ? `: ${detail}` : ""}`,
      );
    }
    return res;
  };

  try {
    const revParse = await runGit(
      ["rev-parse", "--verify", `refs/heads/${featureBranch}^{commit}`],
      repoRoot,
    );
    const sha = requireSuccess(revParse).stdout.trim();
    pinnedHeadSha = sha;

    step = { stage: "worktree", command: `git worktree add --detach ${worktreePath} ${sha}` };
    if (existsSync(worktreePath) && !(await isRegisteredLinkedWorktree(repoRoot, worktreePath))) {
      throw new Error(
        `Refusing to overwrite existing path "${worktreePath}": it is not a registered linked worktree for repository ${repoRoot}`,
      );
    }
    // Clears a leftover checkout or registration from an interrupted run.
    await removeWorktree({ repoRoot, worktreePath });
    mkdirSync(dirname(worktreePath), { recursive: true });
    requireSuccess(await runGit(["worktree", "add", "--detach", worktreePath, sha], repoRoot));

    try {
      result = await options.runWithGatePermit(async () => {
        for (const command of worktreeSetup) {
          step = { stage: "setup", command };
          requireSuccess(await runShellCommand(command, worktreePath));
        }
        step = { stage: "gates", command: `run E2E gates for repo "${options.repoAlias}"` };
        return runCommands(e2eGates, { cwd: worktreePath });
      });
    } finally {
      await removeWorktree({ repoRoot, worktreePath });
    }
  } catch (error) {
    result = createE2eInfrastructureFailure(step.command, error);
    const message = result.results[0]!.stderr;
    Object.assign(result.results[0]!, failedOutput);
    infrastructureError = { ...step, message };
  }

  const kind = infrastructureError ? "infra_failed" : result.passed ? "passed" : "gate_failed";
  const log = writeE2eGateLog({
    logsDir: options.logsDir,
    repoKey,
    checkType: "baseline",
    result,
    infrastructureError,
  });
  return {
    pinnedHeadSha,
    gateFingerprint: computeE2eGateFingerprint(e2eGates, worktreeSetup),
    kind,
    result,
    recordedResults: recordE2eGateResults(result),
    logFilename: log.filename,
    logPath: log.path,
    errorMessage:
      infrastructureError?.message ?? (result.passed ? undefined : formatGateFailures(result)),
  };
}
