/**
 * Control-plane actions for the `pato ui` HTTP API. Each action validates the run, takes an
 * in-memory lock and calls the same engine helpers as the CLI, without spawning `pato`.
 */
import {
  accessSync,
  constants,
  type Dirent,
  mkdirSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  ACTIVE_RUN_STATUSES,
  executeAbortRun,
  executeApproveRun,
  executeMergeRun,
  executePrCapabilitiesRun,
  executePrChecksRun,
  executePrMergeRun,
  executePrRun,
  executeSyncRun,
  generateRunId,
  isPidAlive,
  reserveRunDir,
  resolveConfigPath,
  STALE_ACTIVE_TASK_STATUSES,
  toSyncJson,
} from "../cli.ts";
import { type CliConfigOverrides, expandTilde, resolveAutoApprove } from "../config.ts";
import {
  type Discussion,
  getDiscussion,
  recordSpawnedRun,
  resolveDiscussionsDir,
} from "../discussions/store.ts";
import { createDefaultAdapterRegistry } from "../engine/adapters/index.ts";
import { branchExists, getCurrentBranch, getRepoRoot } from "../engine/git.ts";
import { createInitialPlanningState, getPlanLogPath, runPlanner } from "../engine/planner.ts";
import { executePrunePlan, formatPruneJson, type PruneResult } from "../engine/prune-exec.ts";
import { buildPrunePlan, type PruneOptions, parseDurationMs } from "../engine/prune-plan.ts";
import { readStateFile, writeStateAtomic } from "../engine/runner.ts";
import type { SyncRunResult } from "../engine/sync.ts";
import { type ReposMap, type StateFile, type SyncState, ThinkingLevelSchema } from "../schemas.ts";
import { type ResolvedUiRun, resolveUiRun, UiApiError } from "./runs.ts";

export class ActionLockManager {
  /** Canonical run IDs (never short IDs) with an action in flight. */
  readonly activeRuns = new Set<string>();
  pruneActive = false;

  /** Locks a run and returns its release function. */
  acquireRun(runId: string): () => void {
    if (this.activeRuns.has(runId)) {
      throw new UiApiError(409, "CONFLICT", `Another action is in progress for run "${runId}"`);
    }
    this.activeRuns.add(runId);
    return () => this.activeRuns.delete(runId);
  }

  acquirePrune(): () => void {
    if (this.pruneActive) {
      throw new UiApiError(409, "CONFLICT", "A prune is already in progress");
    }
    this.pruneActive = true;
    return () => {
      this.pruneActive = false;
    };
  }
}

export const MergeBodySchema = z
  .object({ squash: z.boolean(), resolve: z.boolean() })
  .partial()
  .strict();

export const SyncBodySchema = z
  .object({
    strategy: z.enum(["rebase", "merge"]),
    repo: z.string().min(1),
    resolve: z.boolean(),
    runGates: z.boolean(),
    dryRun: z.boolean(),
  })
  .partial()
  .strict();

export const PlanBodySchema = z
  .object({
    prompt: z.string().trim().min(1),
    repo: z
      .string({ required_error: "Repository path is required" })
      .trim()
      .min(1, "Repository path is required"),
    base: z.string().trim().min(1).optional(),
    thinking: ThinkingLevelSchema.optional(),
    autoApprove: z.boolean().optional(),
    autoPr: z.boolean().optional(),
    discussionId: z.string().trim().min(1).optional(),
  })
  .strict();

export const PrCreateBodySchema = z
  .object({
    draft: z.boolean(),
    title: z.string().trim().min(1),
    remote: z.string().trim().min(1),
  })
  .partial()
  .strict();

export const PrMergeBodySchema = z
  .object({
    method: z.enum(["squash", "merge", "rebase"]),
    deleteBranch: z.boolean(),
    admin: z.boolean(),
    remote: z.string().trim().min(1),
  })
  .partial()
  .strict();

export const PruneBodySchema = z
  .object({
    dryRun: z.boolean(),
    includeFailed: z.boolean(),
    includeAll: z.boolean(),
    olderThan: z.string().superRefine((value, ctx) => {
      try {
        parseDurationMs(value);
      } catch (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: errorMessage(err) });
      }
    }),
    keep: z.number().int().nonnegative().safe(),
    keepBranches: z.boolean(),
    force: z.boolean(),
  })
  .partial()
  // Strict so that a misspelled `dryRun` can never turn a preview into a real prune.
  .strict();

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function parseBody<T>(schema: z.ZodType<T>, raw: string): T {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new UiApiError(400, "INVALID_BODY", "Request body is not valid JSON");
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
      .join("; ");
    throw new UiApiError(400, "INVALID_BODY", `Invalid request body: ${detail}`);
  }
  return parsed.data;
}

