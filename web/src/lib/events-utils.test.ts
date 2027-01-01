import { describe, expect, test } from "bun:test";
import { createUiJsonlParser } from "../../../src/ui/logs.ts";
import {
  buildEventsUrl,
  mergeLogAppended,
  mergeRunSummary,
  parseSseEventData,
} from "./events-utils.ts";
import type { SseLogAppendedEvent, UiLogEntry, UiRunSummary, UiTaskLogDetail } from "./types.ts";

function run(id: string, started_at: string, goal = id): UiRunSummary {
  return { id, started_at, goal } as UiRunSummary;
}

function entry(index: number, text: string, type = "message_end"): UiLogEntry {
  return { index, type, timestamp: null, text };
}

const texts = (log: UiTaskLogDetail) => log.entries.map((e) => [e.index, e.text]);

const LOG: UiTaskLogDetail = {
  filename: "t1.builder.2.jsonl",
  task: "t1",
  role: "builder",
  attempt: 2,
  format: "jsonl",
  size: 100,
  mtime: "2026-01-01T00:00:00.000Z",
  actual_model: "acme/model-x",
  model_status: "detected",
  entries: [entry(0, "one"), entry(1, "two")],
};
const OTHER: UiTaskLogDetail = { ...LOG, filename: "t1.reviewer.1.jsonl", role: "reviewer" };

function appended(partial: Partial<SseLogAppendedEvent>): SseLogAppendedEvent {
  return {
    run_id: "r1",
    filename: LOG.filename,
    task: "t1",
    role: "builder",
    attempt: 2,
    format: "jsonl",
    size: 150,
    // The server reports the offset it has read up to.
    offset: partial.size ?? 150,
    mtime: "2026-02-02T00:00:00.000Z",
    truncated: false,
    entries: [entry(2, "three")],
    ...partial,
  };
}

/** Merges into `[OTHER, LOG]` and returns the updated `LOG`, checking `OTHER` is untouched. */
function mergeInto(log: UiTaskLogDetail, event: SseLogAppendedEvent): UiTaskLogDetail {
  const [other, updated] = mergeLogAppended([OTHER, log], "t1", event);
  expect(other).toBe(OTHER);
  return updated!;
}

describe("buildEventsUrl", () => {
  test("builds a relative URL with an encoded run filter", () => {
    expect(buildEventsUrl()).toBe("/api/events");
    expect(buildEventsUrl("r/1")).toBe("/api/events?runId=r%2F1");
    expect(buildEventsUrl("a b")).toBe("/api/events?runId=a%20b");
  });

  test("adds an encoded discussion filter, alone or with a run", () => {
    expect(buildEventsUrl(undefined, "d&1")).toBe("/api/events?discussionId=d%261");
    expect(buildEventsUrl("r/1", "d 2")).toBe("/api/events?runId=r%2F1&discussionId=d%202");
  });
});

describe("parseSseEventData", () => {
  test("parses JSON and returns null for malformed frames", () => {
    expect(parseSseEventData<{ run_id: string }>('{"run_id":"r1"}')).toEqual({ run_id: "r1" });
    expect(parseSseEventData('{"run_id":')).toBeNull();
  });
});

describe("mergeRunSummary", () => {
  const runs = [run("c", "2026-03-01"), run("a", "2026-01-01")];
  const ids = (merged: UiRunSummary[]) => merged.map((r) => r.id);

  test("replaces an existing run in place", () => {
    const merged = mergeRunSummary(runs, run("a", "2026-01-01", "updated"));
    expect(merged.map((r) => [r.id, r.goal])).toEqual([
      ["c", "c"],
      ["a", "updated"],
    ]);
  });

  test("inserts new runs newest first, breaking ties by descending id", () => {
    expect(ids(mergeRunSummary(runs, run("b", "2026-02-01")))).toEqual(["c", "b", "a"]);
    expect(ids(mergeRunSummary(runs, run("d", "2026-04-01")))).toEqual(["d", "c", "a"]);
    expect(ids(mergeRunSummary(runs, run("b", "2026-03-01")))).toEqual(["c", "b", "a"]);
    expect(ids(mergeRunSummary(runs, run("e", "2026-03-01")))).toEqual(["e", "c", "a"]);
  });
});

