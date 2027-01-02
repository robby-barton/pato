import { afterEach, describe, expect, test } from "bun:test";
import * as React from "react";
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
  jumpToLatest,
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

/**
 * Runs the thread's hooks without a DOM, keeping state and refs between renders, which the static
 * renderer cannot do. Each render returns the element tree and then runs the due effects.
 */
function mountThread(props: ComponentProps<typeof DiscussionThread>) {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  type Effect = { deps?: unknown[]; cleanup?: unknown };
  const slots: unknown[] = [];
  const mounted: Effect[] = [];
  let index = 0;
  let effects: Array<() => void> = [];
  const slot = <T>(initial: () => T): [number, T] => {
    const at = index++;
    if (!(at in slots)) slots[at] = initial();
    return [at, slots[at] as T];
  };
  const recordEffect = (effect: () => unknown, deps: unknown[]) => {
    const [, state] = slot<Effect>(() => {
      const created: Effect = {};
      mounted.push(created);
      return created;
    });
    if (state.deps && deps.every((dep, i) => Object.is(dep, state.deps![i]))) return;
    state.deps = deps;
    effects.push(() => {
      if (typeof state.cleanup === "function") state.cleanup();
      state.cleanup = effect();
    });
  };
  const dispatcher = {
    useState(initial: unknown) {
      const [at, value] = slot(() => initial);
      const set = (next: unknown) => {
        slots[at] = typeof next === "function" ? next(slots[at]) : next;
      };
      return [value, set];
    },
    useRef: (initial: unknown) => slot(() => ({ current: initial }))[1],
    useEffect: recordEffect,
    useLayoutEffect: recordEffect,
  };
  return {
    render() {
      const outer = internals.H;
      internals.H = dispatcher;
      index = 0;
      const tree = DiscussionThread(props);
      internals.H = outer;
      for (const effect of effects) effect();
      effects = [];
      return tree;
    },
    unmount() {
      for (const { cleanup } of mounted) if (typeof cleanup === "function") cleanup();
    },
  };
}

const realFetch = globalThis.fetch;
const realRequestFrame = globalThis.requestAnimationFrame;
const realCancelFrame = globalThis.cancelAnimationFrame;
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.requestAnimationFrame = realRequestFrame;
  globalThis.cancelAnimationFrame = realCancelFrame;
});

/** Animation frames that run only when `next` is called. */
function stubFrames() {
  const pending = new Map<number, FrameRequestCallback>();
  let lastId = 0;
  globalThis.requestAnimationFrame = (callback) => {
    pending.set(++lastId, callback);
    return lastId;
  };
  globalThis.cancelAnimationFrame = (id) => {
    pending.delete(id);
  };
  return {
    pending,
    next() {
      const due = [...pending];
      pending.clear();
      for (const [, callback] of due) callback(0);
    },
  };
}

/** A scroller that has been scrolled up, away from the latest message. */
const scrolledUp = () => ({
  scrollHeight: 1000,
  clientHeight: 300,
  scrollTop: 120,
  style: { overflowY: "scroll" },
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

describe("jumpToLatest", () => {
  test("keeps the scroller unscrollable for a painted frame, then restores and re-pins it", () => {
    const frames = stubFrames();
    const element = scrolledUp();
    let settled = 0;
    jumpToLatest(element, () => settled++);
    expect([element.style.overflowY, element.scrollTop]).toEqual(["hidden", 1000]);

    frames.next();
    expect([element.style.overflowY, settled]).toEqual(["hidden", 0]);

    element.scrollHeight = 1400;
    element.scrollTop = 640;
    frames.next();
    expect([element.style.overflowY, element.scrollTop, settled]).toEqual(["scroll", 1400, 1]);
    expect(frames.pending.size).toBe(0);
  });

  test.each([0, 1])("can be canceled after %i frames, more than once", (elapsed) => {
    const frames = stubFrames();
    const element = scrolledUp();
    let settled = 0;
    const cancel = jumpToLatest(element, () => settled++);
    for (let frame = 0; frame < elapsed; frame++) frames.next();

    cancel();
    expect([element.style.overflowY, frames.pending.size]).toEqual(["scroll", 0]);
    element.style.overflowY = "auto";
    cancel();
    expect([element.style.overflowY, settled]).toEqual(["auto", 0]);
  });

  test("settles at once without animation frames", () => {
    globalThis.requestAnimationFrame = undefined as unknown as typeof requestAnimationFrame;
    const element = scrolledUp();
    let settled = 0;
    const cancel = jumpToLatest(element, () => settled++);
    expect([element.style.overflowY, element.scrollTop, settled]).toEqual(["scroll", 1000, 1]);
    cancel();
  });
});

describe("Jump to latest", () => {
  /** A mounted thread that the user has scrolled up in. */
  function scrolledThread() {
    const thread = mountThread(chatProps());
    const element = scrolledUp();
    const scroller = () =>
      findElements(thread.render(), "div").find((props) => props.onScroll !== undefined)!;
    (scroller().ref as { current: unknown }).current = element;
    const scrollTo = (scrollTop: number) => {
      element.scrollTop = scrollTop;
      (scroller().onScroll as (event: unknown) => void)({ currentTarget: element });
    };
    const jumpButton = () =>
      findElements(thread.render(), Button).find((props) =>
        renderToStaticMarkup(createElement("p", null, props.children)).includes("Jump to latest"),
      );
    const click = () => (jumpButton()!.onClick as () => void)();
    scrollTo(120);
    return { thread, element, scrollTo, jumpButton, click };
  }

  test("ignores stale scroll events until the momentum reset settles", () => {
    const frames = stubFrames();
    const { element, scrollTo, jumpButton, click } = scrolledThread();

    click();
    expect(jumpButton()).toBeUndefined();
    expect([element.style.overflowY, element.scrollTop]).toEqual(["hidden", 1000]);

    scrollTo(400);
    expect(jumpButton()).toBeUndefined();
    frames.next();
    scrollTo(450);
    expect(jumpButton()).toBeUndefined();
    frames.next();
    expect([element.style.overflowY, element.scrollTop]).toEqual(["scroll", 1000]);

    scrollTo(500);
    expect(jumpButton()).toBeDefined();
  });

  test("resumes unfollowing at once without animation frames", () => {
    globalThis.requestAnimationFrame = undefined as unknown as typeof requestAnimationFrame;
    const { scrollTo, jumpButton, click } = scrolledThread();

    click();
    expect(jumpButton()).toBeUndefined();
    scrollTo(500);
    expect(jumpButton()).toBeDefined();
  });

  test("cancels a pending jump on unmount", () => {
    const frames = stubFrames();
    const { thread, element, click } = scrolledThread();

    click();
    thread.unmount();
    expect([element.style.overflowY, frames.pending.size]).toEqual(["scroll", 0]);
  });
});
