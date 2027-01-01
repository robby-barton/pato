/**
 * Per-repo E2E auto-heal: builds a fix in an owned linked worktree, verifies and reviews it,
 * then publishes it to the feature branch by verified fast-forward.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { z } from "zod";
import {
  buildE2eBuilderPrompt,
  buildE2eInvestigatorPrompt,
  buildE2eReviewerPrompt,
  type E2ePlanContext,
  getSystemPrompt,
  loadContextFiles,
} from "../prompts.ts";
import {
  type E2eHealingState,
  type E2eHealingWorktree,
  InvestigatorOutputSchema,
  type PatoConfig,
  ReviewerOutputSchema,
} from "../schemas.ts";
import { type AdapterRegistry, parseOrRepairStructuredOutput } from "./adapters/index.ts";
import { reclaimStaleE2eWorktree, writeE2eGateLog } from "./e2e-baseline.ts";
import { formatGateFailures, type GateRunResult, runCommands, runGates } from "./gates.ts";
import {
  commitWorktreeChanges,
  createReviewSnapshot,
  createWorktree,
  deleteE2eReviewRefs,
  detachWorktreeHead,
  getChangedFiles,
  getCurrentBranch,
  getDeltaDiff,
  getDiff,
  getE2eHealBranchName,
  getE2eReviewRefName,
  getHeadSha,
  getWorktreePath,
  isWorkingTreeClean,
  type MergeLock,
  mergeWorktree,
  removeWorktree,
  runGit,
  runShellCommand,
} from "./git.ts";
import { allocateE2eLogAttempt, formatE2eLogFilename, getE2eRepoKey } from "./logs-discovery.ts";
import type { Semaphore } from "./runner.ts";

type AgentRole = "builder" | "investigator" | "reviewer";

export interface RunRepoE2eHealOptions {
  repoRoot: string;
  runDir: string;
  runId: string;
  repoAlias: string;
  featureBranch: string;
  /** Feature branch SHA whose E2E gates failed. */
  pinnedHeadSha: string;
  repoConfig: PatoConfig;
  plan: E2ePlanContext;
  baselineFailure: string;
  baselineLogPath?: string;
  adapters: AdapterRegistry;
  agentSem: Semaphore;
  gateSem: Semaphore;
  mergeLock: MergeLock;
  skipReview?: boolean;
  /** Worktree recorded by an interrupted earlier activation. */
  staleWorktree?: E2eHealingWorktree;
  /** Called with a snapshot on every transition so the caller can persist it. */
  onStateChange: (update: { healing: E2eHealingState; lastLog?: string }) => void;
  log?: (message: string) => void;
}

export interface RepoE2eHealResult {
  healed: boolean;
  /** Whether a fix commit was fast-forwarded onto the feature branch. */
  published: boolean;
  /** The unchanged baseline passed on re-run. */
  transientPass?: boolean;
  verifiedHead?: string;
  passingResults?: GateRunResult;
  healing: E2eHealingState;
  lastLog?: string;
}

const truncate = (text: string): string =>
  text.length <= 4_000 ? text : `${text.slice(0, 3_985)}\n...[truncated]`;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Runs one fresh-budget heal activation. Failures are returned rather than thrown. */
