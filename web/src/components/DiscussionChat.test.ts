import { afterEach, describe, expect, test } from "bun:test";
import {
  type ComponentProps,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { applyDiscussionStreamEvent, EMPTY_STREAMING_TURN } from "../lib/discussions-utils.ts";
import type { Discussion, DiscussionToolCall, UiSseEvent } from "../lib/types.ts";
import {
  DiscussionChat,
  DiscussionComposer,
  DiscussionThread,
  DiscussionTranscript,
  isNearBottom,
  isSendKey,
  MessageBubble,
  ToolCallsBadge,
  watchDiscussion,
} from "./DiscussionChat.tsx";
import { Button } from "./ui/button.tsx";

const READS: DiscussionToolCall[] = [
  { name: "read", status: "done", summary: "read src/ui/server.ts" },
  { name: "read", status: "error", summary: "read src/ui/events.ts" },
];

function discussion(partial: Partial<Discussion> = {}): Discussion {
  return {
    id: "d1",
    title: "SSE questions",
    scope: "repo",
    repoPath: "/work/app",
    piSessionPath: "/state/d1.pi.jsonl",
    status: "idle",
    messages: [
      { id: "m1", role: "user", content: "First question", createdAt: "2026-01-01" },
      { id: "m2", role: "assistant", content: "**First** answer", createdAt: "2026-01-02" },
      { id: "m3", role: "user", content: "Second question", createdAt: "2026-01-03" },
    ],
    spawnedRunIds: [],
    createdAt: "2026-01-01",
    updatedAt: "2026-01-03",
    ...partial,
  };
}

const chatProps = (partial?: Partial<Discussion>) => ({
  discussion: discussion(partial),
  subscribe: () => () => {},
});

const renderChat = (partial?: Partial<Discussion>) =>
  renderToStaticMarkup(createElement(DiscussionChat, chatProps(partial)));

/** The opening tag and label of the button reading `label`. */
function button(html: string, label: string): string | undefined {
  return html.match(/<button\b.*?<\/button>/g)?.find((tag) => tag.endsWith(`${label}</button>`));
}

type AnyProps = Record<string, unknown> & { children?: ReactNode };

function findElements(node: ReactNode, type: unknown): AnyProps[] {
  if (Array.isArray(node)) return node.flatMap((child) => findElements(child, type));
  if (!isValidElement<AnyProps>(node)) return [];
  const own = node.type === type ? [node.props] : [];
  return [...own, ...findElements(node.props.children, type)];
}

/** The element tree of a rendered thread, so that its real handlers can be invoked. */
function threadTree(props: ComponentProps<typeof DiscussionThread>): ReactElement {
  let tree: ReactElement | undefined;
  renderToStaticMarkup(
    createElement(() => {
      tree = DiscussionThread(props);
      return tree;
    }),
  );
  return tree!;
}

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(body: unknown): Array<[url: string, method: string, body: unknown]> {
  const requests: Array<[string, string, unknown]> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    requests.push([url, init?.method ?? "GET", init?.body]);
    return Response.json(body);
  }) as unknown as typeof fetch;
  return requests;
}

describe("MessageBubble", () => {
  const render = (role: "user" | "assistant", toolCalls?: DiscussionToolCall[]) =>
    renderToStaticMarkup(
      createElement(MessageBubble, {
        message: { role, content: "**bold**\nnext <b>", toolCalls },
      }),
    );

  test("renders a user message as plain wrapped text", () => {
    const html = render("user");
    expect(html).toContain("**bold**\nnext &lt;b&gt;</p>");
    expect(html).toContain("whitespace-pre-wrap");
    expect(html).not.toContain("<strong>");
  });

  test("renders an assistant message as Markdown, with tool calls above it", () => {
    const html = render("assistant", READS);
    expect(html).toContain("<strong>bold</strong>");
    expect(html.indexOf("<details")).toBeGreaterThan(-1);
    expect(html.indexOf("<details")).toBeLessThan(html.indexOf("<strong>"));
    expect(render("assistant", [])).not.toContain("<details");
  });
});

describe("ToolCallsBadge", () => {
  test("collapses to a summary and lists each call with its status", () => {
    const html = renderToStaticMarkup(
      createElement(ToolCallsBadge, {
        toolCalls: [...READS, { name: "grep", status: "done", summary: 'grep "SSE"' }],
      }),
    );
    expect(html).toMatch(/^<details(?![^>]*\bopen\b)/);
    expect(html).toMatch(/<summary[^>]*>3 tool calls<\/summary>/);
    const items = [...html.matchAll(/aria-label="(\w+)".*?<code[^>]*>([^<]*)<\/code>/g)];
    expect(items.map((match) => [match[1], match[2]])).toEqual([
      ["done", "read src/ui/server.ts"],
      ["error", "read src/ui/events.ts"],
      ["done", "grep &quot;SSE&quot;"],
    ]);
  });

  test("labels reads as files", () => {
    const html = renderToStaticMarkup(createElement(ToolCallsBadge, { toolCalls: READS }));
    expect(html).toContain("Read 2 files</summary>");
  });
});

