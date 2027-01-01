/** Pure helpers for the discussion views: live turn state, list updates, and labels. */
import type { Discussion, DiscussionToolCall, UiSseEvent } from "./types.ts";

/** What the running turn has streamed so far; none of it is persisted yet. */
export interface StreamingTurnState {
  text: string;
  /** In the order the calls started. */
  toolCalls: Array<DiscussionToolCall & { toolCallId: string }>;
  error: string | null;
}

export const EMPTY_STREAMING_TURN: StreamingTurnState = { text: "", toolCalls: [], error: null };

export interface DiscussionStreamState {
  discussion: Discussion;
  streaming: StreamingTurnState;
}

/** Applies one SSE event; returns `state` itself when the event does not change it. */
export function applyDiscussionStreamEvent(
  state: DiscussionStreamState,
  event: UiSseEvent,
): DiscussionStreamState {
  const { discussion, streaming } = state;
  switch (event.type) {
    case "discussion.updated": {
      if (event.data.discussionId !== discussion.id) return state;
      const updated = event.data.discussion;
      // A finished turn's reply is in `messages`, so keeping the streamed copy would repeat it.
      return {
        discussion: updated,
        streaming: updated.status === "running" ? streaming : EMPTY_STREAMING_TURN,
      };
    }
    case "discussion.delta":
      if (event.data.discussionId !== discussion.id) return state;
      return { discussion, streaming: { ...streaming, text: streaming.text + event.data.delta } };
    case "discussion.tool": {
      if (event.data.discussionId !== discussion.id) return state;
      const { toolCallId, tool } = event.data;
      const call = { ...tool, toolCallId };
      const known = streaming.toolCalls.some((entry) => entry.toolCallId === toolCallId);
      const toolCalls = known
        ? streaming.toolCalls.map((entry) => (entry.toolCallId === toolCallId ? call : entry))
        : [...streaming.toolCalls, call];
      return { discussion, streaming: { ...streaming, toolCalls } };
    }
    case "discussion.error":
      if (event.data.discussionId !== discussion.id) return state;
      return { discussion, streaming: { ...streaming, error: event.data.error } };
    default:
      // Including `discussion.done`: the `discussion.updated` that follows carries the reply.
      return state;
  }
}

/** Upserts a discussion by ID, keeping the API's most-recently-updated-first order. */
export function mergeDiscussionListItem(
  discussions: Discussion[],
  updated: Discussion,
): Discussion[] {
  return [...discussions.filter((discussion) => discussion.id !== updated.id), updated].sort(
    (a, b) => b.updatedAt.localeCompare(a.updatedAt),
  );
}

/** The collapsed label of a turn's tool calls; empty when there are none. */
export function formatToolBadgeSummary(toolCalls: readonly DiscussionToolCall[]): string {
  const running = toolCalls.filter((call) => call.status === "running").at(-1);
  if (running) return `Running ${running.summary}…`;
  const count = toolCalls.length;
  if (count === 0) return "";
  if (toolCalls.every((call) => call.name === "read")) {
    return `Read ${count} ${count === 1 ? "file" : "files"}`;
  }
  return `${count} tool ${count === 1 ? "call" : "calls"}`;
}

export function repoNameFromPath(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

/** A copy-pasteable `pato replan` command with the feedback single-quoted for the shell. */
export function buildReplanCliCommand(runRef: string, feedback: string): string {
  return `pato replan ${runRef} '${feedback.replaceAll("'", "'\\''")}'`;
}
