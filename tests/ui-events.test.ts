import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeRunHash } from "../src/engine/run-id.ts";
import { StateFileSchema } from "../src/schemas.ts";
import {
  createUiEventHub,
  createUiEventsResponse,
  type DiscussionSseEventName,
  type UiEventHub,
  type UiEventsOptions,
} from "../src/ui/events.ts";
import { getUiTaskLogs, type UiLogEntry } from "../src/ui/logs.ts";
import { listUiRuns, UiApiError, type UiRunSummary } from "../src/ui/runs.ts";
import { startUiServer, type UiServerHandle } from "../src/ui/server.ts";

const RUN_ID = "20260301-000000-events-run";
const OTHER_ID = "20260101-000000-other-run";
const LOG = "t1.builder.2.jsonl";

const tempDirs: string[] = [];
const handles: UiServerHandle[] = [];
const clients: AbortController[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) client.abort();
  for (const handle of handles.splice(0)) handle.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pato-ui-events-"));
  tempDirs.push(dir);
  return dir;
}

function start(runsDir: string): UiServerHandle {
  // Keeps a developer's real push subscriptions from adding notification watchers.
  const pushDir = tempDir();
  const push = {
    vapidPath: join(pushDir, "push-vapid.json"),
    subscriptionsPath: join(pushDir, "push-subscriptions.json"),
  };
  const handle = startUiServer({ port: 0, host: "127.0.0.1", runsDir, push });
  handles.push(handle);
  return handle;
}

function stateJson(runId: string, status = "awaiting_approval"): string {
  return JSON.stringify(
    StateFileSchema.parse({
      run_id: runId,
      status,
      pid: null,
      started_at: "2026-03-01T00:00:00.000Z",
      updated_at: "2026-03-02T00:00:00.000Z",
      tasks: {},
    }),
  );
}

function writeRun(runsRoot: string, runId: string): string {
  const runDir = join(runsRoot, runId);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  writeFileSync(join(runDir, "state.json"), stateJson(runId));
  writeFileSync(
    join(runDir, "tasks.json"),
    JSON.stringify({
      run_id: runId,
      base_branch: "main",
      feature_branch: "feat/x",
      tasks: [{ id: "t1", title: "t1", instructions: "Do t1" }],
    }),
  );
  return runDir;
}

function assistantLine(text: string): string {
  const message = { role: "assistant", content: [{ type: "text", text }] };
  return `${JSON.stringify({ type: "message_end", timestamp: 1_772_000_000_000, message })}\n`;
}

/** Union of the payload fields of every event type. */
interface SseData {
  run_id: string | null;
  timestamp: string;
  run: UiRunSummary;
  entries: UiLogEntry[];
  offset: number;
  truncated: boolean;
}

interface SseEvent {
  event: string;
  data: SseData;
}

/** Reads SSE frames; heartbeat comments are reported as `ping` events. */
function sseReader(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const seen: SseEvent[] = [];
  let buffer = "";

  const next = async (): Promise<SseEvent | null> => {
    while (!buffer.includes("\n\n")) {
      const { done, value } = await reader.read();
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    const match = /^event: (.+)\ndata: (.+)$/.exec(frame);
    const event = match
      ? { event: match[1]!, data: JSON.parse(match[2]!) }
      : { event: frame === ": ping" ? "ping" : "invalid", data: {} as SseData };
    seen.push(event);
    return event;
  };

  /** The next event with this name, skipping others. */
  const until = async (name: string): Promise<SseData> => {
    for (let event = await next(); event; event = await next()) {
      if (event.event === name) return event.data;
    }
    throw new Error(`Stream ended before "${name}"`);
  };

  return { next, until, seen };
}

async function connect(handle: UiServerHandle, query = "") {
  const client = new AbortController();
  clients.push(client);
  const res = await fetch(`${handle.url}/api/events${query}`, { signal: client.signal });
  return { res, client, ...sseReader(res.body!) };
}

/** Longer than the stream's debounce, so earlier writes have been processed. */
const settle = () => Bun.sleep(150);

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
  return { open, restore: () => spy.mockRestore() };
}