describe("mergeLogAppended", () => {
  test("appends new entries with monotonic indexes and updates size and mtime", () => {
    const updated = mergeInto(LOG, appended({ entries: [entry(2, "three"), entry(3, "three")] }));
    expect(texts(updated)).toEqual([
      [0, "one"],
      [1, "two"],
      [2, "three"],
      [3, "three"],
    ]);
    expect(updated).toMatchObject({
      size: 150,
      mtime: "2026-02-02T00:00:00.000Z",
      actual_model: "acme/model-x",
    });
  });

  test("keeps a new line that repeats the previous one", () => {
    const updated = mergeInto(LOG, appended({ entries: [entry(2, "two")] }));
    expect(texts(updated)).toEqual([
      [0, "one"],
      [1, "two"],
      [2, "two"],
    ]);
  });

  test("ignores an event the fetch already covers by size", () => {
    for (const size of [80, 100]) {
      const logs = [LOG];
      expect(mergeLogAppended(logs, "t1", appended({ size }))).toBe(logs);
    }
  });

  test("strips the part of a chunk the fetch already covers", () => {
    const event = appended({ entries: [entry(0, "one"), entry(1, "two"), entry(2, "three")] });
    for (const offset of [40, event.size]) {
      expect(texts(mergeInto(LOG, { ...event, offset }))).toEqual([
        [0, "one"],
        [1, "two"],
        [2, "three"],
      ]);
    }
  });

  test("adds nothing twice when the fetch read past the event", () => {
    const updated = mergeInto(LOG, appended({ entries: [entry(0, "one")] }));
    expect(texts(updated)).toEqual(texts(LOG));
  });

  test("replaces a fetched partial entry with the completed output", () => {
    const delta = JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "Hel" },
    });
    const done = JSON.stringify({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "Hello" }] },
    });
    const stderr = JSON.stringify({ type: "stderr", text: "warn" });
    // What the fetch sees mid-stream, and what the server later tails.
    const fetch = createUiJsonlParser();
    const fetched = [stderr, delta].flatMap((line) => fetch.parseLine(line)).concat(fetch.flush());
    const tail = createUiJsonlParser();
    tail.parseLine(stderr);
    tail.parseLine(delta);

    const updated = mergeInto(
      { ...LOG, entries: fetched },
      appended({ entries: tail.parseLine(done) }),
    );
    expect(texts(updated)).toEqual([
      [0, "stderr: warn"],
      [1, "assistant: Hello"],
    ]);
  });

  test("resets the entries of a truncated log even though it shrank", () => {
    const event = appended({ truncated: true, size: 20, entries: [entry(0, "fresh")] });
    const updated = mergeInto(LOG, event);
    expect(texts(updated)).toEqual([[0, "fresh"]]);
    expect(updated.size).toBe(20);
  });

  test("creates a log for a newly appearing file", () => {
    const event = appended({
      filename: "t1.investigator.3.jsonl",
      role: "investigator",
      attempt: 3,
      size: 30,
      entries: [entry(5, "look"), entry(9, "found")],
    });
    const merged = mergeLogAppended([LOG], "t1", event);
    expect(merged[0]).toBe(LOG);
    expect(merged[1]).toEqual({
      filename: "t1.investigator.3.jsonl",
      task: "t1",
      role: "investigator",
      attempt: 3,
      format: "jsonl",
      size: 30,
      mtime: "2026-02-02T00:00:00.000Z",
      actual_model: null,
      model_status: "no_model_response",
      entries: [entry(0, "look"), entry(1, "found")],
    });
  });

  test("ignores events for other tasks and run-level logs", () => {
    const logs = [LOG];
    for (const task of ["t2", null]) {
      expect(mergeLogAppended(logs, "t1", appended({ task }))).toBe(logs);
    }
  });
});