export async function runRepoE2eHeal(options: RunRepoE2eHealOptions): Promise<RepoE2eHealResult> {
  const { repoRoot, runId, repoAlias, featureBranch, pinnedHeadSha, repoConfig } = options;
  const { agentSem, gateSem, baselineFailure, baselineLogPath, skipReview } = options;
  const log = options.log ?? (() => {});
  const repoKey = getE2eRepoKey(repoAlias);
  const logsDir = resolve(options.runDir, "logs");
  const promptsDir = resolve(options.runDir, "prompts");
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(promptsDir, { recursive: true });

  const suffix = randomUUID().slice(0, 8);
  const healBranch = getE2eHealBranchName(runId, repoKey, suffix);
  const worktreeRoot = resolve(repoRoot, repoConfig.engine.worktree_root);
  const worktreePath = getWorktreePath(worktreeRoot, runId, `e2e-heal-${repoKey}-${suffix}`);

  const healing: E2eHealingState = {
    phase: "building",
    attempts: 0,
    investigated: false,
    ...(skipReview ? { skip_review: true } : {}),
  };
  let lastLog: string | undefined;
  const persist = () => options.onStateChange({ healing: structuredClone(healing), lastLog });
  const enterPhase = (phase: E2eHealingState["phase"]) => {
    healing.phase = phase;
    log(`[e2e:${repoAlias}] ${phase}`);
    persist();
  };

  const nextAgentLog = (role: AgentRole) => {
    const attempt = allocateE2eLogAttempt(logsDir, repoKey, role);
    lastLog = formatE2eLogFilename(repoKey, role, attempt);
    return { attempt, path: join(logsDir, lastLog) };
  };
  const writeGateLog = (
    entry: Omit<Parameters<typeof writeE2eGateLog>[0], "logsDir" | "repoKey">,
  ) => {
    const written = writeE2eGateLog({ logsDir, repoKey, ...entry });
    lastLog = written.filename;
    persist();
    return written.path;
  };
  const writePromptDiff = (name: string, diff: string): string => {
    const path = join(promptsDir, `e2e.${repoKey}.${name}.diff`);
    writeFileSync(path, diff, "utf-8");
    return path;
  };

  const runAgent = async (role: AgentRole, prompt: string, logPath: string) => {
    const config = repoConfig.roles[role];
    const adapter = options.adapters.get(config.harness);
    const base = {
      cwd: worktreePath,
      model: config.model,
      systemPrompt: getSystemPrompt(role),
      idleTimeoutSec: config.idle_timeout_sec,
      thinking: config.thinking,
    };
    const result = await agentSem.runExclusive(() =>
      adapter.run({
        ...base,
        tools: config.tools,
        mcpTools: config.mcp_tools,
        prompt,
        maxTurns: config.max_turns,
        logPath,
      }),
    );
    const failure = result.timedOut
      ? `${role} timed out after ${config.idle_timeout_sec}s`
      : result.exitCode !== 0
        ? `${role} exited with code ${result.exitCode}`
        : undefined;
    return { rawOutput: result.rawOutput, failure, adapter, base };
  };
  /** Runs a JSON-output role with one repair turn; agent and parse errors become `failure`. */
  const runStructuredAgent = async <T>(
    role: "investigator" | "reviewer",
    prompt: string,
    agentLog: { attempt: number; path: string },
    schema: z.ZodType<T>,
  ): Promise<{ output?: T; failure?: string }> => {
    const { rawOutput, failure, adapter, base } = await runAgent(role, prompt, agentLog.path);
    if (failure) {
      return { failure };
    }
    try {
      const output = await parseOrRepairStructuredOutput(rawOutput, schema, {
        ...base,
        adapter: {
          name: adapter.name,
          run: (opts) => agentSem.runExclusive(() => adapter.run(opts)),
        },
        repairLogPath: join(
          logsDir,
          formatE2eLogFilename(repoKey, role, agentLog.attempt, { repair: true }),
        ),
      });
      return { output };
    } catch (error) {
      return { failure: `${role} output invalid: ${errorMessage(error)}` };
    }
  };

  /** Restores the owned worktree to `candidate` if verification or review modified it. */
  const discardMutations = async (candidate: string): Promise<boolean> => {
    if (
      (await getHeadSha(worktreePath)) === candidate &&
      (await isWorkingTreeClean(worktreePath))
    ) {
      return false;
    }
    // `-B` only ever moves the runner-owned heal branch.
    await runGit(["checkout", "--force", "-B", healBranch, candidate], worktreePath);
    await runGit(["clean", "-fd"], worktreePath);
    return true;
  };

  let plan = options.plan;
  const maxNormalAttempts = 1 + repoConfig.roles.builder.max_retries;
  let normalAttemptsUsed = 0;
  let steeredAttemptsRemaining = 0;
  let latestFailure: string | undefined;
  let latestFailureLogPath: string | undefined;
  let reviewIssues: string[] | undefined;
  let investigatorGuidance: { rootCause: string; guidance: string } | undefined;
  let previousReview: { issues: string[]; ref?: string } | undefined;

  /** Records a failed attempt and returns whether another builder attempt is allowed. */
  const handleFailure = async (
    failure: string,
    issues?: string[],
    logPath?: string,
  ): Promise<boolean> => {
    healing.last_error = truncate(failure);
    latestFailure = issues ? undefined : failure;
    latestFailureLogPath = issues ? undefined : logPath;
    reviewIssues = issues;
    if (normalAttemptsUsed < maxNormalAttempts || steeredAttemptsRemaining > 0) {
      persist();
      return true;
    }
    if (healing.investigated) {
      return false;
    }

    healing.investigated = true;
    const invLog = nextAgentLog("investigator");
    enterPhase("investigating");
    const fixDiff = await getDiff(worktreePath, pinnedHeadSha);
    const prompt = buildE2eInvestigatorPrompt({
      plan,
      baselineFailure,
      baselineLogPath,
      fixDiff,
      fixDiffBaseRef: pinnedHeadSha,
      fullFixDiffPath: writePromptDiff(`investigator.a${invLog.attempt}`, fixDiff),
      latestFailure: failure,
      latestFailureLogPath: logPath,
    });
    const { output: verdict, failure: runFailure } = await runStructuredAgent(
      "investigator",
      prompt,
      invLog,
      InvestigatorOutputSchema,
    );
    if (!verdict) {
      healing.last_error = truncate(`${runFailure}. Previous failure: ${failure}`);
      return false;
    }
    const steeredAttempts = repoConfig.roles.investigator.max_steered_attempts;
    if (verdict.action === "block" || steeredAttempts <= 0) {
      healing.last_error = truncate(verdict.root_cause || failure);
      return false;
    }
    steeredAttemptsRemaining = steeredAttempts;
    investigatorGuidance = { rootCause: verdict.root_cause, guidance: verdict.guidance };
    persist();
    return true;
  };

  let stage = "worktree creation";
  let ownsWorktree = false;
  try {
    await reclaimStaleE2eWorktree({
      repoRoot,
      runId,
      repoKey,
      worktree: options.staleWorktree,
      log,
    });
    await createWorktree({
      repoRoot,
      worktreeRoot,
      runId,
      taskId: `e2e-heal-${repoKey}`,
      featureBranch,
      startRef: pinnedHeadSha,
      branch: healBranch,
      worktreePath,
      syncRemote: false,
      force: false,
      worktreeSetup: [],
    });
    ownsWorktree = true;
    healing.worktree = { path: worktreePath, branch: healBranch };
    persist();

    stage = "worktree setup";
    await gateSem.runExclusive(async () => {
      for (const command of repoConfig.worktree_setup) {
        const res = await runShellCommand(command, worktreePath);
        if (res.exitCode !== 0) {
          throw new Error(
            `worktree_setup command "${command}" failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
          );
        }
      }
    });
    if (!(await isWorkingTreeClean(worktreePath))) {
      throw new Error("worktree_setup left non-ignored tracked or untracked modifications");
    }
    plan = {
      ...plan,
      contextFiles: loadContextFiles(worktreePath, repoConfig.defaults.context_files),
    };

    stage = "healing";
    let retry = true;
    while (retry) {
      if (normalAttemptsUsed < maxNormalAttempts) {
        normalAttemptsUsed++;
      } else {
        steeredAttemptsRemaining--;
      }

      // --- Builder ---
      healing.attempts++;
      const builderLog = nextAgentLog("builder");
      enterPhase("building");
      const builderPrompt = buildE2eBuilderPrompt({
        plan,
        baselineFailure,
        baselineLogPath,
        attempt: healing.attempts,
        latestFailure,
        latestFailureLogPath,
        reviewIssues,
        investigatorGuidance,
      });
      investigatorGuidance = undefined;
      const built = await runAgent("builder", builderPrompt, builderLog.path);
      if (built.failure) {
        previousReview = undefined;
        retry = await handleFailure(
          `${built.failure}\n${built.rawOutput.trim().slice(0, 2_000)}`,
          undefined,
          builderLog.path,
        );
        continue;
      }
      const builderBranch = await getCurrentBranch(worktreePath);
      if (builderBranch !== null && builderBranch !== healBranch) {
        // Never commit onto a branch the runner does not own.
        await detachWorktreeHead(worktreePath);
      }
      await commitWorktreeChanges({
        worktreePath,
        taskId: "e2e",
        title: repoAlias,
        message: `fix(e2e): heal failing E2E gates in ${repoAlias}`,
      });

      // --- Verification ---
      enterPhase("verifying");
      const candidate = await getHeadSha(worktreePath);
      const changedFiles = await getChangedFiles(worktreePath, pinnedHeadSha);
      const scoped = await gateSem.runExclusive(() =>
        runGates({ cwd: worktreePath, changedFiles, gates: repoConfig.gates }),
      );
      let gateLogPath = writeGateLog({ checkType: "scoped", result: scoped });
      let failedGates = scoped.passed ? undefined : scoped;
      let e2e: GateRunResult | undefined;
      if (scoped.passed) {
        e2e = await gateSem.runExclusive(() =>
          runCommands(repoConfig.e2e_gates, { cwd: worktreePath }),
        );
        gateLogPath = writeGateLog({ checkType: "e2e", result: e2e });
        failedGates = e2e.passed ? undefined : e2e;
      }
      const mutated = await discardMutations(candidate);
      if (failedGates || mutated || !e2e) {
        previousReview = undefined;
        retry = await handleFailure(
          failedGates
            ? formatGateFailures(failedGates)
            : "Verification changed the candidate HEAD or left non-ignored modifications",
          undefined,
          gateLogPath,
        );
        continue;
      }

      if (candidate === pinnedHeadSha && changedFiles.length === 0) {
        delete healing.last_error;
        enterPhase("healed");
        return {
          healed: true,
          published: false,
          transientPass: true,
          verifiedHead: pinnedHeadSha,
          passingResults: e2e,
          healing,
          lastLog,
        };
      }

      // --- Review ---
      if (!skipReview) {
        const reviewLog = nextAgentLog("reviewer");
        const { attempt } = reviewLog;
        enterPhase("reviewing");
        const fixDiff = await getDiff(worktreePath, pinnedHeadSha);
        const fullFixDiffPath = writePromptDiff(`reviewer.a${attempt}`, fixDiff);
        let snapshotRef: string | undefined;
        try {
          snapshotRef = await createReviewSnapshot({
            worktreePath,
            snapshotRef: getE2eReviewRefName(runId, repoKey, attempt),
          });
        } catch (error) {
          log(`[warn] [e2e:${repoAlias}] Review snapshot failed: ${errorMessage(error)}`);
        }
        const delta =
          previousReview?.ref && snapshotRef
            ? await getDeltaDiff({
                worktreePath,
                previousRef: previousReview.ref,
                currentRef: snapshotRef,
              })
            : undefined;
        const reviewPrompt = buildE2eReviewerPrompt({
          plan,
          baselineFailure,
          baselineLogPath,
          fixDiff,
          fixDiffBaseRef: pinnedHeadSha,
          fullFixDiffPath,
          passedGates: [...new Set([...scoped.results, ...e2e.results].map((r) => r.command))],
          attempt: previousReview ? attempt : 1,
          previousReviewIssues: previousReview?.issues,
          ...(delta?.available
            ? {
                deltaDiff: delta.diff,
                previousReviewRef: previousReview?.ref,
                deltaDiffPath: writePromptDiff(`reviewer.a${attempt}.delta`, delta.diff),
              }
            : {
                deltaFallbackReason:
                  delta?.fallbackReason ?? "Previous or current review snapshot is unavailable",
              }),
        });
        const { output: verdict, failure: runFailure } = await runStructuredAgent(
          "reviewer",
          reviewPrompt,
          reviewLog,
          ReviewerOutputSchema,
        );
        const failure = (await discardMutations(candidate))
          ? "Review changed the candidate HEAD or left non-ignored modifications"
          : runFailure;
        if (failure || !verdict) {
          previousReview = undefined;
          retry = await handleFailure(failure!, [failure!]);
          continue;
        }

        const issues = verdict.approved
          ? []
          : verdict.issues.length > 0
            ? verdict.issues
            : ["Reviewer rejected changes without listing specific issues"];
        healing.review_history = [
          ...(healing.review_history ?? []),
          {
            attempt,
            ref: snapshotRef ?? candidate,
            ...(snapshotRef ? {} : { snapshot_failed: true }),
            base_ref: pinnedHeadSha,
            approved: verdict.approved,
            issues,
          },
        ];
        persist();
        if (!verdict.approved) {
          previousReview = { issues, ref: snapshotRef };
          retry = await handleFailure(
            `Reviewer rejected changes:\n${issues.map((i) => `- ${i}`).join("\n")}`,
            issues,
          );
          continue;
        }
      }

      // --- Verified fast-forward publication ---
      stage = "publication";
      enterPhase("merging");
      const merged = await mergeWorktree({
        repoRoot,
        worktreePath,
        taskBranch: healBranch,
        featureBranch,
        mergeLock: options.mergeLock,
        expectedTargetSha: pinnedHeadSha,
        expectedCandidateSha: candidate,
        removeAfterMerge: true,
      });
      healing.fix_commit = merged.commitSha;
      delete healing.last_error;
      enterPhase("healed");
      return {
        healed: true,
        published: true,
        verifiedHead: merged.commitSha,
        passingResults: e2e,
        healing,
        lastLog,
      };
    }
    enterPhase("exhausted");
  } catch (error) {
    const message = errorMessage(error);
    healing.last_error = truncate(`E2E healing failed during ${stage}: ${message}`);
    writeGateLog({ checkType: "e2e", infrastructureError: { stage, message } });
    enterPhase("exhausted");
  } finally {
    const warn = (error: unknown) =>
      log(`[warn] [e2e:${repoAlias}] Cleanup failed: ${errorMessage(error)}`);
    if (ownsWorktree) {
      await removeWorktree({ repoRoot, worktreePath, branch: healBranch }).catch(warn);
    }
    await deleteE2eReviewRefs(repoRoot, runId, repoKey).catch(warn);
    delete healing.worktree;
    persist();
  }
  return { healed: false, published: false, healing, lastLog };
}
