import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type StateFileInput, StateFileSchema } from "../src/schemas.ts";
import {
  buildRunNotificationPayload,
  classifyAttentionStatus,
  createRunTransitionTracker,
  startUiRunNotificationWatcher,
} from "../src/ui/events.ts";
import type { PushNotificationPayload, PushSender } from "../src/ui/push.ts";
import type { UiDisplayStatus, UiRunSummary } from "../src/ui/runs.ts";
import { type StartUiServerOptions, startUiServer, type UiServerHandle } from "../src/ui/server.ts";

const tempDirs: string[] = [];
const handles: UiServerHandle[] = [];
const stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  for (const handle of handles.splice(0)) handle.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pato-ui-push-server-"));
  tempDirs.push(dir);
  return dir;
}

/** Writes `state.json` atomically, as the runner does. */
function writeState(runsRoot: string, runId: string, state: Partial<StateFileInput>): void {
  const runDir = join(runsRoot, runId);
  mkdirSync(runDir, { recursive: true });
  const parsed = StateFileSchema.parse({
    run_id: runId,
    status: "running",
    pid: null,
    started_at: "2026-03-01T00:00:00.000Z",
    updated_at: "2026-03-02T00:00:00.000Z",
    repo_root: "/code/widgets",
    tasks: {},
    ...state,
  });
  writeFileSync(join(runDir, "state.json.tmp"), JSON.stringify(parsed));
  renameSync(join(runDir, "state.json.tmp"), join(runDir, "state.json"));
  writeFileSync(join(runDir, "spec.md"), `# Goal of ${runId}\n`);
}

/** Longer than the watcher's debounce, so earlier writes have been processed. */
const settle = () => Bun.sleep(150);

async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) await Bun.sleep(10);
  expect(done()).toBe(true);
}

/** Records every `fs.watch` handle and whether it was closed. */
function trackWatchers() {
  const open = new Set<object>();
  const watch = fs.watch;
  const spy = spyOn(fs, "watch").mockImplementation(((...args: Parameters<typeof watch>) => {
    const watcher = watch(...args);
    const close = watcher.close.bind(watcher);
    open.add(watcher);
    watcher.close = () => {
      open.delete(watcher);
      close();
    };
    return watcher;
  }) as typeof watch);
  stops.push(() => spy.mockRestore());
  return open;
}

function summary(display_status: UiDisplayStatus, overrides: Partial<UiRunSummary> = {}) {
  return {
    id: "run-1",
    short_id: "abc1234",
    goal: "Add dark mode",
    repo_label: "widgets",
    display_status,
    ...overrides,
  } as UiRunSummary;
}

describe("run transitions", () => {
  test("classifies only the statuses that need attention", () => {
    const expected: Record<UiDisplayStatus, string | null> = {
      planning: null,
      planning_failed: "failed",
      awaiting_approval: "awaiting_approval",
      running: null,
      completed: "ready_to_merge",
      partial_failure: "failed",
      aborted: null,
      merged: null,
    };
    for (const [status, attention] of Object.entries(expected)) {
      expect([status, classifyAttentionStatus(status as UiDisplayStatus)]).toEqual([
        status,
        attention,
      ]);
    }
  });

  test("builds the body, dedupe tag, and deep link", () => {
    const run = summary("completed", { id: "run #1/a" });
    expect(buildRunNotificationPayload(run, "ready_to_merge")).toEqual({
      title: "Run ready to merge",
      body: "widgets: Add dark mode",
      tag: "pato-run-run #1/a-ready_to_merge",
      url: "/#/runs/run%20%231%2Fa",
    });
    const bare = summary("partial_failure", { goal: "-", repo_label: "-" });
    expect(buildRunNotificationPayload(bare, "failed")).toMatchObject({
      title: "Run failed",
      body: "abc1234",
    });
    const long = summary("completed", { goal: "x".repeat(5000) });
    expect(buildRunNotificationPayload(long, "ready_to_merge").body.length).toBeLessThan(200);
  });

  test("notifies only on transitions into an attention status", () => {
    const tracker = createRunTransitionTracker();
    tracker.seed([summary("awaiting_approval")]);
    const titles = (statuses: UiDisplayStatus[]) =>
      statuses.map((status) => tracker.observe(summary(status))?.title ?? null);

    expect(
      titles([
        "awaiting_approval",
        "running",
        "completed",
        "completed",
        "merged",
        "partial_failure",
        "planning_failed",
        "planning",
        "awaiting_approval",
      ]),
    ).toEqual([
      null,
      null,
      "Run ready to merge",
      null,
      null,
      "Run failed",
      null,
      null,
      "Plan ready for review",
    ]);

    tracker.remove("run-1");
    expect(titles(["awaiting_approval"])).toEqual(["Plan ready for review"]);
  });
});

