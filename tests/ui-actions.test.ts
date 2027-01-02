import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { executePrChecksRun, type MergeRunResult } from "../src/cli.ts";
import { createDefaultAdapterRegistry } from "../src/engine/adapters/index.ts";
import { runGit } from "../src/engine/git.ts";
import type { RunPlannerOptions } from "../src/engine/planner.ts";
import type { ExecutePrResult } from "../src/engine/pr.ts";
import { formatShortIds } from "../src/engine/run-id.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import type { SyncRunResult } from "../src/engine/sync.ts";
import { type StateFileInput, StateFileSchema, type TasksFile } from "../src/schemas.ts";
import {
  createUiActionDispatcher,
  reconcileStaleSyncs,
  type UiActionDispatcher,
  type UiActionHandlers,
} from "../src/ui/actions.ts";
import { UiApiError } from "../src/ui/runs.ts";

const RUN_ID = "20260301-000000-action-run";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pato-ui-actions-")));
  tempDirs.push(dir);
  return dir;
}

function writeRun(runsRoot: string, state: Partial<StateFileInput> = {}, runId = RUN_ID): string {
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const full = StateFileSchema.parse({
    run_id: runId,
    status: "completed",
    pid: null,
    started_at: "2026-03-01T00:00:00.000Z",
    updated_at: "2026-03-01T00:00:00.000Z",
    tasks: {},
    ...state,
  });
  writeFileSync(join(runDir, "state.json"), JSON.stringify(full));
  return runDir;
}

function dispatch(runsRoot: string, actions: Partial<UiActionHandlers> = {}): UiActionDispatcher {
  return createUiActionDispatcher({
    runsRoot,
    cwd: runsRoot,
    globalConfigPath: join(runsRoot, "missing-config.yaml"),
    actions,
  });
}

/** Handlers that record every call and fail it, for tests that must never reach the engine. */
function forbiddenHandlers(calls: string[]): UiActionHandlers {
  const forbid = (name: string) => async (): Promise<never> => {
    calls.push(name);
    throw new Error(`${name} must not run`);
  };
  return {
    approve: forbid("approve"),
    sync: forbid("sync"),
    merge: forbid("merge"),
    abort: forbid("abort"),
    prune: forbid("prune"),
    plan: forbid("plan"),
    createPr: forbid("createPr"),
    mergePr: forbid("mergePr"),
    prChecks: forbid("prChecks"),
    prCapabilities: forbid("prCapabilities"),
  };
}

async function apiError(promise: Promise<unknown>): Promise<UiApiError> {
  const err = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(err).toBeInstanceOf(UiApiError);
  return err as UiApiError;
}

const RUN_ACTIONS = {
  approve: (d: UiActionDispatcher, id: string) => d.approve(id),
  sync: (d: UiActionDispatcher, id: string) => d.sync(id, "{}"),
  merge: (d: UiActionDispatcher, id: string) => d.merge(id, "{}"),
  abort: (d: UiActionDispatcher, id: string) => d.abort(id),
  createPr: (d: UiActionDispatcher, id: string) => d.createPr(id, "{}"),
  mergePr: (d: UiActionDispatcher, id: string) => d.mergePr(id, "{}"),
  prChecks: (d: UiActionDispatcher, id: string) => d.prChecks(id),
  prCapabilities: (d: UiActionDispatcher, id: string) => d.prCapabilities(id),
};

const EMPTY_MERGE: MergeRunResult = {
  runId: RUN_ID,
  mergedAt: "2026-03-02T00:00:00.000Z",
  mergeCommit: "abc1234",
  mergeCommits: {},
  mergeBases: {},
  squash: false,
  repos: [],
  warnings: [],
  recovered: false,
};

const ABORTED = {
  runId: RUN_ID,
  status: "aborted" as const,
  stage: "done" as const,
  cleanedWorktrees: 3,
  warnings: ["stale ref"],
};

function task(status: "running" | "verifying") {
  const empty = { investigated: false, worktree: null, commit_sha: null, last_error: null };
  return { ...empty, status, attempts: 1 };
}

async function git(repo: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, repo);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** A completed run whose feature branch is one commit ahead of `main`. */
async function initMergeableRun(): Promise<{ runsRoot: string; repo: string }> {
  const repo = tempDir();
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
  await git(repo, "config", "commit.gpgsign", "false");
  const commit = async (file: string) => {
    writeFileSync(join(repo, file), `content of ${file}\n`);
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", file);
  };
  await commit("README.md");
  await git(repo, "checkout", "-b", "feat/action");
  await commit("feature.txt");
  await git(repo, "checkout", "main");

  const runsRoot = tempDir();
  const runDir = writeRun(runsRoot, { repo_root: repo });
  writeFileSync(
    join(runDir, "tasks.json"),
    JSON.stringify({
      run_id: RUN_ID,
      repo_root: repo,
      base_branch: "main",
      feature_branch: "feat/action",
      tasks: [],
    }),
  );
  return { runsRoot, repo };
}

/** Gives `repo` an `origin` whose `main` is one commit ahead; returns that commit. */
async function advanceOrigin(repo: string): Promise<string> {
  const bare = tempDir();
  await git(bare, "init", "--bare", "-b", "main");
  await git(repo, "remote", "add", "origin", bare);
  await git(repo, "push", "origin", "main");
  const publisher = tempDir();
  await git(publisher, "clone", bare, ".");
  await git(publisher, "config", "user.name", "Pato Publisher");
  await git(publisher, "config", "user.email", "publisher@example.com");
  await git(publisher, "config", "commit.gpgsign", "false");
  writeFileSync(join(publisher, "remote.txt"), "from origin\n");
  await git(publisher, "add", "-A");
  await git(publisher, "commit", "-m", "remote change");
  await git(publisher, "push", "origin", "main");
  return git(publisher, "rev-parse", "HEAD");
}