describe("GET /api/events", () => {
  test("sends SSE headers and a connected event, and disables the idle timeout", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot, RUN_ID);
    const handle = start(runsRoot);
    const timeout = spyOn(handle.server, "timeout");
    const shortId = computeRunHash(RUN_ID).slice(0, 7);

    for (const [query, runId] of [
      ["", null],
      [`?runId=${RUN_ID}`, RUN_ID],
      [`?runId=${shortId}`, RUN_ID],
      ["?runId=not-yet-created", "not-yet-created"],
    ] as const) {
      const { res, next } = await connect(handle, query);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toStartWith("text/event-stream");
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(res.headers.get("x-accel-buffering")).toBe("no");
      const first = await next();
      expect(first?.event).toBe("connected");
      expect(first?.data.run_id).toBe(runId);
      expect(Number.isNaN(Date.parse(first!.data.timestamp))).toBe(false);
    }
    expect(timeout.mock.calls.map((call) => call[1])).toEqual([0, 0, 0, 0]);
  });

  test("rejects invalid run IDs with a 400 JSON error", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot, RUN_ID);
    const handle = start(runsRoot);

    for (const runId of ["", "..%2Fescape", "a%2Fb", "-flag", "has%20space", "_x", "abc"]) {
      const res = await fetch(`${handle.url}/api/events?runId=${runId}`);
      expect([runId, res.status]).toEqual([runId, 400]);
      expect(typeof ((await res.json()) as { error: string }).error).toBe("string");
    }
  });

  test("reports modified and atomically replaced state.json files", async () => {
    const runsRoot = tempDir();
    const runDir = writeRun(runsRoot, RUN_ID);
    writeRun(runsRoot, OTHER_ID);
    const handle = start(runsRoot);
    const global = await connect(handle);
    const single = await connect(handle, `?runId=${RUN_ID}`);
    await global.until("connected");
    await single.until("connected");
    const statePath = join(runDir, "state.json");

    for (const status of ["running", "completed", "aborted"]) {
      if (status === "running") {
        writeFileSync(statePath, stateJson(RUN_ID, status));
      } else {
        writeFileSync(`${statePath}.tmp`, stateJson(RUN_ID, status));
        renameSync(`${statePath}.tmp`, statePath);
      }
      for (const stream of [global, single]) {
        // A non-atomic write may be observed more than once.
        let data = await stream.until("run_updated");
        while (data.run.status !== status) data = await stream.until("run_updated");
        expect(data.run_id).toBe(RUN_ID);
        expect(data.run).toEqual(listUiRuns(runsRoot).find((run) => run.id === RUN_ID)!);
      }
      expect((await global.until("runs_changed")).run_id).toBe(RUN_ID);
    }
    expect(single.seen.map((e) => e.event)).not.toContain("runs_changed");
  });

  test("reports added and removed runs on the global stream", async () => {
    const runsRoot = tempDir();
    const handle = start(runsRoot);
    const stream = await connect(handle);
    await stream.until("connected");

    writeRun(runsRoot, OTHER_ID);
    expect((await stream.until("runs_changed")).run_id).toBe(OTHER_ID);
    await settle();
    rmSync(join(runsRoot, OTHER_ID), { recursive: true });
    expect((await stream.until("runs_changed")).run_id).toBe(OTHER_ID);
  });

  test("emits each appended log entry once it is complete, and resets on truncation", async () => {
    const runsRoot = tempDir();
    const runDir = writeRun(runsRoot, RUN_ID);
    const logPath = join(runDir, "logs", LOG);
    writeFileSync(logPath, assistantLine("already there"));
    const handle = start(runsRoot);
    const stream = await connect(handle, `?runId=${RUN_ID}`);
    await stream.until("connected");

    const line = assistantLine("héllo in two chunks");
    // Split inside the two-byte "é".
    const bytes = Buffer.from(line);
    const split = bytes.indexOf(Buffer.from("é")) + 1;
    appendFileSync(logPath, bytes.subarray(0, split));
    await settle();
    appendFileSync(logPath, bytes.subarray(split));

    const appended = await stream.until("log_appended");
    const [fetched] = getUiTaskLogs(runsRoot, RUN_ID, "t1").logs;
    expect(appended).toMatchObject({
      run_id: RUN_ID,
      filename: LOG,
      task: "t1",
      role: "builder",
      attempt: 2,
      format: "jsonl",
      size: fetched!.size,
      offset: fetched!.size,
      mtime: fetched!.mtime,
      truncated: false,
    });
    expect(appended.entries).toEqual(fetched!.entries.slice(1));
    expect(appended.entries[0]!.text).toContain("héllo in two chunks");

    writeFileSync(logPath, "");
    await settle();
    appendFileSync(logPath, assistantLine("fresh"));
    const reset = await stream.until("log_appended");
    expect(reset.truncated).toBe(true);
    expect(reset.offset).toBe(Buffer.byteLength(assistantLine("fresh")));
    expect(reset.entries).toEqual(getUiTaskLogs(runsRoot, RUN_ID, "t1").logs[0]!.entries);

    appendFileSync(logPath, assistantLine("after reset"));
    const later = await stream.until("log_appended");
    expect(later.truncated).toBe(false);
    expect(later.entries).toHaveLength(1);
    expect(stream.seen.filter((e) => e.event === "log_appended")).toHaveLength(3);
  });

  test("picks up a runs directory and logs that appear after connecting", async () => {
    const runsRoot = join(tempDir(), "runs");
    const handle = start(runsRoot);
    const global = await connect(handle);
    const single = await connect(handle, `?runId=${RUN_ID}`);
    await global.until("connected");
    await single.until("connected");

    mkdirSync(runsRoot);
    await settle();
    const runDir = join(runsRoot, RUN_ID);
    mkdirSync(runDir);
    expect((await global.until("runs_changed")).run_id).toBe(RUN_ID);
    await settle();
    writeFileSync(join(runDir, "state.json"), stateJson(RUN_ID));
    expect((await global.until("run_updated")).run_id).toBe(RUN_ID);
    expect((await single.until("run_updated")).run_id).toBe(RUN_ID);
    mkdirSync(join(runDir, "logs"));
    await settle();
    writeFileSync(join(runDir, "logs", LOG), assistantLine("first ever"));
    const appended = await single.until("log_appended");
    expect(appended.entries[0]!.text).toContain("first ever");
    expect(global.seen.map((e) => e.event)).not.toContain("log_appended");
  });

  test("closes every watcher when the client aborts", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot, RUN_ID);
    const watchers = trackWatchers();
    try {
      const handle = start(runsRoot);
      const stream = await connect(handle, `?runId=${RUN_ID}`);
      await stream.until("connected");
      // Runs directory, run directory, and logs directory.
      expect(watchers.open.size).toBe(3);

      stream.client.abort();
      await settle();
      expect(watchers.open.size).toBe(0);
    } finally {
      watchers.restore();
    }
  });

  test("ends streams and closes every watcher when the server stops", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot, RUN_ID);
    const watchers = trackWatchers();
    try {
      const handle = start(runsRoot);
      const stream = await connect(handle);
      await stream.until("connected");
      expect(watchers.open.size).toBe(2);

      handle.stop();
      expect(watchers.open.size).toBe(0);
    } finally {
      watchers.restore();
    }
  });
});