describe("startUiRunNotificationWatcher", () => {
  test("seeds existing runs, then reports live transitions once", async () => {
    const runsRoot = tempDir();
    writeState(runsRoot, "old-plan", { status: "awaiting_approval" });
    writeState(runsRoot, "old-done", { status: "completed" });
    writeState(runsRoot, "live", { status: "running" });
    const watchers = trackWatchers();
    const sent: PushNotificationPayload[] = [];
    const shutdown = new AbortController();
    startUiRunNotificationWatcher(runsRoot, (payload) => sent.push(payload), {
      debounceMs: 10,
      signal: shutdown.signal,
    });

    // Rewrites that keep the status must stay silent.
    writeState(runsRoot, "old-plan", {
      status: "awaiting_approval",
      updated_at: "2026-03-03T00:00:00.000Z",
    });
    await settle();
    expect(sent).toEqual([]);

    writeState(runsRoot, "live", { status: "completed" });
    await waitFor(() => sent.length === 1);
    expect(sent[0]).toEqual({
      title: "Run ready to merge",
      body: "widgets: Goal of live",
      tag: "pato-run-live-ready_to_merge",
      url: "/#/runs/live",
    });

    writeState(runsRoot, "live", { status: "completed", updated_at: "2026-03-04T00:00:00.000Z" });
    await settle();
    writeState(runsRoot, "live", { status: "completed", merged_at: "2026-03-05T00:00:00.000Z" });
    await settle();
    expect(sent).toHaveLength(1);

    // A run created after startup is a transition too.
    writeState(runsRoot, "fresh", { status: "planning_failed" });
    await waitFor(() => sent.length === 2);
    expect(sent[1]!.tag).toBe("pato-run-fresh-failed");

    shutdown.abort();
    expect(watchers.size).toBe(0);
  });

  test("survives a rejecting callback", async () => {
    const runsRoot = tempDir();
    writeState(runsRoot, "live", { status: "running" });
    const errors = spyOn(console, "error").mockImplementation(() => {});
    stops.push(() => errors.mockRestore());
    stops.push(
      startUiRunNotificationWatcher(
        runsRoot,
        async () => {
          throw new Error("boom");
        },
        { debounceMs: 10 },
      ),
    );

    writeState(runsRoot, "live", { status: "partial_failure" });

    await waitFor(() => errors.mock.calls.length === 1);
    expect(errors.mock.calls[0]![0]).toContain("boom");
  });
});

const ENDPOINT = "https://push.example.com/send/phone";
const SUBSCRIPTION = { endpoint: ENDPOINT, keys: { p256dh: "public", auth: "secret" } };

function setup(options: StartUiServerOptions = {}) {
  const dir = tempDir();
  const runsDir = tempDir();
  const sent: Array<{ endpoint: string; payload: PushNotificationPayload }> = [];
  const failures = new Map<string, number>();
  const sendNotification: PushSender = async ({ endpoint }, payload) => {
    const statusCode = failures.get(endpoint);
    if (statusCode) throw Object.assign(new Error("rejected"), { statusCode });
    sent.push({ endpoint, payload: JSON.parse(payload) });
  };
  const push = {
    vapidPath: join(dir, "push-vapid.json"),
    subscriptionsPath: join(dir, "push-subscriptions.json"),
    sendNotification,
    warn: () => {},
  };
  const start = () => {
    const handle = startUiServer({ port: 0, host: "127.0.0.1", runsDir, push, ...options });
    handles.push(handle);
    return handle;
  };
  return { runsDir, push, sent, failures, start };
}