describe("run ID and status validation", () => {
  test.each(Object.entries(RUN_ACTIONS))("%s rejects invalid and missing IDs", async (_, run) => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const calls: string[] = [];
    const dispatcher = dispatch(runsRoot, forbiddenHandlers(calls));

    expect((await apiError(run(dispatcher, "../escape"))).status).toBe(400);
    expect((await apiError(run(dispatcher, "-flag"))).status).toBe(400);
    expect((await apiError(run(dispatcher, "20990101-000000-nope"))).status).toBe(404);
    expect(calls).toEqual([]);
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });

  const cases: Array<[keyof typeof RUN_ACTIONS, string, Partial<StateFileInput>]> = [
    ["approve", "a completed run", { status: "completed" }],
    ["approve", "a live PID", { status: "awaiting_approval", pid: process.pid }],
    ["sync", "a running run", { status: "running" }],
    ["sync", "an aborted run", { status: "aborted" }],
    ["sync", "a merged run", { merged_at: "2026-03-02T00:00:00.000Z" }],
    ["sync", "a live PID", { status: "partial_failure", pid: process.pid }],
    ["sync", "an active task", { status: "partial_failure", tasks: { t1: task("running") } }],
    ["merge", "a partially failed run", { status: "partial_failure" }],
    ["merge", "a merged run", { merge_commit: "abc1234" }],
    ["merge", "per-repo merge commits", { merge_commits: { api: "abc1234" } }],
    ["createPr", "a partially failed run", { status: "partial_failure" }],
    ["createPr", "a merged run", { merged_at: "2026-03-02T00:00:00.000Z" }],
    ["createPr", "per-repo merge commits", { merge_commits: { api: "abc1234" } }],
    ["mergePr", "a running run", { status: "running" }],
    ["mergePr", "a merged run", { merge_commit: "abc1234" }],
    ["prChecks", "a partially failed run", { status: "partial_failure" }],
    ["prChecks", "a merged run", { merged_at: "2026-03-02T00:00:00.000Z" }],
    ["prChecks", "per-repo merge commits", { merge_commits: { api: "abc1234" } }],
    ["abort", "a completed run", { status: "completed" }],
    ["abort", "an aborted run", { status: "aborted" }],
  ];
  test.each(cases)("%s rejects %s with 409", async (action, _, state) => {
    const runsRoot = tempDir();
    writeRun(runsRoot, state);
    const calls: string[] = [];
    const dispatcher = dispatch(runsRoot, forbiddenHandlers(calls));

    const err = await apiError(RUN_ACTIONS[action](dispatcher, RUN_ID));
    expect(err.status).toBe(409);
    expect(err.code).toBe("INVALID_STATE");
    expect(calls).toEqual([]);
  });

  test.each(["planning", "awaiting_approval", "running", "partial_failure"] as const)(
    "abort accepts a %s run and returns the engine result",
    async (status) => {
      const runsRoot = tempDir();
      writeRun(runsRoot, { status });
      const dispatcher = dispatch(runsRoot, { abort: async () => ABORTED });

      expect(await dispatcher.abort(RUN_ID)).toEqual({
        status: 200,
        body: {
          ok: true,
          run_id: RUN_ID,
          status: "aborted",
          stage: "done",
          cleaned_worktrees: 3,
          warnings: ["stale ref"],
        },
      });
    },
  );
});

describe("locking", () => {
  const shortId = formatShortIds([RUN_ID]).get(RUN_ID)!;

  test("approve returns 202 at once and holds the run lock until the engine finishes", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot, { status: "awaiting_approval" });
    const engine = Promise.withResolvers<{ runId: string; status: "completed" }>();
    const calls: string[] = [];
    const dispatcher = dispatch(runsRoot, {
      approve: (options) => {
        calls.push(options.runId);
        return engine.promise;
      },
      abort: async () => ABORTED,
    });

    expect(await dispatcher.approve(shortId)).toEqual({
      status: 202,
      body: { ok: true, status: "started", run_id: RUN_ID },
    });
    expect([...dispatcher.locks.activeRuns]).toEqual([RUN_ID]);
    expect((await apiError(dispatcher.approve(RUN_ID))).code).toBe("CONFLICT");
    expect((await apiError(dispatcher.abort(shortId))).status).toBe(409);
    expect(calls).toEqual([RUN_ID]);

    engine.resolve({ runId: RUN_ID, status: "completed" });
    await Bun.sleep(0);
    expect(dispatcher.locks.activeRuns.size).toBe(0);
    expect((await dispatcher.abort(RUN_ID)).status).toBe(200);
  });

  test("a rejected background approve releases the lock and records the error", async () => {
    const runsRoot = tempDir();
    const runDir = writeRun(runsRoot, { status: "awaiting_approval" });
    const statePath = join(runDir, "state.json");
    const dispatcher = dispatch(runsRoot, {
      approve: async () => {
        throw new Error("invalid tasks.json");
      },
    });

    await dispatcher.approve(RUN_ID);
    await Bun.sleep(0);
    expect(dispatcher.locks.activeRuns.size).toBe(0);
    expect(readStateFile(statePath)).toMatchObject({
      status: "awaiting_approval",
      error: "invalid tasks.json",
    });
  });

  test("a synchronous approve failure after the run started frees it from this PID", async () => {
    const runsRoot = tempDir();
    const statePath = join(writeRun(runsRoot, { status: "awaiting_approval" }), "state.json");
    const dispatcher = dispatch(runsRoot, {
      approve: () => {
        writeStateAtomic(statePath, {
          ...readStateFile(statePath),
          status: "running",
          pid: process.pid,
        });
        throw new Error("orchestrator crashed");
      },
    });

    await dispatcher.approve(RUN_ID);
    await Bun.sleep(0);
    expect(dispatcher.locks.activeRuns.size).toBe(0);
    expect(readStateFile(statePath)).toMatchObject({
      status: "partial_failure",
      stage: "done",
      pid: null,
      error: "orchestrator crashed",
    });
  });

  test("short and full IDs share one lock, released after success and errors", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const engine = Promise.withResolvers<MergeRunResult>();
    let syncFails: "sync" | "async" = "sync";
    const dispatcher = dispatch(runsRoot, {
      merge: () => engine.promise,
      sync: () => {
        if (syncFails === "sync") throw new Error("thrown synchronously");
        return Promise.reject(new Error("rejected later"));
      },
    });

    const first = dispatcher.merge(RUN_ID, "{}");
    expect((await apiError(dispatcher.merge(shortId, "{}"))).code).toBe("CONFLICT");
    expect((await apiError(dispatcher.sync(shortId, "{}"))).code).toBe("CONFLICT");
    engine.resolve(EMPTY_MERGE);
    expect((await first).status).toBe(200);
    expect(dispatcher.locks.activeRuns.size).toBe(0);

    expect((await apiError(dispatcher.sync(RUN_ID, "{}"))).message).toBe("thrown synchronously");
    syncFails = "async";
    expect((await apiError(dispatcher.sync(shortId, "{}"))).message).toBe("rejected later");
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });

  test("concurrent prunes conflict and the global lock is released", async () => {
    const runsRoot = tempDir();
    const engine = Promise.withResolvers<never>();
    const dispatcher = dispatch(runsRoot, { prune: () => engine.promise });

    const first = dispatcher.prune('{"dryRun":true}');
    const conflict = await apiError(dispatcher.prune('{"dryRun":true}'));
    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe("CONFLICT");

    engine.reject(new Error("disk error"));
    expect(first).rejects.toThrow("disk error");
    await first.catch(() => {});
    expect(dispatcher.locks.pruneActive).toBe(false);
  });
});

