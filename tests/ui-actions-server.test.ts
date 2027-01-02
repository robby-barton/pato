import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executePrMergeRun, type MergeRunResult } from "../src/cli.ts";
import { runGit } from "../src/engine/git.ts";
import type { ExecutePrResult } from "../src/engine/pr.ts";
import { readStateFile, writeStateAtomic } from "../src/engine/runner.ts";
import { type StateFileInput, StateFileSchema, type TasksFile } from "../src/schemas.ts";
import type { UiActionHandlers } from "../src/ui/actions.ts";
import { type StartUiServerOptions, startUiServer, type UiServerHandle } from "../src/ui/server.ts";

const RUN_ID = "20260301-000000-action-run";
const JSON_TYPE = "application/json";
const MUTATIONS = [
  "/api/runs/plan",
  "/api/runs/prune",
  `/api/runs/${RUN_ID}/approve`,
  `/api/runs/${RUN_ID}/sync`,
  `/api/runs/${RUN_ID}/merge`,
  `/api/runs/${RUN_ID}/abort`,
  `/api/runs/${RUN_ID}/pr`,
  `/api/runs/${RUN_ID}/pr/merge`,
];

const tempDirs: string[] = [];
const handles: UiServerHandle[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) handle.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pato-ui-actions-server-")));
  tempDirs.push(dir);
  return dir;
}