async function post(
  handle: UiServerHandle,
  action: string,
  body: unknown,
  headers: Record<string, string> = { "Content-Type": "application/json" },
) {
  const res = await fetch(`${handle.url}/api/push/${action}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe("push API routes", () => {
  test("returns the persisted public key", async () => {
    const handle = setup().start();
    const first = await (await fetch(`${handle.url}/api/push/public-key`)).json();

    expect(first).toEqual({ enabled: true, publicKey: expect.any(String) });
    expect(await (await fetch(`${handle.url}/api/push/public-key`)).json()).toEqual(first);
  });

  test("rejects wrong media types, invalid bodies, and wrong methods", async () => {
    const handle = setup().start();

    for (const action of ["subscribe", "unsubscribe", "test"]) {
      const res = await post(handle, action, SUBSCRIPTION, { "Content-Type": "text/plain" });
      expect([action, res.status]).toEqual([action, 415]);
    }
    for (const [action, body] of [
      ["subscribe", { endpoint: ENDPOINT }],
      ["unsubscribe", {}],
      ["test", { endpoint: 7 }],
    ] as const) {
      const res = await post(handle, action, body);
      expect([action, res.status]).toEqual([action, 400]);
      expect(typeof res.body.error).toBe("string");
    }
    expect((await fetch(`${handle.url}/api/push/subscribe`)).status).toBe(405);
    const key = await fetch(`${handle.url}/api/push/public-key`, { method: "POST" });
    expect(key.status).toBe(405);
    expect((await post(handle, "unknown", {})).status).toBe(404);
  });

  test("subscribes with the user agent and unsubscribes", async () => {
    const { push, start } = setup();
    const handle = start();
    const headers = { "Content-Type": "application/json", "User-Agent": "TestPhone/1.0" };

    const created = await post(handle, "subscribe", SUBSCRIPTION, headers);
    expect(created).toEqual({ status: 201, body: { ok: true, subscribed: true } });
    expect((await post(handle, "subscribe", SUBSCRIPTION, headers)).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(push.subscriptionsPath, "utf-8"))).toEqual([
      { ...SUBSCRIPTION, createdAt: expect.any(String), userAgent: "TestPhone/1.0" },
    ]);

    for (const removed of [true, false]) {
      const res = await post(handle, "unsubscribe", { endpoint: ENDPOINT });
      expect(res).toEqual({ status: 200, body: { ok: true, removed } });
    }
  });

  test("sends test notifications and prunes expired subscriptions", async () => {
    const { sent, failures, start } = setup();
    const handle = start();
    const other = { ...SUBSCRIPTION, endpoint: "https://push.example.com/send/laptop" };
    await post(handle, "subscribe", SUBSCRIPTION);
    await post(handle, "subscribe", other);

    const targeted = await post(handle, "test", { endpoint: other.endpoint });
    expect(targeted).toEqual({ status: 200, body: { sent: 1, failed: 0, pruned: 0 } });
    expect(sent).toEqual([
      {
        endpoint: other.endpoint,
        payload: {
          title: "Pato notifications enabled",
          body: "Test notification from pato ui",
          url: "/#/",
          tag: "pato-test",
        },
      },
    ]);

    failures.set(ENDPOINT, 410);
    expect((await post(handle, "test", {})).body).toEqual({ sent: 1, failed: 1, pruned: 1 });
    expect((await post(handle, "test", {})).body).toEqual({ sent: 1, failed: 0, pruned: 0 });
  });

  test("watches runs only while subscriptions exist", async () => {
    const { runsDir, sent, failures, start } = setup();
    writeState(runsDir, "live", { status: "running" });
    const watchers = trackWatchers();
    const handle = start();
    expect(watchers.size).toBe(0);

    await post(handle, "subscribe", SUBSCRIPTION);
    expect(watchers.size).toBe(2);
    writeState(runsDir, "live", { status: "awaiting_approval" });
    await waitFor(() => sent.length === 1);
    expect(sent[0]!.payload.tag).toBe("pato-run-live-awaiting_approval");

    await post(handle, "unsubscribe", { endpoint: ENDPOINT });
    expect(watchers.size).toBe(0);

    // A delivery that prunes the last subscription stops the watcher as well.
    await post(handle, "subscribe", SUBSCRIPTION);
    failures.set(ENDPOINT, 404);
    writeState(runsDir, "live", { status: "partial_failure" });
    await waitFor(() => watchers.size === 0);
  });

  test("watches from startup for stored subscriptions until the server stops", async () => {
    const { runsDir, sent, start } = setup();
    await post(start(), "subscribe", SUBSCRIPTION);
    for (const handle of handles.splice(0)) handle.stop();
    writeState(runsDir, "old", { status: "completed" });
    writeState(runsDir, "live", { status: "running" });

    const watchers = trackWatchers();
    const handle = start();
    expect(watchers.size).toBe(3);
    writeState(runsDir, "live", { status: "completed" });
    await waitFor(() => sent.length > 0);
    await settle();
    expect(sent.map(({ payload }) => payload.tag)).toEqual(["pato-run-live-ready_to_merge"]);

    handle.stop();
    expect(watchers.size).toBe(0);
  });
});

describe("PWA static headers", () => {
  test("serves the service worker, manifest, and icons with explicit types", async () => {
    const staticDir = tempDir();
    mkdirSync(join(staticDir, "icons"));
    writeFileSync(join(staticDir, "index.html"), "<!doctype html>");
    writeFileSync(join(staticDir, "sw.js"), "self.addEventListener('push', () => {});");
    writeFileSync(join(staticDir, "manifest.webmanifest"), '{"name":"Pato"}');
    writeFileSync(join(staticDir, "icons", "icon-192.png"), "png");
    const handle = setup({ staticDir }).start();
    const headers = async (path: string) => {
      const res = await fetch(`${handle.url}${path}`);
      expect([path, res.status]).toEqual([path, 200]);
      return [res.headers.get("content-type"), res.headers.get("cache-control")];
    };

    expect(await headers("/sw.js")).toEqual(["application/javascript; charset=utf-8", "no-cache"]);
    expect(await headers("/manifest.webmanifest")).toEqual([
      "application/manifest+json; charset=utf-8",
      null,
    ]);
    expect(await headers("/icons/icon-192.png")).toEqual(["image/png", null]);
    expect((await fetch(`${handle.url}/icons/missing.png`)).status).toBe(404);
  });
});