describe("sync state", () => {
  const statePath = (runsRoot: string, runId = RUN_ID) => join(runsRoot, runId, "state.json");
  const storedSync = (runsRoot: string, runId = RUN_ID) =>
    readStateFile(statePath(runsRoot, runId)).sync;

  function syncResult(status: "synced" | "conflict"): SyncRunResult {
    return {
      runId: RUN_ID,
      strategy: "merge",
      dryRun: false,
      ok: status === "synced",
      syncLogPath: "/logs/sync.log",
      repos: [
        {
          alias: "api",
          path: "/repos/api",
          strategy: "merge",
          dryRun: false,
          baseBranch: "trunk",
          featureBranch: "feat/api",
          status,
          previousSha: "1111111",
          newSha: "2222222",
          conflictedFiles: ["conflicted.ts"],
          resolvedFiles: ["resolved.ts"],
          gates: { ran: false, skipped: true, passed: true, commands: [] },
          logPaths: [],
          ...(status === "conflict" ? { error: "conflict in conflicted.ts" } : {}),
        },
      ],
    };
  }

  const previousSync = {
    status: "completed" as const,
    strategy: "merge" as const,
    started_at: "2026-03-01T01:00:00.000Z",
    finished_at: "2026-03-01T01:05:00.000Z",
    ok: true,
    repos: [],
  };
  const runningSync = (pid: number | null) => ({
    status: "running" as const,
    strategy: "merge" as const,
    started_at: "2026-03-01T02:00:00.000Z",
    pid,
  });

  async function deadPid(): Promise<number> {
    const child = Bun.spawn(["true"]);
    await child.exited;
    return child.pid;
  }

  test.each([
    ["synced", "completed", true],
    ["conflict", "failed", false],
  ] as const)("records running, then a %s result as %s", async (repoStatus, status, ok) => {
    const runsRoot = tempDir();
    writeRun(runsRoot, { sync: previousSync });
    const engine = Promise.withResolvers<SyncRunResult>();
    const response = dispatch(runsRoot, { sync: () => engine.promise }).sync(
      RUN_ID,
      '{"strategy":"merge"}',
    );

    const running = storedSync(runsRoot)!;
    expect(running).toMatchObject({
      status: "running",
      strategy: "merge",
      finished_at: null,
      ok: null,
      repos: [],
      pid: process.pid,
    });
    expect(running.started_at).not.toBe(previousSync.started_at);

    engine.resolve(syncResult(repoStatus));
    expect((await response).status).toBe(200);
    const finished = storedSync(runsRoot)!;
    expect(finished).toEqual({
      status,
      strategy: "merge",
      started_at: running.started_at,
      finished_at: expect.any(String),
      ok,
      repos: [
        {
          alias: "api",
          status: repoStatus,
          base_branch: "trunk",
          feature_branch: "feat/api",
          previous_sha: "1111111",
          new_sha: "2222222",
          conflicted_files: ["conflicted.ts"],
          resolved_files: ["resolved.ts"],
          ...(repoStatus === "conflict" ? { error: "conflict in conflicted.ts" } : {}),
        },
      ],
      sync_log: "/logs/sync.log",
      error: null,
      pid: null,
    });
  });

  test("derives ok from the repo statuses when the result omits it", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const { ok: _, ...result } = syncResult("conflict");

    await dispatch(runsRoot, { sync: async () => result as SyncRunResult }).sync(RUN_ID, "{}");

    expect(storedSync(runsRoot)).toMatchObject({ status: "failed", ok: false });
  });

  test("records an engine error and still rejects with 409", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const sync = async (): Promise<never> => {
      throw new Error("working tree is dirty");
    };

    const err = await apiError(dispatch(runsRoot, { sync }).sync(RUN_ID, "{}"));

    expect(err.status).toBe(409);
    expect(storedSync(runsRoot)).toMatchObject({
      status: "failed",
      strategy: "rebase",
      finished_at: expect.any(String),
      ok: false,
      repos: [],
      error: "working tree is dirty",
      pid: null,
    });
  });

  test.each(["resolves", "rejects"])("a dry run that %s leaves state.json alone", async (mode) => {
    const runsRoot = tempDir();
    writeRun(runsRoot, { sync: previousSync });
    const before = readFileSync(statePath(runsRoot), "utf-8");
    const sync = async () => {
      expect(readFileSync(statePath(runsRoot), "utf-8")).toBe(before);
      if (mode === "rejects") throw new Error("dry run failed");
      return syncResult("conflict");
    };

    await dispatch(runsRoot, { sync })
      .sync(RUN_ID, '{"dryRun":true}')
      .catch(() => {});

    expect(readFileSync(statePath(runsRoot), "utf-8")).toBe(before);
  });

  test("rejects a sync that another live process is running", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot, { sync: runningSync(process.ppid) });
    const calls: string[] = [];

    const err = await apiError(dispatch(runsRoot, forbiddenHandlers(calls)).sync(RUN_ID, "{}"));

    expect(err.code).toBe("INVALID_STATE");
    expect(err.message).toContain("a sync is already running");
    expect(calls).toEqual([]);
    expect(storedSync(runsRoot)).toMatchObject({ status: "running", pid: process.ppid });
  });

  test("reconciliation fails only the running syncs that no live process owns", async () => {
    const runsRoot = tempDir();
    const stale = { "no-pid": null, "own-pid": process.pid, "dead-pid": await deadPid() };
    for (const [name, pid] of Object.entries(stale)) {
      writeRun(runsRoot, { run_id: name, sync: runningSync(pid) }, name);
    }
    writeRun(runsRoot, { run_id: "live", sync: runningSync(process.ppid) }, "live");
    writeRun(runsRoot, { run_id: "done", sync: previousSync }, "done");
    writeRun(
      runsRoot,
      { run_id: "broke", sync: { ...previousSync, status: "failed", ok: false } },
      "broke",
    );
    writeFileSync(join(runsRoot, "stray-file"), "not a run");
    mkdirSync(join(runsRoot, "corrupt"));
    writeFileSync(statePath(runsRoot, "corrupt"), "{nope");
    const untouched = ["live", "done", "broke", "corrupt"];
    const read = (name: string) => readFileSync(statePath(runsRoot, name), "utf-8");
    const before = untouched.map(read);

    expect(reconcileStaleSyncs(runsRoot)).toBe(3);

    for (const name of Object.keys(stale)) {
      expect(storedSync(runsRoot, name)).toMatchObject({
        status: "failed",
        strategy: "merge",
        started_at: "2026-03-01T02:00:00.000Z",
        finished_at: expect.any(String),
        ok: false,
        pid: null,
        error: "Sync was interrupted by a server restart",
      });
    }
    expect(untouched.map(read)).toEqual(before);
    expect(reconcileStaleSyncs(join(runsRoot, "missing"))).toBe(0);
  });
});