export const parseMergeBody = (raw: string) => parseBody(MergeBodySchema, raw);
export const parseSyncBody = (raw: string) => parseBody(SyncBodySchema, raw);
export const parsePruneBody = (raw: string) => parseBody(PruneBodySchema, raw);
export const parsePlanBody = (raw: string) => parseBody(PlanBodySchema, raw);
export const parsePrCreateBody = (raw: string) => parseBody(PrCreateBodySchema, raw);
export const parsePrMergeBody = (raw: string) => parseBody(PrMergeBodySchema, raw);

export interface UiActionHandlers {
  approve: typeof executeApproveRun;
  sync: typeof executeSyncRun;
  merge: typeof executeMergeRun;
  abort: typeof executeAbortRun;
  prune: (options: PruneOptions) => Promise<PruneResult>;
  plan: typeof runPlanner;
  createPr: typeof executePrRun;
  mergePr: typeof executePrMergeRun;
  prChecks: typeof executePrChecksRun;
  prCapabilities: typeof executePrCapabilitiesRun;
}

export interface UiActionDispatcherOptions {
  runsRoot: string;
  globalConfigPath?: string;
  cwd?: string;
  actions?: Partial<UiActionHandlers>;
  discussionsDir?: string;
  /** Called when planning from a discussion records the new run on it. */
  onDiscussionUpdated?: (discussion: Discussion) => void;
}

export interface UiActionResponse {
  status: 200 | 202;
  body: Record<string, unknown>;
}

function invalidState(action: string, runId: string, reason: string): UiApiError {
  return new UiApiError(409, "INVALID_STATE", `Cannot ${action} run "${runId}": ${reason}`);
}

function requireNoLivePid(action: string, { runId, state }: ResolvedUiRun): void {
  if (isPidAlive(state.pid)) {
    throw invalidState(action, runId, `process ${state.pid} is still alive`);
  }
}

function isMerged(state: StateFile): boolean {
  return (
    state.merged_at !== null ||
    state.merge_commit !== null ||
    Object.keys(state.merge_commits ?? {}).length > 0
  );
}

/** Surfaces engine pre-flight and git errors to the client with their readable message. */
async function asActionFailure<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (err) {
    throw new UiApiError(409, "ACTION_FAILED", errorMessage(err));
  }
}

/**
 * Nothing awaits a background approve, so its failure is recorded in `state.json`. A run that
 * already started is also released from this server's PID, as `pato _daemon` does.
 */
function recordApproveFailure(runDir: string, err: unknown): void {
  try {
    const statePath = join(runDir, "state.json");
    const state = readStateFile(statePath);
    const started = state.status === "running" && state.pid === process.pid;
    writeStateAtomic(statePath, {
      ...state,
      error: errorMessage(err),
      ...(started ? { status: "partial_failure", stage: "done", pid: null } : {}),
    });
  } catch {
    // Best-effort: the run may have been removed or its state corrupted.
  }
}

/** Records a background planning failure, keeping any other transition such as `aborted`. */
function recordPlanFailure(runDir: string, err: unknown): void {
  try {
    const statePath = join(runDir, "state.json");
    const state = readStateFile(statePath);
    if (state.status !== "planning") return;
    writeStateAtomic(statePath, {
      ...state,
      status: "planning_failed",
      stage: "done",
      planning_error: errorMessage(err),
      pid: null,
    });
  } catch {
    // Best-effort: the run may have been removed or its state corrupted.
  }
}

/** Records the latest sync, so that clients returning to the run can follow it. */
function recordSyncState(runDir: string, sync: SyncState): void {
  try {
    const statePath = join(runDir, "state.json");
    writeStateAtomic(statePath, { ...readStateFile(statePath), sync });
  } catch {
    // Best-effort: recording must never change the outcome of the sync.
  }
}