describe("createUiEventsResponse", () => {
  test("sends heartbeats and ends on abort", async () => {
    const shutdown = new AbortController();
    const res = createUiEventsResponse(join(tempDir(), "missing", "runs"), undefined, {
      heartbeatMs: 10,
      signal: shutdown.signal,
    });
    const stream = sseReader(res.body!);

    await stream.until("connected");
    expect((await stream.next())?.event).toBe("ping");
    shutdown.abort();
    while (await stream.next()) {}
  });
});

/** A hub that counts the listeners still subscribed. */
function trackHub() {
  const inner = createUiEventHub();
  let active = 0;
  const hub: UiEventHub = {
    emit: inner.emit,
    subscribe(listener) {
      active++;
      const unsubscribe = inner.subscribe(listener);
      return () => {
        active--;
        unsubscribe();
      };
    },
  };
  return { hub, active: () => active };
}

describe("discussion events", () => {
  const EVENTS: DiscussionSseEventName[] = [
    "discussion.updated",
    "discussion.delta",
    "discussion.tool",
    "discussion.done",
    "discussion.error",
  ];

  function open(runsRoot: string, runId: string | undefined, options: UiEventsOptions) {
    const shutdown = new AbortController();
    clients.push(shutdown);
    const res = createUiEventsResponse(runsRoot, runId, { ...options, signal: shutdown.signal });
    return { res, shutdown, ...sseReader(res.body!) };
  }

  /** Ends the stream and returns everything it received after `connected`. */
  async function drain(stream: ReturnType<typeof open>) {
    stream.shutdown.abort();
    while (await stream.next()) {}
    return stream.seen.slice(1).map((e) => ({ event: e.event, data: e.data as unknown }));
  }

  test("delivers emitted events to connected clients as SSE frames", async () => {
    const hub = createUiEventHub();
    const runsRoot = tempDir();
    const responses = [1, 2].map(() => createUiEventsResponse(runsRoot, undefined, { hub }));
    const payload = { discussionId: "disc-a", delta: "line one\nline two" };

    for (const res of responses) {
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toStartWith("event: connected\n");
      hub.emit("discussion.delta", payload);
      expect(decoder.decode((await reader.read()).value)).toBe(
        `event: discussion.delta\ndata: ${JSON.stringify(payload)}\n\n`,
      );
      await reader.cancel();
    }
  });

  test("filters by discussionId, then by runId, and otherwise forwards everything", async () => {
    const runsRoot = tempDir();
    writeRun(runsRoot, RUN_ID);
    const hub = createUiEventHub();
    const shortId = computeRunHash(RUN_ID).slice(0, 7);

    const all = open(runsRoot, undefined, { hub });
    const byRun = open(runsRoot, shortId, { hub });
    const byDiscussion = open(runsRoot, undefined, { hub, discussionId: "disc-b" });
    // `discussionId` takes precedence over the run.
    const byBoth = open(runsRoot, RUN_ID, { hub, discussionId: "disc-b" });

    const payloads = [
      { discussionId: "disc-a", runId: RUN_ID, seq: 1 },
      { discussionId: "disc-b", runId: OTHER_ID, seq: 2 },
      { discussionId: "disc-c", seq: 3 },
    ];
    const emitted = EVENTS.flatMap((event) => payloads.map((data) => ({ event, data })));
    for (const { event, data } of emitted) hub.emit(event, data);

    const only = (discussionId: string) =>
      emitted.filter((e) => e.data.discussionId === discussionId);
    expect(await drain(all)).toEqual(emitted);
    expect(await drain(byRun)).toEqual(only("disc-a"));
    expect(await drain(byDiscussion)).toEqual(only("disc-b"));
    expect(await drain(byBoth)).toEqual(only("disc-b"));
  });

  test("rejects unsafe discussion IDs", () => {
    const { hub, active } = trackHub();
    for (const discussionId of ["", "..", "../x", "a/b", "a\\b", "-flag", "a\nb", "a\u0000b"]) {
      let error: unknown;
      try {
        createUiEventsResponse(tempDir(), undefined, { hub, discussionId });
      } catch (err) {
        error = err;
      }
      expect(error).toBeInstanceOf(UiApiError);
      expect(error).toMatchObject({ status: 400, code: "INVALID_ID" });
    }
    expect(active()).toBe(0);
  });

  test("unsubscribes on cancel and abort without disturbing other streams", async () => {
    const runsRoot = tempDir();
    const { hub, active } = trackHub();
    const cancelled = createUiEventsResponse(runsRoot, undefined, { hub });
    const aborted = open(runsRoot, undefined, { hub });
    const remaining = open(runsRoot, undefined, { hub });
    expect(active()).toBe(3);

    await cancelled.body!.cancel();
    expect(active()).toBe(2);
    aborted.shutdown.abort();
    expect(active()).toBe(1);

    hub.emit("discussion.done", { discussionId: "disc-a" });
    expect(await drain(aborted)).toEqual([]);
    expect(await drain(remaining)).toEqual([
      { event: "discussion.done", data: { discussionId: "disc-a" } },
    ]);
    expect(active()).toBe(0);
  });

  test("keeps delivering when a listener throws, and allows emitting with none", () => {
    const hub = createUiEventHub();
    expect(() => hub.emit("discussion.updated", { discussionId: "nobody" })).not.toThrow();

    const received: string[] = [];
    const unsubscribeThrowing = hub.subscribe(() => {
      throw new TypeError("Controller is already closed");
    });
    const unsubscribe = hub.subscribe((_event, data) => received.push(data.discussionId));
    hub.emit("discussion.error", { discussionId: "first" });
    unsubscribe();
    unsubscribeThrowing();
    hub.emit("discussion.error", { discussionId: "second" });
    expect(received).toEqual(["first"]);
  });
});