function writeRun(runsDir: string, state: Partial<StateFileInput> = {}, runId = RUN_ID): string {
  const runDir = join(runsDir, runId);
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

function start(runsDir: string, options: StartUiServerOptions = {}): UiServerHandle {
  const handle = startUiServer({
    port: 0,
    host: "127.0.0.1",
    runsDir,
    cwd: runsDir,
    globalConfigPath: join(runsDir, "missing-config.yaml"),
    ...options,
  });
  handles.push(handle);
  return handle;
}

/** Sends a `POST`; a `null` content type omits the header. */
async function post(
  handle: UiServerHandle,
  path: string,
  body = "",
  contentType: string | null = JSON_TYPE,
) {
  const res = await fetch(`${handle.url}${path}`, {
    method: "POST",
    headers: contentType === null ? {} : { "Content-Type": contentType },
    // A byte body keeps `fetch` from adding a Content-Type of its own.
    body: new TextEncoder().encode(body),
  });
  return { status: res.status, body: await res.json() };
}

/** `POST` sent verbatim: `fetch` resolves `..` and `%2e%2e` before sending. */
function rawPostStatus(handle: UiServerHandle, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let response = "";
    const socket = connect(handle.port, handle.host, () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${JSON_TYPE}\r\n` +
          "Content-Length: 0\r\nConnection: close\r\n\r\n",
      );
    });
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(Number(response.split(" ")[1])));
  });
}

/** Handlers that record every call and succeed with minimal results. */
function recordingHandlers(calls: Array<[string, unknown]>): UiActionHandlers {
  const record = (name: string, result: unknown) => async (options: unknown) => {
    calls.push([name, options]);
    return result as never;
  };
  return {
    approve: record("approve", { runId: RUN_ID, status: "completed" }),
    sync: record("sync", { runId: RUN_ID, strategy: "rebase", dryRun: false, repos: [] }),
    merge: record("merge", mergeResult()),
    abort: record("abort", {
      runId: RUN_ID,
      status: "aborted",
      stage: "done",
      cleanedWorktrees: 2,
      warnings: ["stale ref"],
    }),
    prune: record("prune", {}),
    plan: record("plan", {}),
    createPr: record("createPr", prResult()),
    mergePr: record("mergePr", prMergeResult()),
    prChecks: record("prChecks", prChecksResult()),
    prCapabilities: record("prCapabilities", { canAdmin: true }),
  };
}

const PR_URL = "https://github.com/acme/app/pull/12";

function prResult(): ExecutePrResult {
  const pr = { url: PR_URL, number: 12, state: "open" as const };
  return {
    dryRun: false,
    plans: [],
    outcomes: [],
    prUrls: { default: PR_URL },
    prUrl: PR_URL,
    prCreatedAt: "2026-03-03T00:00:00.000Z",
    pr,
    prs: { default: pr },
    hadFailures: false,
  };
}

function prMergeResult(): Awaited<ReturnType<UiActionHandlers["mergePr"]>> {
  const pr = { url: PR_URL, number: 12, state: "merged" as const };
  return {
    runId: RUN_ID,
    method: "merge",
    mergedAt: "2026-03-04T00:00:00.000Z",
    mergeCommit: "aaa1111",
    mergeBase: "bbb2222",
    mergeCommits: {},
    mergeBases: {},
    pr,
    prs: { default: pr },
    outcomes: [],
    reconciled: false,
    cleanedWorktrees: 4,
    warnings: [],
  };
}

function prChecksResult(): Awaited<ReturnType<UiActionHandlers["prChecks"]>> {
  const lint = { name: "lint", state: "QUEUED", bucket: "pending" as const };
  return {
    runId: RUN_ID,
    mergeable: false,
    status: "pending",
    reason: "lint is queued",
    checks: [lint],
    pendingChecks: [lint],
    failingChecks: [],
    repos: [
      {
        alias: "default",
        mergeable: false,
        status: "pending",
        url: PR_URL,
        number: 12,
        checks: [lint],
        pendingChecks: [lint],
        failingChecks: [],
        reason: "lint is queued",
      },
    ],
  };
}

function mergeResult(): MergeRunResult {
  return {
    runId: RUN_ID,
    mergedAt: "2026-03-02T00:00:00.000Z",
    mergeCommit: "abc1234",
    mergeCommits: {},
    mergeBase: "def5678",
    mergeBases: {},
    squash: false,
    repos: [],
    warnings: [],
    recovered: false,
  };
}

describe("request validation", () => {
  test.each(MUTATIONS)("POST %s requires a JSON Content-Type", async (path) => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    for (const type of [null, "text/plain", "application/x-www-form-urlencoded"]) {
      expect({ type, ...(await post(handle, path, "{}", type)) }).toEqual({
        type,
        status: 415,
        body: { error: "Content-Type must be application/json" },
      });
    }
    expect(calls).toEqual([]);
  });

  test("accepts Content-Type parameters in any case and treats an empty body as {}", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });
    const path = `/api/runs/${RUN_ID}/merge`;

    for (const type of ["application/json; charset=utf-8", "Application/JSON ;charset=UTF-8"]) {
      expect((await post(handle, path, "", type)).status).toBe(200);
    }
    expect(calls.map(([name]) => name)).toEqual(["merge", "merge"]);
    expect(calls[0]![1]).not.toHaveProperty("squash");
  });

  test("rejects malformed and non-object JSON bodies with 400", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    for (const path of MUTATIONS) {
      for (const body of ["{nope", "null", "[]", "7", '"text"']) {
        expect({ path, body, res: await post(handle, path, body) }).toEqual({
          path,
          body,
          res: { status: 400, body: { error: "Invalid JSON body" } },
        });
      }
    }
    expect((await post(handle, `/api/runs/${RUN_ID}/merge`, '{"squash":"yes"}')).status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("validates run IDs and status preconditions", async () => {
    const runsDir = tempDir();
    writeRun(runsDir, { status: "aborted" });
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    for (const action of ["approve", "sync", "merge", "abort", "pr", "pr/merge"]) {
      for (const id of ["%2e%2e", "a%2fb", "a%5cb", "a%00"]) {
        const path = `/api/runs/${id}/${action}`;
        expect({ path, status: await rawPostStatus(handle, path) }).toEqual({ path, status: 400 });
      }
      expect((await post(handle, `/api/runs/-flag/${action}`)).status).toBe(400);
      expect((await post(handle, `/api/runs/20990101-000000-nope/${action}`)).status).toBe(404);

      const conflict = await post(handle, `/api/runs/${RUN_ID}/${action}`);
      expect({ action, status: conflict.status }).toEqual({ action, status: 409 });
      expect(conflict.body.error).toContain('status is "aborted"');
    }
    expect(calls).toEqual([]);
  });

  test("matches each route to its method and 404s unknown POST routes", async () => {
    const handle = start(tempDir());

    for (const path of MUTATIONS) {
      const res = await fetch(`${handle.url}${path}`);
      expect({ path, status: res.status, allow: res.headers.get("allow") }).toEqual({
        path,
        status: 405,
        allow: "POST",
      });
    }
    for (const path of [
      "/api/health",
      "/api/events",
      "/api/runs",
      `/api/runs/${RUN_ID}`,
      `/api/runs/${RUN_ID}/logs`,
      `/api/runs/${RUN_ID}/logs/t1`,
      `/api/runs/${RUN_ID}/diff`,
      `/api/runs/${RUN_ID}/pr/checks`,
      `/api/runs/${RUN_ID}/pr/capabilities`,
    ]) {
      const res = await fetch(`${handle.url}${path}`, { method: "POST" });
      expect({ path, status: res.status, allow: res.headers.get("allow") }).toEqual({
        path,
        status: 405,
        allow: "GET",
      });
    }
    for (const path of [
      "/api",
      `/api/runs/${RUN_ID}/nope`,
      `/api/runs/${RUN_ID}/toString`,
      `/api/runs/${RUN_ID}/merge/extra`,
      `/api/runs/${RUN_ID}/pr/other`,
      `/api/runs/${RUN_ID}/pr/checks/extra`,
      `/api/runs/${RUN_ID}/pr/capabilities/extra`,
      `/api/runs/${RUN_ID}/pr/merge/extra`,
      "/api/health/extra",
    ]) {
      expect({ path, res: await post(handle, path) }).toEqual({
        path,
        res: { status: 404, body: { error: "Not found" } },
      });
    }
  });
});

describe("actions", () => {
  test("approve answers 202 while the engine is pending and then releases the lock", async () => {
    const runsDir = tempDir();
    const statePath = join(writeRun(runsDir, { status: "awaiting_approval" }), "state.json");
    let engine = Promise.withResolvers<{ runId: string; status: "completed" }>();
    let calls = 0;
    const handle = start(runsDir, {
      actions: {
        approve: () => {
          calls++;
          return engine.promise;
        },
      },
    });
    const approve = () => post(handle, `/api/runs/${RUN_ID}/approve`);
    const started = { status: 202, body: { ok: true, status: "started", run_id: RUN_ID } };

    expect(await approve()).toEqual(started);
    expect((await approve()).status).toBe(409);
    expect(calls).toBe(1);

    engine.resolve({ runId: RUN_ID, status: "completed" });
    engine = Promise.withResolvers();
    expect(await approve()).toEqual(started);

    engine.reject(new Error("orchestrator crashed"));
    engine = Promise.withResolvers();
    expect(await approve()).toEqual(started);
    expect(readStateFile(statePath).error).toBe("orchestrator crashed");
    expect(calls).toBe(3);
  });

  test("an in-flight action blocks the run until it succeeds or throws", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    let engine = Promise.withResolvers<MergeRunResult>();
    let entered = Promise.withResolvers<void>();
    const handle = start(runsDir, {
      actions: {
        merge: () => {
          entered.resolve();
          return engine.promise;
        },
      },
    });
    const merge = () => post(handle, `/api/runs/${RUN_ID}/merge`);

    for (const outcome of ["success", "error"] as const) {
      const first = merge();
      await entered.promise;
      for (const action of ["merge", "sync"]) {
        const conflict = await post(handle, `/api/runs/${RUN_ID}/${action}`);
        expect(conflict.status).toBe(409);
        expect(conflict.body.error).toContain("Another action is in progress");
      }
      if (outcome === "success") engine.resolve(mergeResult());
      else engine.reject(new Error("merge exploded"));
      expect((await first).status).toBe(outcome === "success" ? 200 : 409);
      engine = Promise.withResolvers();
      entered = Promise.withResolvers();
    }

    const third = merge();
    await entered.promise;
    engine.resolve(mergeResult());
    expect((await third).status).toBe(200);
  });

  test("merge and sync forward their options to the engine", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    const merged = await post(
      handle,
      `/api/runs/${RUN_ID}/merge`,
      '{"squash":true,"resolve":false}',
    );
    expect(merged).toMatchObject({ status: 200, body: { ok: true, merge_commit: "abc1234" } });
    const synced = await post(
      handle,
      `/api/runs/${RUN_ID}/sync`,
      '{"strategy":"merge","resolve":true}',
    );
    expect(synced).toMatchObject({ status: 200, body: { run_id: RUN_ID } });

    expect(calls.map(([name]) => name)).toEqual(["merge", "sync"]);
    expect(calls[0]![1]).toMatchObject({ runId: RUN_ID, squash: true, resolve: false });
    expect(calls[1]![1]).toMatchObject({ runId: RUN_ID, strategy: "merge", resolve: true });
  });

  test("abort returns the engine result", async () => {
    const runsDir = tempDir();
    writeRun(runsDir, { status: "running" });
    const handle = start(runsDir, { actions: recordingHandlers([]) });

    expect(await post(handle, `/api/runs/${RUN_ID}/abort`)).toEqual({
      status: 200,
      body: {
        ok: true,
        run_id: RUN_ID,
        status: "aborted",
        stage: "done",
        cleaned_worktrees: 2,
        warnings: ["stale ref"],
      },
    });
  });

  test("engine failures are 409 for sync and a generic 500 for abort", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    writeRun(runsDir, { status: "running" }, "20260302-000000-busy-run");
    const fail = async (): Promise<never> => {
      throw new Error("engine detail");
    };
    const handle = start(runsDir, { actions: { sync: fail, abort: fail } });

    expect(await post(handle, `/api/runs/${RUN_ID}/sync`)).toEqual({
      status: 409,
      body: { error: "engine detail" },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await post(handle, "/api/runs/20260302-000000-busy-run/abort")).toEqual({
        status: 500,
        body: { error: "Internal server error" },
      });
    }
  });

  test("prune previews with dryRun and deletes only prunable runs without it", async () => {
    const runsDir = tempDir();
    const aborted = writeRun(runsDir, { status: "aborted" });
    const waiting = writeRun(runsDir, { status: "awaiting_approval" }, "20260302-000000-waiting");
    const handle = start(runsDir);
    const expected = {
      ok: true,
      runs: [{ run_id: RUN_ID, status: "aborted", run_dir: aborted }],
      summary: { runs_pruned: 1 },
    };

    const preview = await post(handle, "/api/runs/prune", '{"dryRun":true}');
    expect(preview).toMatchObject({ status: 200, body: { ...expected, dry_run: true } });
    expect(existsSync(aborted)).toBe(true);

    const pruned = await post(handle, "/api/runs/prune", '{"dryRun":false}');
    expect(pruned).toMatchObject({ status: 200, body: { ...expected, dry_run: false } });
    expect(existsSync(aborted)).toBe(false);
    expect(existsSync(waiting)).toBe(true);
  });
});

describe("sync state", () => {
  /** Reads the event stream until a `run_updated` frame reports this sync status. */
  function syncStatusReader(body: ReadableStream<Uint8Array>) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    return async (status: string): Promise<void> => {
      const frame = new RegExp(`event: run_updated\\ndata: .*"sync_status":"${status}".*\\n\\n`);
      while (!frame.test(buffer)) {
        const { done, value } = await reader.read();
        if (done) throw new Error(`Stream ended before sync_status "${status}"`);
        buffer += decoder.decode(value, { stream: true });
      }
      buffer = buffer.slice(buffer.search(frame)).replace(frame, "");
    };
  }

  test.each([
    ["completed", true, 200],
    ["failed", false, 409],
  ] as const)("streams run_updated from running to %s", async (status, succeeds, httpStatus) => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const engine = Promise.withResolvers<Awaited<ReturnType<UiActionHandlers["sync"]>>>();
    const handle = start(runsDir, { actions: { sync: () => engine.promise } });
    const events = await fetch(`${handle.url}/api/events?runId=${RUN_ID}`);
    const untilSyncStatus = syncStatusReader(events.body!);

    const response = post(handle, `/api/runs/${RUN_ID}/sync`, '{"strategy":"merge"}');
    await untilSyncStatus("running");
    const detail = await (await fetch(`${handle.url}/api/runs/${RUN_ID}`)).json();
    expect(detail.state.sync).toMatchObject({
      status: "running",
      strategy: "merge",
      started_at: expect.any(String),
      pid: process.pid,
    });

    if (succeeds) {
      engine.resolve({
        runId: RUN_ID,
        strategy: "merge",
        dryRun: false,
        ok: true,
        repos: [],
        syncLogPath: null,
      });
    } else engine.reject(new Error("engine detail"));
    await untilSyncStatus(status);
    expect((await response).status).toBe(httpStatus);
  });

  test("starting the server fails a sync interrupted by a restart", async () => {
    const runsDir = tempDir();
    const sync = {
      status: "running" as const,
      strategy: "rebase" as const,
      started_at: "2026-03-01T02:00:00.000Z",
      pid: null,
    };
    const statePath = join(writeRun(runsDir, { sync }), "state.json");

    start(runsDir);

    expect(readStateFile(statePath).sync).toMatchObject({
      status: "failed",
      ok: false,
      error: "Sync was interrupted by a server restart",
    });
  });
});

describe("pull requests", () => {
  const CREATE = `/api/runs/${RUN_ID}/pr`;
  const MERGE = `/api/runs/${RUN_ID}/pr/merge`;

  test("forwards validated options and returns the PR and merge metadata", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    const created = await post(handle, CREATE, '{"draft":true,"title":" Ship it "}');
    expect(created).toMatchObject({
      status: 200,
      body: { ok: true, run_id: RUN_ID, pr: { url: PR_URL, number: 12, state: "open" } },
    });
    const merged = await post(handle, MERGE, '{"method":"merge","deleteBranch":false}');
    expect(merged).toMatchObject({
      status: 200,
      body: {
        ok: true,
        run_id: RUN_ID,
        pr: { url: PR_URL, number: 12, state: "merged" },
        merged_at: "2026-03-04T00:00:00.000Z",
        merge_commit: "aaa1111",
        merge_base: "bbb2222",
        method: "merge",
        cleaned_worktrees: 4,
      },
    });

    expect(calls.map(([name]) => name)).toEqual(["createPr", "mergePr"]);
    expect(calls[0]![1]).toMatchObject({ runId: RUN_ID, draft: true, title: "Ship it" });
    expect(calls[1]![1]).toMatchObject({ runId: RUN_ID, method: "merge", deleteBranch: false });
  });

  async function getChecks(handle: UiServerHandle, query = "", id = RUN_ID) {
    const res = await fetch(`${handle.url}/api/runs/${id}/pr/checks${query}`);
    return { status: res.status, body: await res.json() };
  }

  test("GET pr/checks returns the check status and forwards ?remote", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    for (const path of ["/api/runs", `/api/runs/${RUN_ID}`]) {
      expect((await fetch(`${handle.url}${path}`)).status).toBe(200);
    }
    expect(calls).toEqual([]);

    const lint = { name: "lint", state: "QUEUED", bucket: "pending" as const };
    expect(await getChecks(handle)).toEqual({
      status: 200,
      body: {
        run_id: RUN_ID,
        mergeable: false,
        status: "pending",
        reason: "lint is queued",
        repos: [
          {
            alias: "default",
            pr: { url: PR_URL, number: 12 },
            mergeable: false,
            status: "pending",
            checks: [lint],
            pending_checks: [lint],
            failing_checks: [],
            reason: "lint is queued",
          },
        ],
      },
    });
    expect((await getChecks(handle, "?remote=upstream")).status).toBe(200);
    expect(calls.map(([name]) => name)).toEqual(["prChecks", "prChecks"]);
    expect(calls[0]![1]).not.toHaveProperty("remote");
    expect(calls[1]![1]).toMatchObject({ runId: RUN_ID, remote: "upstream" });
  });

  test("GET pr/checks rejects bad requests and run states without calling the engine", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    for (const query of ["?remote=", "?remote=%20%20"]) {
      expect((await getChecks(handle, query)).status).toBe(400);
    }
    expect((await getChecks(handle, "", "-flag")).status).toBe(400);
    expect((await getChecks(handle, "", "a%2fb")).status).toBe(400);
    expect((await getChecks(handle, "", "20990101-000000-nope")).status).toBe(404);

    writeRun(runsDir, { status: "running" });
    const running = await getChecks(handle);
    expect(running.status).toBe(409);
    expect(running.body.error).toContain('status is "running"');

    writeRun(runsDir, { merged_at: "2026-03-02T00:00:00.000Z" });
    const merged = await getChecks(handle);
    expect(merged.status).toBe(409);
    expect(merged.body.error).toContain("run is already merged");
    expect(calls).toEqual([]);
  });

  test("GET pr/checks answers 409 when the engine fails", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const prChecks = async () => {
      throw new Error("tasks.json is missing");
    };
    const handle = start(runsDir, { actions: { prChecks } });

    expect(await getChecks(handle)).toEqual({
      status: 409,
      body: { error: "tasks.json is missing" },
    });
  });

  async function getCapabilities(handle: UiServerHandle, id = RUN_ID) {
    const res = await fetch(`${handle.url}/api/runs/${id}/pr/capabilities`);
    return { status: res.status, body: await res.json() };
  }

  test.each([true, false])("GET pr/capabilities returns canAdmin: %p", async (canAdmin) => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: unknown[] = [];
    const handle = start(runsDir, {
      actions: {
        prCapabilities: async (options) => {
          calls.push(options);
          return { canAdmin };
        },
      },
    });

    expect(await getCapabilities(handle)).toEqual({ status: 200, body: { canAdmin } });
    expect(calls).toEqual([expect.objectContaining({ runId: RUN_ID, runsDir })]);
  });

  test("GET pr/capabilities answers 404 and 400 without calling the handler", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    expect((await getCapabilities(handle, "20990101-000000-nope")).status).toBe(404);
    expect((await getCapabilities(handle, "-flag")).status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("GET pr/capabilities fails safely when the handler throws", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const prCapabilities = async () => {
      throw new Error("gh exploded");
    };
    const handle = start(runsDir, { actions: { prCapabilities } });

    expect(await getCapabilities(handle)).toEqual({ status: 200, body: { canAdmin: false } });
  });

  test("the run list and detail routes never query capabilities", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    for (const path of ["/api/runs", `/api/runs/${RUN_ID}`]) {
      expect((await fetch(`${handle.url}${path}`)).status).toBe(200);
    }
    expect(calls).toEqual([]);
  });

  test("POST pr/merge forwards a boolean admin and omits it by default", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    for (const body of ['{"admin":true}', '{"admin":false}', "{}"]) {
      expect((await post(handle, MERGE, body)).status).toBe(200);
    }
    expect(calls.map(([name]) => name)).toEqual(["mergePr", "mergePr", "mergePr"]);
    expect(calls[0]![1]).toMatchObject({ runId: RUN_ID, admin: true });
    expect(calls[1]![1]).toMatchObject({ runId: RUN_ID, admin: false });
    expect(calls[2]![1]).not.toHaveProperty("admin");
  });

  test("POST pr/merge with admin answers 409 while a required check is pending", async () => {
    const { runsDir } = await initMergeableRun();
    const ghCalls: string[] = [];
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    const handle = start(runsDir, {
      actions: {
        mergePr: (options) =>
          executePrMergeRun({
            ...options,
            runner: {
              runGit: async () => ok("git@github.com:acme/app.git\n"),
              runGh: async (args) => {
                ghCalls.push(args.slice(0, 2).join(" "));
                if (args[1] === "view") {
                  const view = { number: 12, url: PR_URL, state: "OPEN", mergeCommit: null };
                  return ok(JSON.stringify(view));
                }
                return ok('[{"name":"lint","state":"QUEUED","bucket":"pending"}]');
              },
            },
          }),
      },
    });

    const res = await post(handle, MERGE, '{"admin":true}');

    expect(res.status).toBe(409);
    expect(Object.keys(res.body)).toEqual(["error"]);
    expect(res.body.error).toContain("required checks have not completed");
    expect(res.body.error).toContain("lint");
    expect(ghCalls).toContain("pr checks");
    expect(ghCalls).not.toContain("pr merge");
  });

  test("rejects unsupported or invalid fields with 400", async () => {
    const runsDir = tempDir();
    writeRun(runsDir);
    const calls: Array<[string, unknown]> = [];
    const handle = start(runsDir, { actions: recordingHandlers(calls) });

    for (const [path, body] of [
      [CREATE, '{"title":""}'],
      [CREATE, '{"body":"text"}'],
      [CREATE, '{"base":"main"}'],
      [MERGE, '{"method":"fast-forward"}'],
      [MERGE, '{"admin":"true"}'],
      [MERGE, '{"admin":1}'],
      [MERGE, '{"admin":null}'],
    ] as const) {
      const res = await post(handle, path, body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
      expect(res.body.error).toStartWith("Invalid request body");
    }
    expect(calls).toEqual([]);
  });

  test.each([CREATE, MERGE])(
    "POST %s answers 409 for state, lock and engine errors",
    async (path) => {
      const runsDir = tempDir();
      writeRun(runsDir);
      const engine = Promise.withResolvers<never>();
      const entered = Promise.withResolvers<void>();
      const block = () => {
        entered.resolve();
        return engine.promise;
      };
      const handle = start(runsDir, { actions: { createPr: block, mergePr: block } });

      const first = post(handle, path);
      await entered.promise;
      const conflict = await post(handle, path);
      expect(conflict.status).toBe(409);
      expect(conflict.body.error).toContain("Another action is in progress");
      engine.reject(new Error("gh exploded"));
      expect(await first).toEqual({ status: 409, body: { error: "gh exploded" } });

      writeRun(runsDir, { merged_at: "2026-03-02T00:00:00.000Z" });
      const merged = await post(handle, path);
      expect(merged.status).toBe(409);
      expect(merged.body.error).toContain("run is already merged");
    },
  );
});

async function git(repo: string, ...args: string[]): Promise<string> {
  const res = await runGit(args, repo);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** A completed run whose feature branch is one commit ahead of `main`. */
async function initMergeableRun(): Promise<{ runsDir: string; repo: string }> {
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

  const runsDir = tempDir();
  const runDir = writeRun(runsDir, { repo_root: repo });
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
  return { runsDir, repo };
}

async function getDiff(handle: UiServerHandle) {
  const res = await fetch(`${handle.url}/api/runs/${RUN_ID}/diff`);
  return { status: res.status, body: await res.json() };
}

describe("end-to-end merge with the real engine", () => {
  test.each([false, true])("merged diff survives branch deletion (squash: %p)", async (squash) => {
    const { runsDir, repo } = await initMergeableRun();
    const handle = start(runsDir);
    const base = await git(repo, "rev-parse", "main");
    const path = `/api/runs/${RUN_ID}/merge`;

    writeFileSync(join(repo, "README.md"), "uncommitted\n");
    const dirty = await post(handle, path, JSON.stringify({ squash }));
    expect(dirty.status).toBe(409);
    expect(dirty.body.error).toContain(`working tree at ${repo} is not clean`);
    await git(repo, "checkout", "README.md");

    const merged = await post(handle, path, JSON.stringify({ squash }));
    const head = await git(repo, "rev-parse", "main");
    expect(merged).toMatchObject({ status: 200, body: { squash, merge_commit: head } });
    expect(await git(repo, "branch", "--list", "feat/action")).toBe("");
    expect(readStateFile(join(runsDir, RUN_ID, "state.json"))).toMatchObject({
      merge_commit: head,
      merge_base: base,
    });

    const diff = await getDiff(handle);
    expect(diff.status).toBe(200);
    expect(diff.body.diffs[0].available).toBe(true);
    expect(diff.body.diffs[0].diff).toContain("+content of feature.txt");
    expect(diff.body.diffs[0].diff).not.toContain("content of README.md");
  });

  test("a legacy merged run without merge_commit has a clean empty diff", async () => {
    const { runsDir, repo } = await initMergeableRun();
    writeRun(runsDir, { repo_root: repo, merged_at: "2026-03-02T00:00:00.000Z" });
    await git(repo, "branch", "-D", "feat/action");

    const diff = await getDiff(start(runsDir));

    expect(diff.status).toBe(200);
    expect(diff.body.diffs).toHaveLength(1);
    expect(diff.body.diffs[0]).toMatchObject({ available: false, diff: "" });
  });
});

describe("plan", () => {
  /** A server whose `cwd` is a repository on `trunk`, with runs stored elsewhere. */
  async function startPlanServer(actions: Partial<UiActionHandlers>) {
    const { repo } = await initMergeableRun();
    await git(repo, "branch", "-m", "main", "trunk");
    const runsDir = tempDir();
    return { repo, runsDir, handle: start(runsDir, { cwd: repo, actions }) };
  }

  test("rejects a non-JSON Content-Type and invalid requests without creating a run", async () => {
    const calls: Array<[string, unknown]> = [];
    const { repo, runsDir, handle } = await startPlanServer(recordingHandlers(calls));
    const prompt = "Add dark mode";

    const valid = JSON.stringify({ prompt, repo });
    expect((await post(handle, "/api/runs/plan", valid, "text/plain")).status).toBe(415);
    expect((await post(handle, "/api/runs/plan", valid, null)).status).toBe(415);

    for (const body of [
      "{nope",
      "",
      JSON.stringify({ prompt: "  \n ", repo }),
      JSON.stringify({ prompt: 7, repo }),
      JSON.stringify({ prompt, repo, workspace: "all" }),
      JSON.stringify({ prompt, repo, thinking: "extreme" }),
      JSON.stringify({ prompt, repo, autoApprove: "true" }),
      JSON.stringify({ prompt, repo, autoApprove: null }),
      JSON.stringify({ prompt, repo, autoPr: "true" }),
      JSON.stringify({ prompt, repo, autoPr: null }),
      JSON.stringify({ prompt, repo, base: "no-such-branch" }),
    ]) {
      const res = await post(handle, "/api/runs/plan", body);
      expect({ body, status: res.status }).toEqual({ body, status: 400 });
      expect(typeof res.body.error).toBe("string");
    }
    expect(calls).toEqual([]);
    expect(readdirSync(runsDir)).toEqual([]);
  });

  test("requires an explicit repository instead of falling back to the server cwd", async () => {
    const calls: Array<[string, unknown]> = [];
    const { repo, runsDir, handle } = await startPlanServer(recordingHandlers(calls));
    const plain = tempDir();
    const missing = join(plain, "missing");
    const file = join(repo, "README.md");

    for (const [path, error] of [
      [undefined, "repo: Repository path is required"],
      ["", "repo: Repository path is required"],
      [" \t ", "repo: Repository path is required"],
      [missing, `Cannot read repository at ${missing}`],
      [file, `Repository path is not a directory: ${file}`],
      [plain, `Repository at ${plain} is not inside a git repository`],
    ] as const) {
      const body = JSON.stringify({ prompt: "Add dark mode", repo: path });
      const res = await post(handle, "/api/runs/plan", body);
      expect({ path, status: res.status }).toEqual({ path, status: 400 });
      expect(res.body.error).toContain(error);
    }
    expect(calls).toEqual([]);
    expect(readdirSync(runsDir)).toEqual([]);
  });

  test("answers 202 while planning is pending, then records failure", async () => {
    const engine = Promise.withResolvers<TasksFile>();
    const { repo, runsDir, handle } = await startPlanServer({ plan: () => engine.promise });

    const request = JSON.stringify({ prompt: "Add dark mode", repo });
    const res = await post(handle, "/api/runs/plan", request);
    const runId: string = res.body.run_id;
    expect(res).toEqual({
      status: 202,
      body: {
        ok: true,
        status: "planning",
        run_id: runId,
        repo,
        base_branch: "trunk",
        feature_branch: `feat/${runId}`,
      },
    });
    const statePath = join(runsDir, runId, "state.json");
    expect(readFileSync(join(runsDir, runId, "spec.md"), "utf-8")).toBe("Add dark mode\n");
    expect(readStateFile(statePath)).toMatchObject({ status: "planning", pid: process.pid });
    expect((await post(handle, `/api/runs/${runId}/abort`)).status).toBe(409);

    engine.reject(new Error("planner exploded"));
    await Bun.sleep(0);
    expect(readStateFile(statePath)).toMatchObject({
      status: "planning_failed",
      stage: "done",
      pid: null,
      planning_error: "planner exploded",
    });
    // The lock is released, so the next action reaches the status precondition.
    const merge = await post(handle, `/api/runs/${runId}/merge`);
    expect(merge.body.error).toContain('status is "planning_failed"');
  });

  test("approves the planned run when autoApprove is requested", async () => {
    const calls: Array<[string, unknown]> = [];
    const handlers = recordingHandlers(calls);
    const { repo, runsDir, handle } = await startPlanServer({
      ...handlers,
      plan: async (options) => {
        const statePath = join(options.runDir, "state.json");
        writeStateAtomic(statePath, {
          ...readStateFile(statePath),
          status: "awaiting_approval",
          pid: null,
        });
        return {} as TasksFile;
      },
    });

    const request = JSON.stringify({ prompt: "Ship it", repo, autoApprove: true });
    const res = await post(handle, "/api/runs/plan", request);
    expect(res).toMatchObject({ status: 202, body: { status: "planning" } });
    await Bun.sleep(0);
    expect(calls.map(([name]) => name)).toEqual(["approve"]);
    expect(calls[0]![1]).toMatchObject({
      runId: res.body.run_id,
      runsDir,
      cliOverrides: { autoApprove: true },
    });
  });

  test.each([true, false, undefined])(
    "persists autoPr %p on a run that awaits manual approval",
    async (autoPr) => {
      const calls: Array<[string, unknown]> = [];
      const { repo, runsDir, handle } = await startPlanServer(recordingHandlers(calls));

      const request = JSON.stringify({ prompt: "Ship it", repo, autoPr });
      const res = await post(handle, "/api/runs/plan", request);
      expect(res.status).toBe(202);
      await Bun.sleep(0);

      expect(readStateFile(join(runsDir, res.body.run_id, "state.json")).auto_pr).toBe(autoPr);
      expect(calls.map(([name]) => name)).toEqual(["plan"]);
      const { cliOverrides } = calls[0]![1] as Parameters<UiActionHandlers["plan"]>[0];
      expect(cliOverrides?.autoPr).toBe(autoPr);
      expect(Object.hasOwn(cliOverrides!, "autoPr")).toBe(autoPr !== undefined);
    },
  );

  test("accepts an explicit repo and base without changing the run list routes", async () => {
    const calls: Array<[string, unknown]> = [];
    const { handle } = await startPlanServer(recordingHandlers(calls));
    const { repo } = await initMergeableRun();

    const res = await post(
      handle,
      "/api/runs/plan",
      JSON.stringify({ prompt: "Add dark mode", repo, base: "feat/action", thinking: "low" }),
    );
    expect(res).toMatchObject({ status: 202, body: { repo, base_branch: "feat/action" } });
    expect(calls.map(([name]) => name)).toEqual(["plan"]);
    expect(calls[0]![1]).toMatchObject({ cliOverrides: { thinking: "low" } });

    const list = await fetch(`${handle.url}/api/runs`);
    expect(list.status).toBe(200);
    expect((await list.json()).runs).toHaveLength(1);
    const create = await fetch(`${handle.url}/api/runs`, { method: "POST" });
    expect([create.status, create.headers.get("allow")]).toEqual([405, "GET"]);
  });
});