function finishedSyncState(result: SyncRunResult, startedAt: string): SyncState {
  const ok =
    result.ok ?? !result.repos.some((r) => r.status === "failed" || r.status === "conflict");
  return {
    status: ok ? "completed" : "failed",
    strategy: result.strategy,
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    ok,
    repos: result.repos.map((repo) => ({
      alias: repo.alias,
      status: repo.status,
      base_branch: repo.baseBranch,
      feature_branch: repo.featureBranch,
      previous_sha: repo.previousSha,
      new_sha: repo.newSha,
      conflicted_files: repo.conflictedFiles,
      resolved_files: repo.resolvedFiles,
      error: repo.error,
    })),
    sync_log: result.syncLogPath ?? null,
    error: null,
    pid: null,
  };
}

function isOtherLivePid(pid: number | null | undefined): boolean {
  return pid != null && pid !== process.pid && isPidAlive(pid);
}

/**
 * Fails the syncs left `running` by a process that is gone, such as an earlier server.
 * Returns how many were updated.
 */
export function reconcileStaleSyncs(runsRoot: string): number {
  let entries: Dirent[];
  try {
    entries = readdirSync(runsRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  let reconciled = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const statePath = join(runsRoot, entry.name, "state.json");
      const state = readStateFile(statePath);
      if (state.sync?.status !== "running" || isOtherLivePid(state.sync.pid)) continue;
      writeStateAtomic(statePath, {
        ...state,
        sync: {
          ...state.sync,
          status: "failed",
          ok: false,
          finished_at: new Date().toISOString(),
          pid: null,
          error: "Sync was interrupted by a server restart",
        },
      });
      reconciled++;
    } catch {
      // A corrupt or unwritable run must not keep the server from starting.
    }
  }
  return reconciled;
}

/** The git root and base branch to plan against, checked before a run directory is reserved. */
async function resolvePlanRepo(repoPath: string, requestedBase: string | undefined) {
  const invalid = (reason: string) => new UiApiError(400, "INVALID_REPO", reason);
  let gitRoot: string | null;
  try {
    if (!statSync(repoPath).isDirectory()) {
      throw invalid(`Repository path is not a directory: ${repoPath}`);
    }
    accessSync(repoPath, constants.R_OK);
    gitRoot = await getRepoRoot(repoPath);
  } catch (err) {
    if (err instanceof UiApiError) throw err;
    throw invalid(`Cannot read repository at ${repoPath}: ${errorMessage(err)}`);
  }
  if (gitRoot === null) {
    throw invalid(`Repository at ${repoPath} is not inside a git repository`);
  }
  const baseBranch = requestedBase ?? (await getCurrentBranch(gitRoot)) ?? "main";
  if (!(await branchExists(gitRoot, baseBranch))) {
    throw invalid(`Base branch "${baseBranch}" does not exist in repository at ${gitRoot}`);
  }
  return { gitRoot, baseBranch };
}

