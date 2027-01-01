import { describe, expect, test } from "bun:test";
import {
  applyDiscussionStreamEvent,
  buildReplanCliCommand,
  type DiscussionStreamState,
  EMPTY_STREAMING_TURN,
  formatToolBadgeSummary,
  mergeDiscussionListItem,
  repoNameFromPath,
} from "./discussions-utils.ts";
import type { Discussion, DiscussionToolCall, UiSseEvent } from "./types.ts";

function discussion(id: string, partial: Partial<Discussion> = {}): Discussion {
  return {
    id,
    title: `Title ${id}`,
    scope: "repo",
    repoPath: "/work/app",
    piSessionPath: `/state/${id}.pi.jsonl`,
    status: "running",
    messages: [{ id: "m1", role: "user", content: "Why?", createdAt: "2026-01-01" }],
    spawnedRunIds: [],
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    ...partial,
  };
}

function tool(
  name: string,
  status: DiscussionToolCall["status"] = "done",
  summary = `${name} src`,
): DiscussionToolCall {
  return { name, status, summary };
}

const initial: DiscussionStreamState = {
  discussion: discussion("d1"),
  streaming: EMPTY_STREAMING_TURN,
};

const delta = (text: string, discussionId = "d1"): UiSseEvent => ({
  type: "discussion.delta",
  data: { discussionId, delta: text },
});
const toolEvent = (
  toolCallId: string,
  call: DiscussionToolCall,
  discussionId = "d1",
): UiSseEvent => ({
  type: "discussion.tool",
  data: { discussionId, toolCallId, tool: call },
});
const errorEvent = (discussionId = "d1"): UiSseEvent => ({
  type: "discussion.error",
  data: { discussionId, error: "Pi exited with code 2" },
});
const updated = (next: Discussion): UiSseEvent => ({
  type: "discussion.updated",
  data: { discussionId: next.id, discussion: next },
});

const apply = (events: UiSseEvent[], state = initial) =>
  events.reduce(applyDiscussionStreamEvent, state);

describe("applyDiscussionStreamEvent", () => {
  test("appends deltas in arrival order without touching the discussion", () => {
    const state = apply([delta("Hel"), delta("lo "), delta("there")]);

    expect(state.streaming).toEqual({ text: "Hello there", toolCalls: [], error: null });
    expect(state.discussion).toBe(initial.discussion);
    expect(EMPTY_STREAMING_TURN).toEqual({ text: "", toolCalls: [], error: null });
  });

  test("upserts tool calls by ID, keeping their first position", () => {
    const state = apply([
      toolEvent("call-b", tool("read", "running", "read b.ts")),
      toolEvent("call-a", tool("grep", "running", 'grep "SSE"')),
      toolEvent("call-b", tool("read", "done", "read b.ts")),
    ]);

    expect(state.streaming.toolCalls).toEqual([
      { toolCallId: "call-b", name: "read", status: "done", summary: "read b.ts" },
      { toolCallId: "call-a", name: "grep", status: "running", summary: 'grep "SSE"' },
    ]);
  });

  test("ignores other discussions and unrelated events", () => {
    const state = apply([delta("mine")]);
    for (const event of [
      delta("theirs", "d2"),
      toolEvent("x", tool("ls"), "d2"),
      errorEvent("d2"),
      updated(discussion("d2", { status: "idle" })),
      { type: "runs_changed", data: { run_id: null } },
      { type: "discussion.done", data: { discussionId: "d1", aborted: false } },
    ] satisfies UiSseEvent[]) {
      expect(applyDiscussionStreamEvent(state, event)).toBe(state);
    }
  });

  test("records the error and keeps what already streamed", () => {
    const state = apply([delta("partial"), errorEvent()]);

    expect(state.streaming).toEqual({
      text: "partial",
      toolCalls: [],
      error: "Pi exited with code 2",
    });
  });

  test("keeps the stream through a running update, such as a rename", () => {
    const streamed = apply([delta("partial")]);
    const renamed = discussion("d1", { title: "Renamed" });

    const state = applyDiscussionStreamEvent(streamed, updated(renamed));

    expect(state.discussion).toBe(renamed);
    expect(state.streaming).toBe(streamed.streaming);
  });

  test("clears the stream once the turn is no longer running", () => {
    for (const status of ["idle", "error"] as const) {
      const persisted = discussion("d1", {
        status,
        messages: [
          ...initial.discussion.messages,
          { id: "m2", role: "assistant", content: "Because", createdAt: "2026-01-02" },
        ],
      });

      const state = apply([
        delta("Because"),
        toolEvent("a", tool("read")),
        errorEvent(),
        updated(persisted),
      ]);

      expect(state.discussion).toBe(persisted);
      expect(state.streaming).toBe(EMPTY_STREAMING_TURN);
    }
  });
});

describe("mergeDiscussionListItem", () => {
  const list = [
    discussion("c", { updatedAt: "2026-03-01" }),
    discussion("a", { updatedAt: "2026-01-01" }),
  ];
  const titles = (items: Discussion[]) => items.map((item) => [item.id, item.title]);

  test("moves an updated discussion to its new position", () => {
    const next = discussion("a", { title: "Newer", updatedAt: "2026-04-01" });

    expect(titles(mergeDiscussionListItem(list, next))).toEqual([
      ["a", "Newer"],
      ["c", "Title c"],
    ]);
    expect(list).toHaveLength(2);
  });

  test("inserts a new discussion by update time", () => {
    const merged = mergeDiscussionListItem(list, discussion("b", { updatedAt: "2026-02-01" }));

    expect(merged.map((item) => item.id)).toEqual(["c", "b", "a"]);
  });
});

describe("formatToolBadgeSummary", () => {
  test("counts homogeneous reads", () => {
    expect(formatToolBadgeSummary([tool("read")])).toBe("Read 1 file");
    expect(
      formatToolBadgeSummary([tool("read"), tool("read"), tool("read", "error"), tool("read")]),
    ).toBe("Read 4 files");
  });

  test("counts mixed and non-read calls generically", () => {
    expect(formatToolBadgeSummary([tool("read"), tool("grep"), tool("ls")])).toBe("3 tool calls");
    expect(formatToolBadgeSummary([tool("grep")])).toBe("1 tool call");
    expect(formatToolBadgeSummary([])).toBe("");
  });

  test("shows the latest running call", () => {
    expect(
      formatToolBadgeSummary([
        tool("read", "running", "read first.ts"),
        tool("grep", "running", 'grep "SSE"'),
        tool("read", "done", "read last.ts"),
      ]),
    ).toBe('Running grep "SSE"…');
  });
});

describe("repoNameFromPath", () => {
  test("returns the last path segment", () => {
    expect(repoNameFromPath("/home/dev/src/zeta")).toBe("zeta");
    expect(repoNameFromPath("/work/app/")).toBe("app");
    expect(repoNameFromPath("/")).toBe("/");
  });
});

describe("buildReplanCliCommand", () => {
  test("single-quotes the feedback", () => {
    expect(buildReplanCliCommand("7ee25a7", "Split the API work")).toBe(
      "pato replan 7ee25a7 'Split the API work'",
    );
  });

  test("keeps shell metacharacters literal when run by a shell", () => {
    const feedback = "Don't use $HOME, `whoami`, or $(id);\n\"quotes\" \\ 'x'";
    const command = buildReplanCliCommand("r1", feedback);

    const shell = Bun.spawnSync(["sh", "-c", `pato() { printf '%s' "$3"; }; ${command}`]);

    expect(shell.stdout.toString()).toBe(feedback);
  });
});