describe("request bodies", () => {
  test.each([
    ["merge", "not json"],
    ["merge", '{"squash":"yes"}'],
    ["merge", "[]"],
    ["sync", '{"strategy":"octopus"}'],
    ["sync", '{"runGates":1}'],
    ["prune", '{"olderThan":"soon"}'],
    ["prune", '{"keep":-1}'],
    ["prune", '{"keep":1.5}'],
    ["prune", '{"dry_run":true}'],
    ["createPr", "not json"],
    ["createPr", '{"draft":"yes"}'],
    ["createPr", '{"title":"  "}'],
    ["createPr", '{"remote":""}'],
    ["createPr", '{"body":"text"}'],
    ["createPr", '{"base":"main"}'],
    ["createPr", '{"dryRun":true}'],
    ["mergePr", '{"method":"octopus"}'],
    ["mergePr", '{"deleteBranch":"no"}'],
    ["mergePr", '{"remote":" "}'],
    ["mergePr", '{"squash":true}'],
  ] as const)("%s rejects %s with 400", async (action, body) => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const calls: string[] = [];
    const dispatcher = dispatch(runsRoot, forbiddenHandlers(calls));

    const err = await apiError(
      action === "prune" ? dispatcher.prune(body) : dispatcher[action](RUN_ID, body),
    );
    expect(err.status).toBe(400);
    expect(err.code).toBe("INVALID_BODY");
    expect(calls).toEqual([]);
  });

  test("merge, sync and prune pass their options to the engine", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const received: unknown[] = [];
    const record = async (options: unknown): Promise<never> => {
      received.push(options);
      throw new Error("recorded");
    };
    const dispatcher = dispatch(runsRoot, { merge: record, sync: record, prune: record });

    await apiError(dispatcher.merge(RUN_ID, '{"squash":true,"resolve":false}'));
    await apiError(
      dispatcher.sync(
        RUN_ID,
        '{"strategy":"merge","repo":"api","resolve":false,"runGates":true,"dryRun":true}',
      ),
    );
    await dispatcher.prune('{"olderThan":"2h","keep":4,"force":true}').catch(() => {});

    expect(received[0]).toMatchObject({ runId: RUN_ID, squash: true, resolve: false });
    expect(received[1]).toMatchObject({
      strategy: "merge",
      repo: "api",
      resolve: false,
      runGates: true,
      dryRun: true,
    });
    expect(received[2]).toMatchObject({ olderThanMs: 7_200_000, keep: 4, force: true });
  });
});