describe("live turn", () => {
  test("renders streamed deltas and tool calls from subscribed events until the turn ends", () => {
    let listener: (event: UiSseEvent) => void = () => {};
    let unsubscribed = false;
    let state = {
      discussion: discussion({ status: "running" }),
      streaming: EMPTY_STREAMING_TURN,
    };
    const stop = watchDiscussion(
      "d1",
      (next) => {
        listener = next;
        return () => {
          unsubscribed = true;
        };
      },
      (event) => {
        state = applyDiscussionStreamEvent(state, event);
      },
    );
    const render = () => renderToStaticMarkup(createElement(DiscussionTranscript, state));

    listener({ type: "discussion.delta", data: { discussionId: "d1", delta: "Streamed " } });
    listener({ type: "discussion.delta", data: { discussionId: "d1", delta: "*reply*" } });
    listener({
      type: "discussion.tool",
      data: {
        discussionId: "d1",
        toolCallId: "c1",
        tool: { name: "grep", status: "running", summary: "grep live" },
      },
    });

    expect(render()).toContain("Streamed <em>reply</em>");
    expect(render()).toContain("Running grep live…</summary>");
    expect(render()).toContain('role="status"');

    listener({
      type: "discussion.updated",
      data: { discussionId: "d1", discussion: discussion() },
    });
    expect(render()).not.toContain("Streamed");
    expect(render()).not.toContain('role="status"');

    stop();
    expect(unsubscribed).toBe(true);
  });

  test("re-fetches the discussion when the stream (re)connects", async () => {
    const fetched = discussion({ title: "Fetched" });
    const requests = stubFetch(fetched);
    let listener: (event: UiSseEvent) => void = () => {};
    const received = new Promise<UiSseEvent>((resolve) => {
      watchDiscussion(
        "d1",
        (next) => {
          listener = next;
          return () => {};
        },
        resolve,
      );
    });

    listener({ type: "connected", data: { run_id: null, timestamp: "2026-01-04" } });

    expect(await received).toEqual({
      type: "discussion.updated",
      data: { discussionId: "d1", discussion: fetched },
    });
    expect(requests.map(([url]) => url)).toEqual(["/api/discussions/d1"]);
  });

  test("shows the empty state only before the first turn", () => {
    expect(renderChat({ messages: [] })).toContain("Ask a question to start the chat.");
    const custom = renderToStaticMarkup(
      createElement(DiscussionChat, {
        ...chatProps({ messages: [] }),
        emptyState: "Nothing yet",
        headerSlot: "Header here",
      }),
    );
    expect(custom).toContain("Nothing yet");
    expect(custom).toContain("Header here");
    expect(renderChat({ messages: [], status: "running" })).not.toContain("Ask a question to");
  });
});

describe("DiscussionChat controls", () => {
  test("swaps Send for Stop while a turn runs, and Stop aborts it", () => {
    const idle = renderChat();
    expect(button(idle, "Send")).toBeDefined();
    expect(button(idle, "Stop")).toBeUndefined();

    const running = renderChat({ status: "running" });
    expect(button(running, "Stop")).toBeDefined();
    expect(button(running, "Send")).toBeUndefined();

    const requests = stubFetch({ ok: true, aborted: true });
    const tree = threadTree(chatProps({ status: "running" }));
    const [composer] = findElements(tree, DiscussionComposer);
    (composer!.onStop as () => void)();
    expect(requests.map(([url, method]) => [url, method])).toEqual([
      ["/api/discussions/d1/abort", "POST"],
    ]);
  });

  test("shows a failed turn's error with a Retry that resends the last user message", () => {
    expect(renderChat()).not.toContain('role="alert"');
    const failed = { status: "error", lastError: "Pi exited with code 2" } as const;
    const html = renderChat(failed);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Pi exited with code 2</p>");
    expect(button(html, "Retry")).not.toContain('disabled=""');

    const requests = stubFetch({ ok: true });
    const retry = findElements(threadTree(chatProps(failed)), Button).at(-1)!;
    (retry.onClick as () => void)();
    expect(requests).toEqual([
      ["/api/discussions/d1/messages", "POST", JSON.stringify({ content: "Second question" })],
    ]);
  });
});

describe("DiscussionComposer", () => {
  const render = (props: Partial<ComponentProps<typeof DiscussionComposer>> = {}) =>
    renderToStaticMarkup(createElement(DiscussionComposer, { onSend: () => {}, ...props }));

  test("uses a 16px textarea on every pointer type", () => {
    const classes = /<textarea[^>]*class="([^"]*)"/.exec(render())?.[1]?.split(" ") ?? [];
    expect(classes).toContain("text-base");
    expect(classes.filter((name) => name.endsWith(":text-sm"))).toEqual([]);
  });

  test("disables sending blank or in-flight prompts", () => {
    for (const props of [{}, { defaultValue: " \n " }, { defaultValue: "hi", disabled: true }]) {
      expect(button(render(props), "Send")).toContain('disabled=""');
    }
    expect(button(render({ defaultValue: "hi" }), "Send")).not.toContain('disabled=""');
  });

  test("sends on a plain desktop Enter only", () => {
    const key = (overrides = {}, isComposing = false) => ({
      key: "Enter",
      shiftKey: false,
      nativeEvent: { isComposing },
      ...overrides,
    });
    expect(isSendKey(key(), true)).toBe(true);
    expect(isSendKey(key(), false)).toBe(false);
    expect(isSendKey(key({ shiftKey: true }), true)).toBe(false);
    expect(isSendKey(key({}, true), true)).toBe(false);
    expect(isSendKey(key({ key: "a" }), true)).toBe(false);
  });
});

describe("isNearBottom", () => {
  test("follows only within 64px of the end", () => {
    const at = (scrollTop: number) =>
      isNearBottom({ scrollHeight: 1000, clientHeight: 300, scrollTop });
    expect([at(700), at(636), at(635), at(0)]).toEqual([true, true, false, false]);
  });
});
