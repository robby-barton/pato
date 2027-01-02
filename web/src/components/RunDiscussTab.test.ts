import { afterEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Discussion, UiRunDetail, UiSseEvent } from "../lib/types.ts";
import type { DiscussionSynthesisState } from "../lib/use-discussion-synthesis.ts";
import type { SubscribeEvents } from "../lib/use-event-stream.ts";
import { DiscussionChat, DiscussionComposer } from "./DiscussionChat.tsx";
import { NewPlanDialog } from "./NewPlanDialog.tsx";
import { RevisePlanDialog } from "./RevisePlanDialog.tsx";
import { RunControlRoom } from "./RunControlRoom.tsx";
import {
  QUICK_START_PROMPTS,
  RunDiscussEmptyState,
  RunDiscussTab,
  RunDiscussToolbar,
} from "./RunDiscussTab.tsx";
import { Button } from "./ui/button.tsx";
import { TabsContent, TabsTrigger } from "./ui/tabs.tsx";

const RUN_ID = "20261229-185609-discuss-run";

function detail(status: UiRunDetail["state"]["status"] = "awaiting_approval"): UiRunDetail {
  return {
    id: RUN_ID,
    short_id: "k3x9",
    goal: "Discuss the run",
    display_status: status,
    state: {
      run_id: RUN_ID,
      status,
      stage: "awaiting_approval",
      error: null,
      e2e_gates: { status: "pending", results: [] },
      pid: null,
      started_at: "2026-12-29T18:56:09Z",
      updated_at: "2026-12-29T19:00:00Z",
      merged_at: null,
      merge_commit: null,
      tasks: {},
    },
    tasks_file: null,
  };
}

function thread(id: string, partial: Partial<Discussion> = {}): Discussion {
  return {
    id,
    title: `Thread ${id}`,
    scope: "run",
    runId: RUN_ID,
    repoPath: `/work/${id}-repo`,
    piSessionPath: `/state/${id}.jsonl`,
    status: "idle",
    messages: [{ id: `${id}-m1`, role: "user", content: "Why?", createdAt: "2026-01-01" }],
    spawnedRunIds: [],
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
    ...partial,
  };
}

// The API lists the most recently updated first; IDs sort the other way round.
const NEWEST = thread("d1", { updatedAt: "2026-01-09" });
const OLDER = thread("d2", { updatedAt: "2026-01-02" });

type AnyProps = Record<string, unknown> & { children?: ReactNode };

/** Depth-first search of an unrendered element tree. */
function findElements(node: ReactNode, type: unknown): AnyProps[] {
  if (Array.isArray(node)) return node.flatMap((child) => findElements(child, type));
  if (!isValidElement<AnyProps>(node)) return [];
  const own = node.type === type ? [node.props] : [];
  return [...own, ...findElements(node.props.children, type)];
}

const find = (node: ReactNode, type: unknown) => findElements(node, type)[0];

/**
 * Runs a component's hooks without a DOM, which the static renderer cannot do: it skips effects.
 * Each `render` returns the element tree and then runs due effects.
 */