describe("real engine", () => {
  test("merge surfaces a dirty working tree, then merges once it is clean", async () => {
    const { runsRoot, repo } = await initMergeableRun();
    const dispatcher = dispatch(runsRoot);
    const base = await git(repo, "rev-parse", "main");

    writeFileSync(join(repo, "README.md"), "uncommitted\n");
    const err = await apiError(dispatcher.merge(RUN_ID, "{}"));
    expect(err.status).toBe(409);
    expect(err.code).toBe("ACTION_FAILED");
    expect(err.message).toBe(
      `Cannot merge run "${RUN_ID}": repository "default" failed pre-flight checks: working tree at ${repo} is not clean; commit or stash local changes first`,
    );
    expect(dispatcher.locks.activeRuns.size).toBe(0);

    await git(repo, "checkout", "README.md");
    const response = await dispatcher.merge(RUN_ID, '{"squash":true}');
    const head = await git(repo, "rev-parse", "main");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      run_id: RUN_ID,
      merge_commit: head,
      merge_base: base,
      squash: true,
      warnings: [],
      repos: [
        {
          alias: "default",
          path: repo,
          base_branch: "main",
          feature_branch: "feat/action",
          merge_base: base,
          merge_commit: head,
          branch_deleted: true,
        },
      ],
    });
    expect(readStateFile(join(runsRoot, RUN_ID, "state.json")).merge_commit).toBe(head);
  });

  test("sync dry run returns the structured result", async () => {
    const { runsRoot, repo } = await initMergeableRun();

    const response = await dispatch(runsRoot).sync(RUN_ID, '{"dryRun":true,"strategy":"merge"}');

    expect(response.body).toMatchObject({
      ok: true,
      run_id: RUN_ID,
      strategy: "merge",
      dry_run: true,
      repos: [{ alias: "default", path: repo, status: "up_to_date" }],
    });
  });

  test("sync fast-forwards main from origin before syncing the feature branch", async () => {
    const { runsRoot, repo } = await initMergeableRun();
    const remoteSha = await advanceOrigin(repo);

    const response = await dispatch(runsRoot).sync(RUN_ID, "{}");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: true,
      repos: [{ alias: "default", status: "synced" }],
    });
    expect(await git(repo, "rev-parse", "main")).toBe(remoteSha);
    expect(await git(repo, "rev-parse", "feat/action^")).toBe(remoteSha);
  });

  test("sync reports a diverged base branch and leaves the feature branch alone", async () => {
    const { runsRoot, repo } = await initMergeableRun();
    await advanceOrigin(repo);
    writeFileSync(join(repo, "local.txt"), "local only\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", "local change");
    const main = await git(repo, "rev-parse", "main");
    const feature = await git(repo, "rev-parse", "feat/action");

    const response = await dispatch(runsRoot).sync(RUN_ID, "{}");

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      ok: false,
      repos: [
        { status: "failed", error: expect.stringContaining('has diverged from "origin/main"') },
      ],
    });
    expect(await git(repo, "rev-parse", "main")).toBe(main);
    expect(await git(repo, "rev-parse", "feat/action")).toBe(feature);
  });

  test("sync dry run does not update main from origin", async () => {
    const { runsRoot, repo } = await initMergeableRun();
    await advanceOrigin(repo);
    const refs = await git(repo, "for-each-ref");

    const response = await dispatch(runsRoot).sync(RUN_ID, '{"dryRun":true}');

    expect(response.body).toMatchObject({ ok: true, dry_run: true });
    expect(await git(repo, "for-each-ref")).toBe(refs);
  });

  test("abort never signals the server's own process", async () => {
    const runsRoot = tempDir();
    const runDir = writeRun(runsRoot, { status: "running", pid: process.pid, repo_root: runsRoot });
    let signalled = false;
    const onSigterm = () => {
      signalled = true;
    };
    process.on("SIGTERM", onSigterm);
    try {
      const response = await dispatch(runsRoot).abort(RUN_ID);
      await Bun.sleep(20);
      expect(response.body).toMatchObject({ ok: true, status: "aborted", cleaned_worktrees: 0 });
    } finally {
      process.off("SIGTERM", onSigterm);
    }
    expect(signalled).toBe(false);
    expect(readStateFile(join(runDir, "state.json"))).toMatchObject({
      status: "aborted",
      pid: null,
    });
  });

  test("prune previews with dryRun and deletes without it", async () => {
    const runsRoot = tempDir();
    const aborted = writeRun(runsRoot, { status: "aborted" });
    const active = writeRun(runsRoot, { status: "awaiting_approval" }, "20260302-000000-waiting");
    const dispatcher = dispatch(runsRoot);

    const preview = await dispatcher.prune('{"dryRun":true}');
    expect(preview.body).toMatchObject({
      ok: true,
      dry_run: true,
      nothing_to_prune: false,
      runs: [{ run_id: RUN_ID, status: "aborted", category: "aborted", run_dir: aborted }],
      worktrees_count: 0,
      branches_count: 0,
      summary: { runs_pruned: 1 },
    });
    expect(existsSync(aborted)).toBe(true);

    const pruned = await dispatcher.prune('{"dryRun":false}');
    expect(pruned.body).toMatchObject({ dry_run: false, summary: { runs_pruned: 1 } });
    expect(existsSync(aborted)).toBe(false);
    expect(existsSync(active)).toBe(true);
    expect((await dispatcher.prune("{}")).body).toMatchObject({ nothing_to_prune: true, runs: [] });
  });
});

/** A repository checked out on `trunk`, with a second `release` branch. */
async function initPlanRepo(): Promise<string> {
  const repo = tempDir();
  await git(repo, "init", "-b", "trunk");
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
  await git(repo, "config", "commit.gpgsign", "false");
  await git(repo, "commit", "--allow-empty", "-m", "init");
  await git(repo, "branch", "release");
  return repo;
}

