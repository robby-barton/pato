/**
 * Control-plane actions for the `pato ui` HTTP API. Each action validates the run, takes an
 * in-memory lock and calls the same engine helpers as the CLI, without spawning `pato`.
 */
import { join } from "node:path";
import { z } from "zod";
import {
  ACTIVE_RUN_STATUSES,
  executeAbortRun,
  executeApproveRun,
  executeMergeRun,
  executeSyncRun,
  isPidAlive,
  resolveConfigPath,
  STALE_ACTIVE_TASK_STATUSES,
  toSyncJson,
} from "../cli.ts";
import { createDefaultAdapterRegistry } from "../engine/adapters/index.ts";
import { executePrunePlan, formatPruneJson, type PruneResult } from "../engine/prune-exec.ts";
import { buildPrunePlan, type PruneOptions, parseDurationMs } from "../engine/prune-plan.ts";
import { readStateFile, writeStateAtomic } from "../engine/runner.ts";
import type { StateFile } from "../schemas.ts";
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

function parseBody<T>(schema: z.ZodType<T>, raw: string): T {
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

export interface UiActionHandlers {
  approve: typeof executeApproveRun;
  sync: typeof executeSyncRun;
  merge: typeof executeMergeRun;
  abort: typeof executeAbortRun;
  prune: (options: PruneOptions) => Promise<PruneResult>;
}

export interface UiActionDispatcherOptions {
  runsRoot: string;
  globalConfigPath?: string;
  cwd?: string;
  actions?: Partial<UiActionHandlers>;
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
function recordApproveFailure({ runDir }: ResolvedUiRun, err: unknown): void {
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

export function createUiActionDispatcher(options: UiActionDispatcherOptions) {
  const { runsRoot, cwd = process.cwd() } = options;
  const handlers: UiActionHandlers = {
    approve: executeApproveRun,
    sync: executeSyncRun,
    merge: executeMergeRun,
    abort: executeAbortRun,
    prune: async (pruneOptions) =>
      executePrunePlan(await buildPrunePlan(pruneOptions), { isPidAlive }),
    ...options.actions,
  };
  const locks = new ActionLockManager();
  const adapters = createDefaultAdapterRegistry();

  const engineOptions = ({ dirName }: ResolvedUiRun) => ({
    runId: dirName,
    runsDir: runsRoot,
    cwd,
    adapters,
    globalConfigPath: resolveConfigPath(
      options.globalConfigPath ?? process.env.PATO_GLOBAL_CONFIG,
      cwd,
    ),
    gatesConfigPath: resolveConfigPath(process.env.PATO_GATES_CONFIG, cwd),
  });

  const withRunLock = async <T>(runId: string, action: () => Promise<T>): Promise<T> => {
    const release = locks.acquireRun(runId);
    try {
      return await action();
    } finally {
      release();
    }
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
        .catch((err) => recordApproveFailure(run, err))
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
      const activeTask = Object.entries(tasks).find(([, task]) =>
        STALE_ACTIVE_TASK_STATUSES.has(task.status),
      );
      if (activeTask !== undefined) {
        const [taskId, task] = activeTask;
        throw invalidState("sync", run.runId, `task "${taskId}" is "${task.status}"`);
      }
      return withRunLock(run.runId, async () => {
        const result = await asActionFailure(() =>
          handlers.sync({ ...engineOptions(run), ...body }),
        );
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
