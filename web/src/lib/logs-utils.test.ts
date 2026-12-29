import { describe, expect, test } from "bun:test";
import { createJsonlFormatter } from "../../../src/engine/logs-format.ts";
import {
  classifyLogEntry,
  extractLogAttempts,
  extractLogRoles,
  extractReviewVerdicts,
  filterTaskLogs,
} from "./logs-utils.ts";
import type { LogRole, TaskState, UiLogEntry, UiTaskLogDetail } from "./types.ts";

/** Entries exactly as the API builds them: real formatter output tagged with the event type. */
function formatted(...events: Array<Record<string, unknown>>): UiLogEntry[] {
  const formatter = createJsonlFormatter({ color: false });
  const tagged = events.flatMap((event) =>
    formatter.formatLine(JSON.stringify(event)).map((text) => ({ type: String(event.type), text })),
  );
  tagged.push(...formatter.flush().map((text) => ({ type: "partial", text })));
  return tagged.map((entry, index) => ({ index, timestamp: null, ...entry }));
}

const classify = (...events: Array<Record<string, unknown>>) =>
  formatted(...events).map(classifyLogEntry);

const says = (text: string) => ({
  type: "message_end",
  timestamp: "2026-01-02T03:04:05Z",
  message: { role: "assistant", content: [{ type: "text", text }] },
});

function log(role: LogRole, attempt: number | null, entries: UiLogEntry[] = []): UiTaskLogDetail {
  return {
    filename: `t1.${role}.${attempt}.jsonl`,
    task: "t1",
    role,
    attempt,
    format: "jsonl",
    size: 1,
    mtime: "2026-01-01T00:00:00Z",
    actual_model: null,
    model_status: "no_model_response",
    entries,
  };
}

function taskState(partial: Partial<TaskState>): TaskState {
  return {
    status: "merged",
    attempts: 2,
    investigated: false,
    worktree: null,
    commit_sha: null,
    last_error: null,
    skip_review: false,
    ...partial,
  };
}

describe("classifyLogEntry", () => {
  test("splits tool calls into tool name and argument summary", () => {
    const [entry] = classify({
      type: "tool_execution_start",
      timestamp: "2026-01-02T03:04:05Z",
      toolName: "bash",
      args: { command: "bun test web" },
    });
    expect(entry).toMatchObject({
      kind: "tool_call",
      toolName: "bash",
      summary: "bun test web",
      detail: null,
    });
  });

  test("recognizes tool calls drained by a later event", () => {
    const [entry] = classify(
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }],
        },
      },
      { type: "turn_end" },
    );
    expect(entry).toMatchObject({
      type: "turn_end",
      kind: "tool_call",
      toolName: "read",
      summary: "a.ts",
    });
  });

  test("keeps failed tool output as detail", () => {
    const [entry] = classify({
      type: "tool_execution_end",
      toolName: "edit",
      isError: true,
      result: "no match\nsecond line",
    });
    expect(entry).toMatchObject({
      kind: "tool_error",
      toolName: "edit",
      summary: "tool edit failed",
      detail: "no match\nsecond line",
    });
  });

  test("labels assistant, partial, stderr, error, pato, and session entries", () => {
    const entries = classify(
      { type: "session" },
      says("First line\n  indented second"),
      { type: "stderr", text: "warn: low disk" },
      { type: "error", message: "boom" },
      { type: "pato_aborted" },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "half" } },
    );
    expect(entries.map(({ kind, summary, detail }) => [kind, summary, detail])).toEqual([
      ["session", "session started", null],
      ["assistant", "First line", "  indented second"],
      ["stderr", "warn: low disk", null],
      ["error", "boom", null],
      ["pato", "run aborted; agent terminated", null],
      ["partial", "half", null],
    ]);
  });

  test("leaves plain text lines unparsed", () => {
    const entry = classifyLogEntry({
      index: 7,
      type: "text",
      timestamp: null,
      text: "error: from a gate",
    });
    expect(entry).toMatchObject({ index: 7, kind: "text", summary: "error: from a gate" });
  });

  test("falls back to text for unexpected shapes without throwing", () => {
    for (const bad of [null, {}, { type: 3, text: 4 }, { type: "mystery", text: "???" }]) {
      expect(classifyLogEntry(bad as unknown as UiLogEntry).kind).toBe("text");
    }
  });
});

describe("task log filtering", () => {
  const logs = [log("builder", 2), log("reviewer", 2), log("builder", 1), log("planner", null)];

  test("lists the roles and attempts present", () => {
    expect(extractLogRoles(logs)).toEqual(["builder", "reviewer", "planner"]);
    expect(extractLogAttempts(logs)).toEqual([1, 2]);
  });

  test("filters by role, attempt, both, or neither", () => {
    const names = (filter: Parameters<typeof filterTaskLogs>[1]) =>
      filterTaskLogs(logs, filter).map((l) => `${l.role}.${l.attempt}`);
    expect(names({ role: "builder" })).toEqual(["builder.2", "builder.1"]);
    expect(names({ attempt: 2 })).toEqual(["builder.2", "reviewer.2"]);
    expect(names({ role: "builder", attempt: 1 })).toEqual(["builder.1"]);
    expect(names({})).toHaveLength(4);
  });
});

describe("extractReviewVerdicts", () => {
  const fenced = 'Done.\n```json\n{\n  "approved": false,\n  "issues": ["missing test"]\n}\n```';
  const reviewerLogs = [
    log("builder", 1, formatted(says('{"approved": true, "issues": ["builder noise"]}'))),
    log("reviewer", 1, formatted(says(fenced))),
    log("reviewer", 2, formatted(says('{"approved": true, "issues": []}'), says("Bye."))),
  ];

  test("prefers review_history over logs", () => {
    const state = taskState({
      review_history: [{ attempt: 3, ref: "abc", approved: false, issues: ["from state"] }],
    });
    expect(extractReviewVerdicts(state, reviewerLogs)).toEqual([
      { attempt: 3, approved: false, issues: ["from state"], source: "state" },
    ]);
  });

  test("reads fenced and raw JSON from reviewer logs only", () => {
    expect(extractReviewVerdicts(taskState({}), reviewerLogs)).toEqual([
      { attempt: 1, approved: false, issues: ["missing test"], source: "log" },
      { attempt: 2, approved: true, issues: [], source: "log" },
    ]);
  });

  test("returns nothing for invalid JSON or wrong shapes", () => {
    const bad = [
      "{not json",
      '{"approved": "yes", "issues": []}',
      '{"approved": true, "issues": [1]}',
      "null",
    ].map((text, i) => log("reviewer", i + 1, formatted(says(text))));
    expect(extractReviewVerdicts(null, bad)).toEqual([]);
  });
});