describe("plan", () => {
  test("resolves the repo, writes the initial run and forwards planner options", async () => {
    const repo = await initPlanRepo();
    mkdirSync(join(repo, "nested"));
    const runsRoot = tempDir();
    const engine = Promise.withResolvers<TasksFile>();
    const calls: RunPlannerOptions[] = [];
    const dispatcher = dispatch(runsRoot, {
      plan: (options) => {
        calls.push(options);
        return engine.promise;
      },
    });

    const response = await dispatcher.plan(
      JSON.stringify({
        prompt: "  Add dark mode \n",
        repo: relative(runsRoot, join(repo, "nested")),
        base: " release ",
        thinking: "xhigh",
      }),
    );
    const runId = response.body.run_id as string;
    const runDir = join(runsRoot, runId);
    expect(runId).toEndWith("-add-dark-mode");
    expect(response).toEqual({
      status: 202,
      body: {
        ok: true,
        status: "planning",
        run_id: runId,
        repo,
        base_branch: "release",
        feature_branch: `feat/${runId}`,
      },
    });
    const repos = {
      default: { path: repo, base_branch: "release", feature_branch: `feat/${runId}` },
    };
    expect(readFileSync(join(runDir, "spec.md"), "utf-8")).toBe("Add dark mode\n");
    expect(existsSync(join(runDir, "logs"))).toBe(true);
    expect(readStateFile(join(runDir, "state.json"))).toMatchObject({
      run_id: runId,
      repo_root: repo,
      repos,
      status: "planning",
      stage: "planning",
      pid: process.pid,
      plan_log: join(runDir, "logs", "plan.log"),
    });
    expect([...dispatcher.locks.activeRuns]).toEqual([runId]);
    await Bun.sleep(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      runDir,
      runId,
      spec: "Add dark mode",
      repos,
      isSingleRepo: true,
      cliOverrides: { thinking: "xhigh" },
      pid: process.pid,
      planLogPath: join(runDir, "logs", "plan.log"),
      globalConfigPath: join(runsRoot, "missing-config.yaml"),
    });

    engine.resolve({} as TasksFile);
    await Bun.sleep(0);
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });

  test("expands a leading tilde in the repo path", async () => {
    const dispatcher = dispatch(tempDir(), forbiddenHandlers([]));
    const err = await apiError(dispatcher.plan('{"prompt":"x","repo":"~/pato-missing-repo"}'));
    expect(err.message).toContain(join(homedir(), "pato-missing-repo"));
  });

  test.each([undefined, "  \n "])(
    "rejects repo %p with 400 without reserving a run",
    async (repo) => {
      const runsRoot = tempDir();
      const calls: string[] = [];

      const err = await apiError(
        dispatch(runsRoot, forbiddenHandlers(calls)).plan(
          JSON.stringify({ prompt: "Add dark mode", repo }),
        ),
      );

      expect(err.status).toBe(400);
      expect(err.message).toContain("repo: Repository path is required");
      expect(readdirSync(runsRoot)).toEqual([]);
      expect(calls).toEqual([]);
    },
  );

  test("rejects an unreadable repo with 400 without reserving a run", async () => {
    // Root can read any directory, so permissions cannot be tested as root.
    if (process.getuid?.() === 0) return;
    const repo = await initPlanRepo();
    const runsRoot = tempDir();
    const calls: string[] = [];
    chmodSync(repo, 0o300);
    try {
      const err = await apiError(
        dispatch(runsRoot, forbiddenHandlers(calls)).plan(
          JSON.stringify({ prompt: "Add dark mode", repo }),
        ),
      );
      expect(err.status).toBe(400);
      expect(err.message).toStartWith(`Cannot read repository at ${repo}`);
    } finally {
      chmodSync(repo, 0o700);
    }
    expect(calls).toEqual([]);
    expect(readdirSync(runsRoot)).toEqual([]);
  });

  test("a failure does not overwrite an aborted run and releases the lock", async () => {
    const repo = await initPlanRepo();
    const runsRoot = tempDir();
    const engine = Promise.withResolvers<TasksFile>();
    const dispatcher = dispatch(runsRoot, { plan: () => engine.promise });

    const response = await dispatcher.plan(JSON.stringify({ prompt: "Add dark mode", repo }));
    const statePath = join(runsRoot, response.body.run_id as string, "state.json");
    writeStateAtomic(statePath, {
      ...readStateFile(statePath),
      status: "aborted",
      stage: "done",
      pid: null,
    });
    engine.reject(new Error("killed"));
    await Bun.sleep(0);

    expect(readStateFile(statePath)).toMatchObject({ status: "aborted", pid: null });
    expect(readStateFile(statePath).planning_error).toBeNull();
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });

  test("rejects a non-boolean autoApprove with 400 without reserving a run", async () => {
    const runsRoot = tempDir();
    const calls: string[] = [];
    const dispatcher = dispatch(runsRoot, forbiddenHandlers(calls));

    const err = await apiError(dispatcher.plan('{"prompt":"x","repo":".","autoApprove":"true"}'));
    expect(err.status).toBe(400);
    expect(err.message).toContain("autoApprove");
    expect(calls).toEqual([]);
    expect(readdirSync(runsRoot)).toEqual([]);
  });

  test.each(['"true"', "null", "1"])(
    "rejects autoPr %s with 400 without reserving a run",
    async (autoPr) => {
      const runsRoot = tempDir();
      const calls: string[] = [];
      const dispatcher = dispatch(runsRoot, forbiddenHandlers(calls));

      const err = await apiError(dispatcher.plan(`{"prompt":"x","repo":".","autoPr":${autoPr}}`));
      expect([err.status, err.code]).toEqual([400, "INVALID_BODY"]);
      expect(err.message).toContain("autoPr");
      expect(calls).toEqual([]);
      expect(readdirSync(runsRoot)).toEqual([]);
    },
  );
});

describe("plan auto-approve", () => {
  interface AutoApproveSetup {
    globalAutoApprove?: boolean;
    repoAutoApprove?: boolean;
    autoApprove?: boolean;
    autoPr?: boolean;
    /** Status the fake planner leaves the run in. */
    plannedStatus?: "awaiting_approval" | "aborted";
    plan?: () => Promise<never>;
    approve?: UiActionHandlers["approve"];
  }

  /** Plans a run with a fake planner and records the `approve` calls that follow. */
  async function planRun(setup: AutoApproveSetup) {
    const repo = await initPlanRepo();
    const runsRoot = tempDir();
    const globalConfigPath = join(tempDir(), "config.yaml");
    if (setup.globalAutoApprove !== undefined) {
      writeFileSync(globalConfigPath, `engine:\n  auto_approve: ${setup.globalAutoApprove}\n`);
    }
    if (setup.repoAutoApprove !== undefined) {
      mkdirSync(join(repo, ".pato"));
      writeFileSync(
        join(repo, ".pato", "gates.yaml"),
        `engine:\n  auto_approve: ${setup.repoAutoApprove}\n`,
      );
    }
    const plans: RunPlannerOptions[] = [];
    const approvals: Parameters<UiActionHandlers["approve"]>[0][] = [];
    const dispatcher = createUiActionDispatcher({
      runsRoot,
      cwd: runsRoot,
      globalConfigPath,
      actions: {
        plan:
          setup.plan ??
          (async (options) => {
            plans.push(options);
            const statePath = join(options.runDir, "state.json");
            writeStateAtomic(statePath, {
              ...readStateFile(statePath),
              status: setup.plannedStatus ?? "awaiting_approval",
              pid: null,
            });
            return {} as TasksFile;
          }),
        approve: async (options) => {
          approvals.push(options);
          return setup.approve?.(options) ?? { runId: options.runId, status: "completed" };
        },
      },
    });
    const response = await dispatcher.plan(
      JSON.stringify({
        prompt: "Add dark mode",
        repo,
        autoApprove: setup.autoApprove,
        autoPr: setup.autoPr,
      }),
    );
    await Bun.sleep(0);
    const runId = response.body.run_id as string;
    const statePath = join(runsRoot, runId, "state.json");
    return { dispatcher, plans, approvals, runId, runsRoot, globalConfigPath, statePath };
  }

  test("approves after planning and holds the run lock until approve finishes", async () => {
    const engine = Promise.withResolvers<{ runId: string; status: "completed" }>();
    const { dispatcher, approvals, runId, runsRoot, globalConfigPath } = await planRun({
      autoApprove: true,
      approve: () => engine.promise,
    });

    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      runId,
      runsDir: runsRoot,
      cwd: runsRoot,
      globalConfigPath,
      cliOverrides: { autoApprove: true },
    });
    expect(approvals[0]!.adapters).toBeDefined();
    expect([...dispatcher.locks.activeRuns]).toEqual([runId]);
    expect((await apiError(dispatcher.approve(runId))).code).toBe("CONFLICT");

    engine.resolve({ runId, status: "completed" });
    await Bun.sleep(0);
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });

  test.each([
    ["global", { globalAutoApprove: true }],
    ["repo-local", { globalAutoApprove: false, repoAutoApprove: true }],
  ])("approves when %s config enables it and the flag is omitted", async (_, setup) => {
    const { dispatcher, approvals } = await planRun(setup);

    expect(approvals).toHaveLength(1);
    expect(approvals[0]!.cliOverrides).not.toHaveProperty("autoApprove");
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });

  test.each([
    ["nothing enables it", {}],
    ["autoApprove false overrides global config", { globalAutoApprove: true, autoApprove: false }],
    ["repo config overrides global config", { globalAutoApprove: true, repoAutoApprove: false }],
    ["the run was aborted", { autoApprove: true, plannedStatus: "aborted" as const }],
    ["planning fails", { autoApprove: true, plan: () => Promise.reject(new Error("no plan")) }],
  ])("does not approve when %s", async (_, setup) => {
    const { dispatcher, approvals } = await planRun(setup);

    expect(approvals).toEqual([]);
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });

  test.each([true, false])(
    "persists autoPr %p and forwards it to the planner and approve",
    async (autoPr) => {
      const { plans, approvals, statePath } = await planRun({ autoApprove: true, autoPr });

      expect(readStateFile(statePath).auto_pr).toBe(autoPr);
      expect(plans[0]!.cliOverrides?.autoPr).toBe(autoPr);
      expect(approvals[0]!.cliOverrides?.autoPr).toBe(autoPr);
    },
  );

  test("leaves auto_pr and the override unset when autoPr is omitted", async () => {
    const { plans, approvals, statePath } = await planRun({ autoApprove: true });

    expect(readStateFile(statePath)).not.toHaveProperty("auto_pr");
    expect(plans[0]!.cliOverrides).not.toHaveProperty("autoPr");
    expect(approvals[0]!.cliOverrides).not.toHaveProperty("autoPr");
  });

  test("records an approve failure and releases the lock", async () => {
    const { dispatcher, statePath } = await planRun({
      autoApprove: true,
      approve: async () => {
        throw new Error("invalid tasks.json");
      },
    });

    expect(readStateFile(statePath)).toMatchObject({
      status: "awaiting_approval",
      error: "invalid tasks.json",
    });
    expect(readStateFile(statePath).planning_error).toBeNull();
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });
});