function mount<P>(component: (props: P) => ReactNode, props: P) {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots: unknown[] = [];
  let index = 0;
  let effects: Array<() => void> = [];
  const slot = <T>(initial: () => T): [number, T] => {
    const at = index++;
    if (!(at in slots)) slots[at] = initial();
    return [at, slots[at] as T];
  };
  type Effect = { deps?: unknown[]; cleanup?: unknown };
  const dispatcher = {
    useState(initial: unknown) {
      const [at, value] = slot(() => initial);
      const set = (next: unknown) => {
        slots[at] = typeof next === "function" ? next(slots[at]) : next;
      };
      return [value, set];
    },
    useRef: (initial: unknown) => slot(() => ({ current: initial }))[1],
    useCallback: (callback: unknown) => slot(() => callback)[1],
    useEffect(effect: () => unknown, deps: unknown[]) {
      const [, state] = slot<Effect>(() => ({}));
      if (state.deps && deps.every((dep, i) => Object.is(dep, state.deps![i]))) return;
      state.deps = deps;
      effects.push(() => {
        if (typeof state.cleanup === "function") state.cleanup();
        state.cleanup = effect();
      });
    },
  };
  return () => {
    const outer = internals.H;
    internals.H = dispatcher;
    index = 0;
    const tree = component(props);
    internals.H = outer;
    for (const effect of effects) effect();
    effects = [];
    return tree;
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

type Request = [method: string, url: string, body?: unknown];

/** Answers each request with `reply`'s response, and collects the requests. */
function serve(reply: (method: string, url: string) => unknown): Request[] {
  const requests: Request[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push(init?.body ? [method, url, JSON.parse(String(init.body))] : [method, url]);
    const body = reply(method, url);
    return body instanceof Response ? body : Response.json(body);
  }) as unknown as typeof fetch;
  return requests;
}

interface SynthesisRequest {
  url: string;
  accept: string | null;
  body: unknown;
  signal: AbortSignal;
  send: (event: string, data: unknown) => Promise<void>;
}

/** Leaves each synthesis stream open for the test to write to; aborting it errors the read. */
function stubSynthesis(): SynthesisRequest[] {
  const requests: SynthesisRequest[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const signal = init.signal!;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    signal.addEventListener("abort", () => controller.error(signal.reason));
    requests.push({
      url,
      accept: new Headers(init.headers).get("Accept"),
      body: JSON.parse(String(init.body)),
      signal,
      async send(event, data) {
        const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        controller.enqueue(new TextEncoder().encode(frame));
        await settle();
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }) as unknown as typeof fetch;
  return requests;
}

/** A mounted tab whose threads are loaded, with a way to emit stream events to it. */
async function mountTab(threads: Discussion[], run = detail(), posted: unknown = null) {
  const requests = serve((method) => (method === "GET" ? { discussions: threads } : posted));
  const listeners: Array<(event: UiSseEvent) => void> = [];
  const subscribe: SubscribeEvents = (listener) => {
    listeners.push(listener);
    return () => {};
  };
  const render = mount(RunDiscussTab, { detail: run, subscribe });
  render();
  await settle();
  const emit = (event: UiSseEvent) => {
    for (const listener of listeners) listener(event);
  };
  return { render, requests, emit };
}

const toolbar = (tree: ReactNode) => find(tree, RunDiscussToolbar);
const chatId = (tree: ReactNode) =>
  (find(tree, DiscussionChat)?.discussion as Discussion | undefined)?.id;
const call = (props: AnyProps | undefined, name: string, ...args: unknown[]) =>
  (props![name] as (...args: unknown[]) => unknown)(...args);

describe("RunDiscussTab threads", () => {
  test("fetches the run's threads and opens the most recent one", async () => {
    const { render, requests } = await mountTab([NEWEST, OLDER]);
    const tree = render();

    expect(requests).toEqual([["GET", `/api/discussions?runId=${RUN_ID}&scope=run`]]);
    expect(chatId(tree)).toBe("d1");
    expect(find(tree, RunDiscussEmptyState)).toBeUndefined();

    call(toolbar(tree), "onSelect", "d2");
    expect(chatId(render())).toBe("d2");
  });

  test("merges this run's updates without switching away from the open thread", async () => {
    const { render, emit } = await mountTab([NEWEST, OLDER]);
    const updated = (discussion: Discussion): UiSseEvent => ({
      type: "discussion.updated",
      data: { discussionId: discussion.id, runId: discussion.runId, discussion },
    });

    emit(updated(thread("d3", { runId: "another-run", updatedAt: "2026-02-01" })));
    emit(updated({ ...OLDER, title: "Renamed", updatedAt: "2026-02-02" }));
    const tree = render();

    expect((toolbar(tree)!.discussions as Discussion[]).map((d) => d.title)).toEqual([
      "Renamed",
      "Thread d1",
    ]);
    expect(chatId(tree)).toBe("d1");
  });

  test("re-fetches when the stream reconnects", async () => {
    const { render, requests, emit } = await mountTab([NEWEST]);

    emit({ type: "connected", data: { run_id: RUN_ID, timestamp: "2026-01-04" } });
    render();

    expect(requests).toHaveLength(2);
  });

  test("offers a retry when the threads fail to load", async () => {
    serve(() => Response.json({ error: "disk on fire" }, { status: 500 }));
    const render = mount(RunDiscussTab, { detail: detail(), subscribe: () => () => {} });
    render();
    await settle();
    const tree = render();

    expect(renderToStaticMarkup(tree)).toContain("disk on fire");
    const requests = serve(() => ({ discussions: [NEWEST] }));
    call(find(tree, Button), "onClick");
    render();
    await settle();
    expect(requests).toHaveLength(1);
    expect(chatId(render())).toBe("d1");
  });
});

describe("RunDiscussTab loading", () => {
  test("says that chats are loading, then why they failed to load", async () => {
    serve(() => Response.json({ error: "Store is unreadable" }, { status: 500 }));
    const props = { detail: detail(), subscribe: () => () => {} };
    expect(renderToStaticMarkup(createElement(RunDiscussTab, props))).toContain("Loading chats…");

    const render = mount(RunDiscussTab, props);
    render();
    await settle();

    expect(renderToStaticMarkup(render() as React.ReactElement)).toContain(
      "Failed to load chats: Store is unreadable",
    );
  });
});

describe("RunDiscussTab new threads", () => {
  const created = thread("d9", { status: "running", updatedAt: "2026-03-01" });

  test("shows the empty state without a toolbar for a run without threads", async () => {
    const { render } = await mountTab([]);
    const tree = render();

    expect(find(tree, RunDiscussEmptyState)).toBeDefined();
    expect(toolbar(tree)).toBeUndefined();
    expect(find(tree, DiscussionChat)).toBeUndefined();
  });

  test("creates a run-scoped discussion on first send and opens its chat", async () => {
    const { render, requests } = await mountTab([], detail(), created);

    await call(find(render(), RunDiscussEmptyState), "onSend", "What broke?");
    const tree = render();

    expect(requests.at(-1)).toEqual([
      "POST",
      "/api/discussions",
      { scope: "run", runId: RUN_ID, initialMessage: "What broke?" },
    ]);
    expect(chatId(tree)).toBe("d9");
    expect(find(tree, RunDiscussEmptyState)).toBeUndefined();
  });

  test("keeps the prompt when creating fails", async () => {
    const error = Response.json({ error: "Pi is missing" }, { status: 500 });
    const { render } = await mountTab([], detail(), error);

    await call(find(render(), RunDiscussEmptyState), "onSend", "What broke?");

    expect(find(render(), RunDiscussEmptyState)).toMatchObject({
      sending: false,
      failure: { message: "Pi is missing", draft: "What broke?" },
    });
  });

  test("opens an empty state from New thread and lets the user go back", async () => {
    const { render } = await mountTab([NEWEST], detail(), created);

    call(toolbar(render()), "onNew");
    const blank = render();
    expect(find(blank, RunDiscussEmptyState)).toBeDefined();
    expect(toolbar(blank)!.active).toBeUndefined();

    call(toolbar(blank), "onSelect", "d1");
    expect(chatId(render())).toBe("d1");
  });
});

describe("RunDiscussTab handoffs", () => {
  /** Clicks a handoff on a mounted tab, returning its dialog and synthesis requests. */
  async function handoff(target: "plan" | "revise") {
    const { render } = await mountTab([NEWEST]);
    const requests = stubSynthesis();
    const type = target === "plan" ? NewPlanDialog : RevisePlanDialog;
    const dialog = () => find(render(), type);
    const synthesis = () => dialog()!.synthesis as DiscussionSynthesisState;
    expect(dialog()?.open ?? false).toBe(false);
    call(toolbar(render()), "onHandoff", target);
    const close = () => call(dialog(), "onOpenChange", false);
    return { render, requests, dialog, synthesis, close };
  }

  test.each(["plan", "revise"] as const)(
    "opens the %s dialog immediately and streams the synthesis into it",
    async (target) => {
      const { render, requests, dialog, synthesis, close } = await handoff(target);

      expect(dialog()!.open).toBe(true);
      expect(synthesis()).toMatchObject({ active: true, phase: "starting", text: "" });
      await settle();
      expect(requests).toMatchObject([
        {
          url: "/api/discussions/d1/synthesize",
          accept: "text/event-stream",
          body: { target },
        },
      ]);

      await requests[0]!.send("status", { phase: "thinking" });
      expect(synthesis().phase).toBe("thinking");
      await requests[0]!.send("status", { phase: "writing" });
      await requests[0]!.send("delta", { delta: "Split " });
      await requests[0]!.send("delta", { delta: "t2" });
      expect(synthesis()).toMatchObject({ active: true, phase: "writing", text: "Split t2" });

      close();
      await settle();
      expect(requests[0]!.signal.aborted).toBe(true);
      expect(dialog()?.open ?? false).toBe(false);
      const other = target === "plan" ? RevisePlanDialog : NewPlanDialog;
      expect(find(render(), other)?.open ?? false).toBe(false);
    },
  );

  test.each(["plan", "revise"] as const)(
    "keeps the partial text of the %s dialog on Stop",
    async (target) => {
      const { requests, dialog, synthesis } = await handoff(target);
      await settle();
      await requests[0]!.send("delta", { delta: "Half a" });

      synthesis().stop();
      await settle();

      expect(requests[0]!.signal.aborted).toBe(true);
      expect(dialog()!.open).toBe(true);
      expect(synthesis()).toMatchObject({ active: false, text: "Half a", error: null });
    },
  );

  test.each(["plan", "revise"] as const)(
    "shows a failure in the %s dialog and retries it",
    async (target) => {
      const { requests, dialog, synthesis } = await handoff(target);
      await settle();

      await requests[0]!.send("error", { error: "Synthesis timed out" });
      expect(dialog()!.open).toBe(true);
      expect(synthesis()).toMatchObject({ active: false, error: "Synthesis timed out" });

      synthesis().retry();
      expect(synthesis()).toMatchObject({ active: true, error: null });
      await settle();
      expect(requests[1]).toMatchObject({ url: requests[0]!.url, body: { target } });
    },
  );

  test("links the follow-up plan to the thread and navigates to the created run", async () => {
    const { render } = await mountTab([NEWEST, OLDER], detail("completed"));
    stubSynthesis();
    call(toolbar(render()), "onSelect", "d2");
    expect(toolbar(render())!.revisable).toBe(false);

    call(toolbar(render()), "onHandoff", "plan");
    const dialog = find(render(), NewPlanDialog);
    expect(dialog).toMatchObject({
      open: true,
      hideTrigger: true,
      initialRepo: "/work/d2-repo",
      recentRepos: ["/work/d2-repo"],
      discussionId: "d2",
    });

    const realWindow = globalThis.window;
    const location = { hash: "" };
    globalThis.window = { location } as unknown as Window & typeof globalThis;
    try {
      call(dialog, "onCreated", { run_id: "follow up" });
    } finally {
      globalThis.window = realWindow;
    }
    expect(location.hash).toBe("#/runs/follow%20up");
  });
});

describe("RunDiscussToolbar", () => {
  const render = (props: Partial<Parameters<typeof RunDiscussToolbar>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(RunDiscussToolbar, {
        discussions: [NEWEST],
        active: NEWEST,
        revisable: true,
        onSelect: () => {},
        onNew: () => {},
        onHandoff: () => {},
        ...props,
      }),
    );
  const button = (html: string, label: string) =>
    html.match(/<button\b.*?<\/button>/g)?.find((tag) => tag.endsWith(`${label}</button>`));
  const handoffs = ["Send to Revise Plan", "Create Follow-up Plan"];

  test("shows Send to Revise Plan only for a revisable run", () => {
    expect(button(render(), "Send to Revise Plan")).toBeDefined();
    const html = render({ revisable: false });
    expect(button(html, "Send to Revise Plan")).toBeUndefined();
    expect(button(html, "Create Follow-up Plan")).toBeDefined();
  });

  test.each([
    ["the turn is running", { active: thread("d1", { status: "running" }) }],
    ["the thread is empty", { active: thread("d1", { messages: [] }) }],
  ])("disables both handoffs while %s", (_case, props) => {
    const html = render(props);
    for (const label of handoffs) expect(button(html, label)).toContain('disabled=""');
  });

  test("enables the handoffs of an idle thread with messages", () => {
    const html = render();
    for (const label of handoffs) expect(button(html, label)).not.toContain('disabled=""');
  });

  test("offers a switcher only with several threads", () => {
    expect(render()).not.toContain("<select");
    const html = render({ discussions: [NEWEST, OLDER], active: OLDER });
    expect(html).toContain('<option value="d2" selected="">Thread d2</option>');
    expect(button(html, "New thread")).toBeDefined();
  });

  test("links the spawned runs", () => {
    expect(render()).not.toContain("Spawned Runs");
    const html = render({ active: thread("d1", { spawnedRunIds: ["run-a", "run-b"] }) });
    expect([...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1])).toEqual([
      "#/runs/run-a",
      "#/runs/run-b",
    ]);
  });
});

describe("RunDiscussEmptyState", () => {
  test("sends a quick-start chip or a typed prompt", () => {
    const sent: string[] = [];
    const tree = RunDiscussEmptyState({
      sending: false,
      failure: null,
      onSend: (content) => sent.push(content),
    });
    const chips = findElements(tree, Button);

    expect(chips.map((chip) => chip.children)).toEqual([...QUICK_START_PROMPTS]);
    expect(QUICK_START_PROMPTS).toEqual([
      "Why did the latest gate/review fail?",
      "Summarize what this run changed",
      "Draft follow-up tasks",
    ]);
    call(chips[1], "onClick");
    call(find(tree, DiscussionComposer), "onSend", "Typed prompt");
    expect(sent).toEqual([QUICK_START_PROMPTS[1], "Typed prompt"]);
  });

  test("blocks a second send while one is in flight, and restores a failed prompt", () => {
    const html = (sending: boolean, failure: { message: string; draft: string } | null) =>
      renderToStaticMarkup(
        createElement(RunDiscussEmptyState, { sending, failure, onSend: () => {} }),
      );

    expect(html(true, null)).toContain("Ask about this run to start a chat.");
    expect(html(true, null)).toContain("Starting chat…");
    expect(html(false, { message: "boom", draft: "Keep me" })).toContain(
      "Failed to start chat: boom",
    );
    expect(html(true, null).match(/<button[^>]*disabled=""/g)).toHaveLength(4);
    expect(html(false, { message: "boom", draft: "Keep me" })).toContain("Keep me</textarea>");
  });
});

describe("RunControlRoom Chat tab", () => {
  test("links back to all tasks", () => {
    const html = renderToStaticMarkup(
      createElement(RunControlRoom, {
        runId: "k3x9",
        refreshKey: 0,
        onRefresh: () => {},
        subscribe: () => () => {},
      }),
    );
    expect(html).toMatch(/<a [^>]*href="#\/"[^>]*>(<svg.*?<\/svg>)All tasks<\/a>/);
  });

  test("renders Pipeline, Diff, and Chat tabs for the loaded run", async () => {
    const run = detail();
    serve((_method, url) => (url.endsWith("/logs") ? { logs: [] } : run));
    const subscribe: SubscribeEvents = () => () => {};
    const render = mount(RunControlRoom, {
      runId: "k3x9",
      refreshKey: 0,
      onRefresh: () => {},
      subscribe,
    });
    render();
    await settle();
    const tree = render();

    expect(findElements(tree, TabsTrigger).map((tab) => [tab.value, tab.children])).toEqual([
      ["pipeline", "Pipeline"],
      ["diff", "Diff"],
      ["chat", "Chat"],
    ]);
    const content = findElements(tree, TabsContent).find((tab) => tab.value === "chat");
    expect(find(content!.children, RunDiscussTab)).toEqual({ detail: run, subscribe });
  });
});