export function createUiActionDispatcher(options: UiActionDispatcherOptions) {
  const { runsRoot, cwd = process.cwd() } = options;
  const handlers: UiActionHandlers = {
    approve: executeApproveRun,
    sync: executeSyncRun,
    merge: executeMergeRun,
    abort: executeAbortRun,
    prune: async (pruneOptions) =>
      executePrunePlan(await buildPrunePlan(pruneOptions), { isPidAlive }),
    plan: runPlanner,
    createPr: executePrRun,
    mergePr: executePrMergeRun,
    prChecks: executePrChecksRun,
    prCapabilities: executePrCapabilitiesRun,
    ...options.actions,
  };
  const locks = new ActionLockManager();
  const adapters = createDefaultAdapterRegistry();

  const configPaths = () => ({
    globalConfigPath: resolveConfigPath(
      options.globalConfigPath ?? process.env.PATO_GLOBAL_CONFIG,
      cwd,
    ),
    gatesConfigPath: resolveConfigPath(process.env.PATO_GATES_CONFIG, cwd),
  });

  const engineOptions = ({ dirName }: ResolvedUiRun) => ({
    runId: dirName,
    runsDir: runsRoot,
    cwd,
    adapters,
    ...configPaths(),
  });

  const withRunLock = async <T>(runId: string, action: () => Promise<T>): Promise<T> => {
    const release = locks.acquireRun(runId);
    try {
      return await action();
    } finally {
      release();
    }
  };

  /** Pull request actions apply only to a completed run that is not merged yet. */
  const resolvePrRun = (action: string, rawRunId: string): ResolvedUiRun => {
    const run = resolveUiRun(runsRoot, rawRunId);
    if (run.state.status !== "completed") {
      throw invalidState(action, run.runId, `status is "${run.state.status}"`);
    }
    if (isMerged(run.state)) {
      throw invalidState(action, run.runId, "run is already merged");
    }
    return run;
  };

  return {
    locks,

    async approve(rawRunId: string): Promise<UiActionResponse> {
      const run = resolveUiRun(runsRoot, rawRunId);
      if (run.state.status !== "awaiting_approval") {
        throw invalidState("approve", run.runId, `status is "${run.state.status}"`);
      }
      requireNoLivePid("approve", run);
      const release = locks.acquireRun(run.runId);
      void Promise.resolve()
        .then(() => handlers.approve(engineOptions(run)))
        .catch((err) => recordApproveFailure(run.runDir, err))
        .finally(release);
      return { status: 202, body: { ok: true, status: "started", run_id: run.runId } };
    },

    async sync(rawRunId: string, rawBody: string): Promise<UiActionResponse> {
      const body = parseSyncBody(rawBody);
      const run = resolveUiRun(runsRoot, rawRunId);
      const { status, tasks } = run.state;
      if (isMerged(run.state)) {
        throw invalidState("sync", run.runId, "run is already merged");
      }
      if (status !== "completed" && status !== "partial_failure") {
        throw invalidState("sync", run.runId, `status is "${status}"`);
      }
      requireNoLivePid("sync", run);
      if (run.state.sync?.status === "running" && isOtherLivePid(run.state.sync.pid)) {
        throw invalidState("sync", run.runId, "a sync is already running");
      }
      const activeTask = Object.entries(tasks).find(([, task]) =>
        STALE_ACTIVE_TASK_STATUSES.has(task.status),
      );
      if (activeTask !== undefined) {
        const [taskId, task] = activeTask;
        throw invalidState("sync", run.runId, `task "${taskId}" is "${task.status}"`);
      }
      return withRunLock(run.runId, async () => {
        const strategy = body.strategy ?? "rebase";
        const startedAt = new Date().toISOString();
        // A dry run changes nothing, so it leaves the last real sync in place.
        const record = (sync: SyncState) => {
          if (body.dryRun !== true) recordSyncState(run.runDir, sync);
        };
        const unfinished = {
          strategy,
          started_at: startedAt,
          repos: [],
          sync_log: null,
        };
        record({
          ...unfinished,
          status: "running",
          finished_at: null,
          ok: null,
          error: null,
          pid: process.pid,
        });
        const result = await asActionFailure(() =>
          handlers.sync({ ...engineOptions(run), ...body }),
        ).catch((err) => {
          record({
            ...unfinished,
            status: "failed",
            finished_at: new Date().toISOString(),
            ok: false,
            error: errorMessage(err),
            pid: null,
          });
          throw err;
        });
        record(finishedSyncState(result, startedAt));
        return { status: 200, body: { ...toSyncJson(result), run_id: run.runId } };
      });
    },

    async merge(rawRunId: string, rawBody: string): Promise<UiActionResponse> {
      const body = parseMergeBody(rawBody);
      const run = resolveUiRun(runsRoot, rawRunId);
      if (run.state.status !== "completed") {
        throw invalidState("merge", run.runId, `status is "${run.state.status}"`);
      }
      if (isMerged(run.state)) {
        throw invalidState("merge", run.runId, "run is already merged");
      }
      return withRunLock(run.runId, async () => {
        const result = await asActionFailure(() =>
          handlers.merge({ ...engineOptions(run), ...body }),
        );
        const repos = result.repos.flatMap(({ aliases, repo, result: merged }) =>
          aliases.map((alias) => ({
            alias,
            path: repo.path,
            base_branch: repo.base_branch,
            feature_branch: repo.feature_branch,
            merge_base: merged.mergeBase,
            merge_commit: merged.mergeCommit,
            branch_deleted: merged.branchDeleted,
            already_integrated: merged.alreadyIntegrated,
          })),
        );
        return {
          status: 200,
          body: {
            ok: true,
            run_id: run.runId,
            merged_at: result.mergedAt,
            merge_commit: result.mergeCommit,
            merge_commits: result.mergeCommits,
            merge_base: result.mergeBase,
            merge_bases: result.mergeBases,
            squash: result.squash,
            repos,
            warnings: result.warnings,
          },
        };
      });
    },

    async createPr(rawRunId: string, rawBody: string): Promise<UiActionResponse> {
      const body = parsePrCreateBody(rawBody);
      const run = resolvePrRun("open a pull request for", rawRunId);
      return withRunLock(run.runId, async () => {
        const result = await asActionFailure(() =>
          handlers.createPr({ ...engineOptions(run), ...body }),
        );
        if (result.hadFailures) {
          // Includes the URLs that did open, so a partial failure does not hide them.
          const details = result.outcomes.map(
            ({ alias, url, error, crossLinkError }) =>
              `${alias}: ${[url, error ?? crossLinkError].filter(Boolean).join(" - ")}`,
          );
          throw new UiApiError(
            409,
            "ACTION_FAILED",
            `Pull request creation failed for run "${run.runId}": ${details.join("; ")}`,
          );
        }
        return {
          status: 200,
          body: {
            ok: true,
            run_id: run.runId,
            pr: result.pr,
            prs: result.prs,
            pr_url: result.prUrl,
            pr_urls: result.prUrls,
            pr_created_at: result.prCreatedAt,
            outcomes: result.outcomes.map(({ alias, status, url, pushed, crossLinked }) => ({
              alias,
              status,
              url,
              pushed,
              cross_linked: crossLinked,
            })),
          },
        };
      });
    },

    async mergePr(rawRunId: string, rawBody: string): Promise<UiActionResponse> {
      const body = parsePrMergeBody(rawBody);
      const run = resolvePrRun("merge the pull request of", rawRunId);
      return withRunLock(run.runId, async () => {
        const result = await asActionFailure(() =>
          handlers.mergePr({ ...engineOptions(run), ...body }),
        );
        return {
          status: 200,
          body: {
            ok: true,
            run_id: run.runId,
            pr: result.pr,
            prs: result.prs,
            pr_url: result.pr.url,
            pr_urls: Object.fromEntries(
              Object.entries(result.prs).map(([alias, pr]) => [alias, pr.url]),
            ),
            merged_at: result.mergedAt,
            merge_commit: result.mergeCommit,
            merge_commits: result.mergeCommits,
            merge_base: result.mergeBase,
            merge_bases: result.mergeBases,
            method: result.method,
            reconciled: result.reconciled,
            cleaned_worktrees: result.cleanedWorktrees,
            warnings: result.warnings,
          },
        };
      });
    },

    /** Read-only, so it takes no run lock. */
    async prChecks(rawRunId: string, remote?: string): Promise<UiActionResponse> {
      const trimmedRemote = remote?.trim();
      if (trimmedRemote === "") {
        throw new UiApiError(400, "INVALID_QUERY", "remote must be a non-empty string");
      }
      const run = resolvePrRun("check pull request status for", rawRunId);
      const result = await asActionFailure(() =>
        handlers.prChecks({
          ...engineOptions(run),
          ...(trimmedRemote ? { remote: trimmedRemote } : {}),
        }),
      );
      return {
        status: 200,
        body: {
          run_id: result.runId,
          mergeable: result.mergeable,
          status: result.status,
          reason: result.reason,
          repos: result.repos.map((repo) => ({
            alias: repo.alias,
            pr:
              repo.url === null || repo.number === null
                ? null
                : { url: repo.url, number: repo.number },
            mergeable: repo.mergeable,
            status: repo.status,
            checks: repo.checks,
            pending_checks: repo.pendingChecks,
            failing_checks: repo.failingChecks,
            reason: repo.reason,
          })),
        },
      };
    },

    /** Read-only, so it takes no run lock. Any failure means no admin rights. */
    async prCapabilities(rawRunId: string): Promise<UiActionResponse> {
      const run = resolveUiRun(runsRoot, rawRunId);
      let canAdmin = false;
      try {
        canAdmin = Boolean((await handlers.prCapabilities(engineOptions(run))).canAdmin);
      } catch {
        // The UI only hides the admin option, so a failed lookup is not an error.
      }
      return { status: 200, body: { canAdmin } };
    },

    async abort(rawRunId: string): Promise<UiActionResponse> {
      const run = resolveUiRun(runsRoot, rawRunId);
      if (!ACTIVE_RUN_STATUSES.has(run.state.status)) {
        throw invalidState("abort", run.runId, `status is "${run.state.status}"`);
      }
      return withRunLock(run.runId, async () => {
        const result = await handlers.abort(engineOptions(run));
        return {
          status: 200,
          body: {
            ok: true,
            run_id: run.runId,
            status: result.status,
            stage: result.stage,
            cleaned_worktrees: result.cleanedWorktrees,
            warnings: result.warnings,
          },
        };
      });
    },

    async plan(rawBody: string): Promise<UiActionResponse> {
      const body = parsePlanBody(rawBody);
      const { gitRoot, baseBranch } = await resolvePlanRepo(
        resolve(cwd, expandTilde(body.repo)),
        body.base,
      );
      const { discussionId } = body;
      const discussionsDir = resolveDiscussionsDir(options);
      if (discussionId !== undefined && !getDiscussion(discussionsDir, discussionId)) {
        throw new UiApiError(404, "NOT_FOUND", `Discussion not found: ${discussionId}`);
      }

      const { runId, runDir } = reserveRunDir(runsRoot, generateRunId(body.prompt));
      const featureBranch = `feat/${runId}`;
      const repos: ReposMap = {
        default: { path: gitRoot, base_branch: baseBranch, feature_branch: featureBranch },
      };
      const planLogPath = getPlanLogPath(runDir);
      mkdirSync(join(runDir, "logs"), { recursive: true });
      writeFileSync(join(runDir, "spec.md"), `${body.prompt}\n`, "utf-8");
      writeStateAtomic(
        join(runDir, "state.json"),
        createInitialPlanningState({
          runId,
          repos,
          isSingleRepo: true,
          planLogPath,
          pid: process.pid,
          discussionId,
          autoPr: body.autoPr,
        }),
      );
      if (discussionId !== undefined) {
        const discussion = recordSpawnedRun(discussionsDir, discussionId, runId);
        options.onDiscussionUpdated?.(discussion);
      }

      const cliOverrides: CliConfigOverrides = { thinking: body.thinking };
      if (body.autoApprove !== undefined) cliOverrides.autoApprove = body.autoApprove;
      if (body.autoPr !== undefined) cliOverrides.autoPr = body.autoPr;
      const planThenApprove = async () => {
        const paths = configPaths();
        try {
          await handlers.plan({
            runDir,
            runId,
            spec: body.prompt,
            repos,
            isSingleRepo: true,
            ...paths,
            cliOverrides,
            adapters,
            pid: process.pid,
            planLogPath,
          });
        } catch (err) {
          recordPlanFailure(runDir, err);
          return;
        }
        try {
          const autoApprove = resolveAutoApprove({
            repoRoot: gitRoot,
            isMultiRepo: false,
            ...paths,
            cliOverrides,
          });
          // The run may have been aborted while the planner was finishing.
          if (
            !autoApprove ||
            readStateFile(join(runDir, "state.json")).status !== "awaiting_approval"
          ) {
            return;
          }
          await handlers.approve({
            runId,
            runsDir: runsRoot,
            cwd,
            adapters,
            ...paths,
            cliOverrides,
          });
        } catch (err) {
          recordApproveFailure(runDir, err);
        }
      };

      const release = locks.acquireRun(runId);
      void Promise.resolve().then(planThenApprove).finally(release);
      return {
        status: 202,
        body: {
          ok: true,
          status: "planning",
          run_id: runId,
          repo: gitRoot,
          base_branch: baseBranch,
          feature_branch: featureBranch,
          ...(discussionId !== undefined ? { discussion_id: discussionId } : {}),
        },
      };
    },

    async prune(rawBody: string): Promise<UiActionResponse> {
      const { olderThan, ...body } = parsePruneBody(rawBody);
      const release = locks.acquirePrune();
      try {
        const result = await handlers.prune({
          ...body,
          runsRoot,
          cwd,
          olderThanMs: olderThan === undefined ? undefined : parseDurationMs(olderThan),
          isPidAlive,
        });
        // Same run and summary shapes as `pato prune --json`.
        const report = JSON.parse(formatPruneJson(result));
        return {
          status: 200,
          body: {
            ok: true,
            dry_run: result.dryRun,
            nothing_to_prune: result.nothingToPrune,
            runs: report.runs,
            worktrees_count: result.removedWorktrees.length,
            branches_count: result.deletedBranches.length,
            warnings: result.warnings,
            summary: report.summary,
          },
        };
      } finally {
        release();
      }
    },
  };
}

export type UiActionDispatcher = ReturnType<typeof createUiActionDispatcher>;