describe("pull requests", () => {
  const API_URL = "https://github.com/acme/api/pull/12";
  const WEB_URL = "https://github.com/acme/web/pull/34";
  const prs = {
    api: { url: API_URL, number: 12, state: "draft" as const },
    web: { url: WEB_URL, number: 34, state: "open" as const },
  };
  const outcome = (alias: string, url: string | null) => ({
    alias,
    status: url === null ? ("failed" as const) : ("created" as const),
    url,
    pushed: url !== null,
    error: null,
    crossLinked: url !== null,
    crossLinkError: null,
  });
  const created: ExecutePrResult = {
    dryRun: false,
    plans: [],
    outcomes: [outcome("api", API_URL)],
    prUrls: { api: API_URL, web: WEB_URL },
    prUrl: API_URL,
    prCreatedAt: "2026-03-03T00:00:00.000Z",
    pr: prs.api,
    prs,
    hadFailures: false,
  };

  test("createPr forwards trimmed options and returns the PR metadata", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const received: unknown[] = [];
    const dispatcher = dispatch(runsRoot, {
      createPr: async (options) => {
        received.push(options);
        return created;
      },
    });

    const response = await dispatcher.createPr(
      RUN_ID,
      '{"draft":true,"title":"  My title ","remote":" upstream "}',
    );

    expect(received).toEqual([
      expect.objectContaining({
        runId: RUN_ID,
        runsDir: runsRoot,
        draft: true,
        title: "My title",
        remote: "upstream",
      }),
    ]);
    expect(response).toEqual({
      status: 200,
      body: {
        ok: true,
        run_id: RUN_ID,
        pr: prs.api,
        prs,
        pr_url: API_URL,
        pr_urls: { api: API_URL, web: WEB_URL },
        pr_created_at: "2026-03-03T00:00:00.000Z",
        outcomes: [
          { alias: "api", status: "created", url: API_URL, pushed: true, cross_linked: true },
        ],
      },
    });
  });

  test("createPr reports partial failures with every repo's result and unlocks", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const dispatcher = dispatch(runsRoot, {
      createPr: async () => ({
        ...created,
        hadFailures: true,
        outcomes: [
          outcome("api", API_URL),
          { ...outcome("web", null), error: "git push failed" },
          { ...outcome("docs", WEB_URL), crossLinkError: "gh pr edit failed" },
        ],
      }),
    });

    const err = await apiError(dispatcher.createPr(RUN_ID, "{}"));

    expect([err.status, err.code]).toEqual([409, "ACTION_FAILED"]);
    expect(err.message).toBe(
      `Pull request creation failed for run "${RUN_ID}": api: ${API_URL}; web: git push failed; docs: ${WEB_URL} - gh pr edit failed`,
    );
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });

  test("mergePr forwards options and returns the merge metadata", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const received: unknown[] = [];
    const merged = {
      api: { ...prs.api, state: "merged" as const },
      web: { ...prs.web, state: "merged" as const },
    };
    const dispatcher = dispatch(runsRoot, {
      mergePr: async (options) => {
        received.push(options);
        return {
          runId: RUN_ID,
          method: "rebase",
          mergedAt: "2026-03-04T00:00:00.000Z",
          mergeCommit: "aaa1111",
          mergeBase: "bbb2222",
          mergeCommits: { api: "aaa1111", web: "ccc3333" },
          mergeBases: { api: "bbb2222", web: "ddd4444" },
          pr: merged.api,
          prs: merged,
          outcomes: [],
          reconciled: true,
          cleanedWorktrees: 5,
          warnings: ["branch kept"],
        };
      },
    });

    const response = await dispatcher.mergePr(
      RUN_ID,
      '{"method":"rebase","deleteBranch":false,"remote":"upstream"}',
    );

    expect(received).toEqual([
      expect.objectContaining({
        runId: RUN_ID,
        method: "rebase",
        deleteBranch: false,
        remote: "upstream",
      }),
    ]);
    expect(response).toEqual({
      status: 200,
      body: {
        ok: true,
        run_id: RUN_ID,
        pr: merged.api,
        prs: merged,
        pr_url: API_URL,
        pr_urls: { api: API_URL, web: WEB_URL },
        merged_at: "2026-03-04T00:00:00.000Z",
        merge_commit: "aaa1111",
        merge_commits: { api: "aaa1111", web: "ccc3333" },
        merge_base: "bbb2222",
        merge_bases: { api: "bbb2222", web: "ddd4444" },
        method: "rebase",
        reconciled: true,
        cleaned_worktrees: 5,
        warnings: ["branch kept"],
      },
    });
  });

  test("prChecks maps the result to snake_case while another action holds the lock", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const build = { name: "build", state: "SUCCESS", bucket: "pass" as const };
    const lint = { name: "lint", state: "QUEUED", bucket: "pending" as const };
    const unit = { name: "unit", state: "FAILURE", bucket: "fail" as const };
    const received: unknown[] = [];
    const engine = Promise.withResolvers<ExecutePrResult>();
    const dispatcher = dispatch(runsRoot, {
      createPr: () => engine.promise,
      prChecks: async (options) => {
        received.push(options);
        return {
          runId: RUN_ID,
          mergeable: false,
          status: "pending",
          reason: "run reason",
          checks: [build, lint, unit],
          pendingChecks: [lint],
          failingChecks: [unit],
          repos: [
            {
              alias: "api",
              mergeable: false,
              status: "pending",
              url: API_URL,
              number: 12,
              checks: [build, lint, unit],
              pendingChecks: [lint],
              failingChecks: [unit],
              reason: "api reason",
            },
            {
              alias: "web",
              mergeable: false,
              status: "unavailable",
              url: null,
              number: null,
              checks: [],
              pendingChecks: [],
              failingChecks: [],
              reason: "web reason",
            },
          ],
        };
      },
    });
    const creating = dispatcher.createPr(RUN_ID, "{}");

    const response = await dispatcher.prChecks(RUN_ID, " upstream ");

    expect(received).toEqual([
      expect.objectContaining({ runId: RUN_ID, runsDir: runsRoot, remote: "upstream" }),
    ]);
    expect(response).toEqual({
      status: 200,
      body: {
        run_id: RUN_ID,
        mergeable: false,
        status: "pending",
        reason: "run reason",
        repos: [
          {
            alias: "api",
            pr: { url: API_URL, number: 12 },
            mergeable: false,
            status: "pending",
            checks: [build, lint, unit],
            pending_checks: [lint],
            failing_checks: [unit],
            reason: "api reason",
          },
          {
            alias: "web",
            pr: null,
            mergeable: false,
            status: "unavailable",
            checks: [],
            pending_checks: [],
            failing_checks: [],
            reason: "web reason",
          },
        ],
      },
    });
    engine.resolve(created);
    await creating;
  });

  test("prChecks rejects a blank remote with 400", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const calls: string[] = [];
    const dispatcher = dispatch(runsRoot, forbiddenHandlers(calls));

    for (const remote of ["", "   "]) {
      const err = await apiError(dispatcher.prChecks(RUN_ID, remote));
      expect([err.status, err.code]).toEqual([400, "INVALID_QUERY"]);
    }
    expect(calls).toEqual([]);
  });

  test("executePrChecksRun checks the pull request of a loaded run", async () => {
    const { runsRoot, repo } = await initMergeableRun();
    const url = "https://github.com/acme/app/pull/7";
    const ghCalls: string[][] = [];
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    const before = readFileSync(join(runsRoot, RUN_ID, "state.json"), "utf-8");

    const result = await executePrChecksRun({
      runId: RUN_ID,
      runsDir: runsRoot,
      cwd: repo,
      adapters: createDefaultAdapterRegistry(),
      remote: "upstream",
      runner: {
        runGit: async (args) => {
          expect(args).toEqual(["remote", "get-url", "--push", "upstream"]);
          return ok("git@github.com:acme/app.git\n");
        },
        runGh: async (args) => {
          ghCalls.push(args.slice(0, 3));
          if (args[1] === "view") {
            return ok(JSON.stringify({ number: 7, url, state: "OPEN", mergeCommit: null }));
          }
          return ok('[{"name":"ci","state":"IN_PROGRESS","bucket":"pending"}]');
        },
      },
    });

    expect(result).toMatchObject({
      runId: RUN_ID,
      mergeable: false,
      status: "pending",
      repos: [{ alias: "default", url, number: 7 }],
    });
    expect(ghCalls).toEqual([
      ["auth", "status", "--hostname"],
      ["pr", "view", "feat/action"],
      ["pr", "checks", "7"],
    ]);
    expect(readFileSync(join(runsRoot, RUN_ID, "state.json"), "utf-8")).toBe(before);
  });

  test("an in-flight PR action blocks other mutations until it fails", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot);
    const engine = Promise.withResolvers<ExecutePrResult>();
    const dispatcher = dispatch(runsRoot, { createPr: () => engine.promise });

    const first = apiError(dispatcher.createPr(RUN_ID, "{}"));
    for (const action of ["createPr", "mergePr", "merge"] as const) {
      expect((await apiError(dispatcher[action](RUN_ID, "{}"))).code).toBe("CONFLICT");
    }
    engine.reject(new Error("gh exploded"));

    expect(await first).toMatchObject({ code: "ACTION_FAILED", message: "gh exploded" });
    expect(dispatcher.locks.activeRuns.size).toBe(0);
  });

  test("the default handlers run the PR engine's pre-flight checks", async () => {
    const { runsRoot } = await initMergeableRun();
    const dispatcher = dispatch(runsRoot);

    const create = await apiError(dispatcher.createPr(RUN_ID, '{"remote":"upstream"}'));
    expect(create.code).toBe("ACTION_FAILED");
    expect(create.message).toContain('git remote "upstream" is not configured');

    const merge = await apiError(dispatcher.mergePr(RUN_ID, '{"remote":"upstream"}'));
    expect(merge.code).toBe("ACTION_FAILED");
    expect(merge.message).toContain('git remote "upstream" is not a GitHub remote');

    const checks = await dispatcher.prChecks(RUN_ID, "upstream");
    expect(checks.body).toMatchObject({ mergeable: false, status: "unavailable" });
    expect(checks.body.reason).toContain('git remote "upstream" is not a GitHub remote');
  });
});
