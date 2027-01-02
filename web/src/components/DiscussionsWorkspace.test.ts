import { afterEach, describe, expect, test } from "bun:test";
import * as React from "react";
import { type ComponentProps, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../App.tsx";
import type { Discussion, UiSseEvent } from "../lib/types.ts";
import type { DiscussionSynthesisState } from "../lib/use-discussion-synthesis.ts";
import { DiscussionChat } from "./DiscussionChat.tsx";
import {
  DiscussionDetailHeader,
  DiscussionListItem,
  DiscussionsWorkspace,
  filterDiscussions,
  NO_REPO_FILTER,
} from "./DiscussionsWorkspace.tsx";
import { MissionControl } from "./MissionControl.tsx";
import { NewDiscussionDialog, NewDiscussionForm } from "./NewDiscussionDialog.tsx";
import { FIELD_CLASSES, NewPlanDialog } from "./NewPlanDialog.tsx";
import { ConfirmDialog } from "./RunActionBar.tsx";
import { RunControlRoom } from "./RunControlRoom.tsx";
import { Button } from "./ui/button.tsx";
import { DialogTitle } from "./ui/dialog.tsx";

function discussion(id: string, partial: Partial<Discussion> = {}): Discussion {
  return {
    id,
    title: `Title ${id}`,
    scope: "repo",
    repoPath: "/work/app",
    piSessionPath: `/state/${id}.pi.jsonl`,
    status: "idle",
    messages: [{ id: "m1", role: "user", content: "Question", createdAt: "2026-01-01" }],
    spawnedRunIds: [],
    createdAt: "2026-01-01",
    updatedAt: "2026-01-02",
    ...partial,
  };
}

const APP = discussion("d-app", { updatedAt: "2026-01-05" });
const SITE = discussion("d-site", { repoPath: "/work/site", updatedAt: "2026-01-04" });
const GENERAL = discussion("d-general", {
  scope: "general",
  repoPath: undefined,
  updatedAt: "2026-01-03",
});
const LINKED = discussion("d-run", { scope: "run", runId: "run-origin" });

type AnyProps = Record<string, unknown> & { children?: ReactNode };

/** Depth-first search of an unrendered element tree. */
function findAll(node: ReactNode, type: unknown): AnyProps[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, type));
  if (!isValidElement<AnyProps>(node)) return [];
  const own = node.type === type ? [node.props] : [];
  return [...own, ...findAll(node.props.children, type)];
}
const find = (node: ReactNode, type: unknown) => findAll(node, type)[0];

/**
 * Runs a component's hooks without a DOM, which the static renderer cannot do: it skips effects.
 * Each call returns the element tree and then runs the due effects.
 */
function mount<P>(component: (props: P) => ReactNode, runEffects = true) {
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
    useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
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
  return (props: P) => {
    const outer = internals.H;
    internals.H = dispatcher;
    index = 0;
    const tree = component(props);
    internals.H = outer;
    if (runEffects) for (const effect of effects) effect();
    effects = [];
    return tree;
  };
}

const realFetch = globalThis.fetch;
const realWindow = globalThis.window;
afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.window = realWindow;
});

function stubWindow(hash = ""): { location: { hash: string } } {
  const stub = { location: { hash } };
  globalThis.window = stub as unknown as typeof window;
  return stub;
}

type Request = [method: string, url: string, body?: unknown];

function stubFetch(respond: (url: string, method: string) => unknown): Request[] {
  const requests: Request[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    requests.push(init?.body ? [method, url, JSON.parse(String(init.body))] : [method, url]);
    return Response.json(respond(url, method));
  }) as unknown as typeof fetch;
  return requests;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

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

/** The literal text of an unrendered element tree. */
function textOf(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<AnyProps>(node)) return textOf(node.props.children);
  return typeof node === "string" ? node : "";
}

describe("App routing", () => {
  test.each([
    ["#/", MissionControl, {}],
    ["#/runs/r7", RunControlRoom, { runId: "r7" }],
    ["#/chats", DiscussionsWorkspace, { discussionId: undefined }],
    ["#/chats/d9", DiscussionsWorkspace, { discussionId: "d9" }],
    ["#/discussions", DiscussionsWorkspace, { discussionId: undefined }],
    ["#/discussions/d9", DiscussionsWorkspace, { discussionId: "d9" }],
  ])("renders the view of %s", (hash, view, props) => {
    stubWindow(hash);
    const tree = mount(App, false)({});
    const views = [MissionControl, RunControlRoom, DiscussionsWorkspace] as const;
    for (const other of views) {
      expect(findAll(tree, other)).toHaveLength(other === view ? 1 : 0);
    }
    expect(find(tree, view)).toMatchObject(props);
  });
});

describe("DiscussionListItem", () => {
  const render = (partial: Partial<Discussion> = {}) =>
    renderToStaticMarkup(
      createElement(DiscussionListItem, {
        discussion: discussion("d 1", {
          title: "Cache design",
          repoPath: "/home/dev/widget-repo",
          updatedAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
          ...partial,
        }),
      }),
    );

  test("shows the title, repo, age, and a link to every spawned run", () => {
    const html = render({ spawnedRunIds: ["run-a", "run-b"] });
    expect(html).toContain('href="#/chats/d%201"');
    expect(html).toContain(">Cache design</span>");
    expect(html).toContain(">widget-repo</span>");
    expect(html).toContain(">3h ago</time>");
    expect(html).toContain('href="#/runs/run-a"');
    expect(html).toContain('href="#/runs/run-b"');
    expect(html).not.toContain("Run chat");
  });

  test("badges a discussion without a repository as General", () => {
    const general = render({ scope: "general", repoPath: undefined });
    expect(general).toContain(">General</span>");
    expect(general).not.toContain("widget-repo");
    expect(render()).not.toContain(">General</span>");
    expect(render()).toContain('title="/home/dev/widget-repo"');
  });

  test("indicates the turn status and a run scope", () => {
    expect(render()).not.toContain('role="img"');
    expect(render({ status: "running" })).toMatch(/animate-spin"[^>]*aria-label="Running"/);
    const failed = render({ status: "error" });
    expect(failed).toMatch(/aria-label="Error"[^>]*bg-destructive/);
    expect(failed).not.toContain("animate-spin");
    expect(render({ scope: "run", runId: "run-origin" })).toContain("Run chat");
  });
});

describe("filterDiscussions", () => {
  test("filters by scope and repository", () => {
    const ids = (repoPath: string, includeRuns: boolean) =>
      filterDiscussions([APP, SITE, GENERAL, LINKED], { repoPath, includeRuns }).map(
        ({ id }) => id,
      );
    expect(ids("", false)).toEqual(["d-app", "d-site", "d-general"]);
    expect(ids("", true)).toEqual(["d-app", "d-site", "d-general", "d-run"]);
    expect(ids("/work/app", false)).toEqual(["d-app"]);
    expect(ids("/work/app", true)).toEqual(["d-app", "d-run"]);
    expect(ids(NO_REPO_FILTER, false)).toEqual(["d-general"]);
    expect(ids(NO_REPO_FILTER, true)).toEqual(["d-general"]);
  });
});

describe("DiscussionsWorkspace", () => {
  function setup(discussionId?: string) {
    const location = stubWindow().location;
    const requests = stubFetch((url) => {
      if (url === "/api/repos") return { repos: [] };
      if (url === "/api/discussions/d-run") return LINKED;
      return { discussions: [APP, SITE, GENERAL, LINKED] };
    });
    const listeners: Array<(event: UiSseEvent) => void> = [];
    const subscribe = (listener: (event: UiSseEvent) => void) => {
      listeners.push(listener);
      return () => {};
    };
    const workspace = mount(DiscussionsWorkspace);
    const render = () => workspace({ discussionId, refreshKey: 0, subscribe });
    const emit = (event: UiSseEvent) => {
      for (const listener of listeners) listener(event);
    };
    return { location, requests, render, emit };
  }
  const listed = (tree: ReactNode) =>
    findAll(tree, DiscussionListItem).map((props) => (props.discussion as Discussion).id);
  const change = (tree: ReactNode, type: string, target: object) => {
    (find(tree, type)!.onChange as (event: unknown) => void)({ target });
  };

  test("lists general and repo discussions, with run discussions on request", async () => {
    const { requests, render } = setup();
    render();
    await settle();
    expect(requests).toContainEqual(["GET", "/api/discussions"]);
    expect(listed(render())).toEqual(["d-app", "d-site", "d-general"]);

    change(render(), "select", { value: "/work/site" });
    expect(listed(render())).toEqual(["d-site"]);

    change(render(), "select", { value: "" });
    change(render(), "input", { checked: true });
    expect(listed(render())).toEqual(["d-app", "d-site", "d-general", "d-run"]);
  });

  test("filters to repo-less discussions without offering them as a repository", async () => {
    const { render } = setup();
    render();
    await settle();

    change(render(), "select", { value: NO_REPO_FILTER });
    const tree = render();
    expect(listed(tree)).toEqual(["d-general"]);
    expect(findAll(tree, "option").map((props) => props.value)).toEqual([
      "",
      NO_REPO_FILTER,
      "/work/app",
      "/work/site",
    ]);
    expect(find(tree, NewDiscussionDialog)!.recentRepos).toEqual(["/work/app", "/work/site"]);
  });

  test("merges live updates into the list and re-fetches on reconnect", async () => {
    const { requests, render, emit } = setup();
    render();
    await settle();
    const updated = { ...SITE, status: "running" as const, updatedAt: "2026-01-09" };
    emit({ type: "discussion.updated", data: { discussionId: SITE.id, discussion: updated } });
    expect(listed(render())).toEqual(["d-site", "d-app", "d-general"]);

    const before = requests.length;
    emit({ type: "connected", data: { run_id: null, timestamp: "2026-01-10" } });
    render();
    expect(requests.slice(before)).toEqual([["GET", "/api/discussions"]]);
  });

  test("opens the thread named by the route, even one that the list omits", async () => {
    const { render } = setup("d-run");
    expect(find(render(), DiscussionChat)).toBeUndefined();
    await settle();
    const tree = render();
    const chat = find(tree, DiscussionChat)!;
    expect(chat.discussion).toEqual(LINKED);
    const header = chat.headerSlot as React.ReactElement<AnyProps>;
    expect(header.type).toBe(DiscussionDetailHeader);
    expect(listed(tree)).toEqual(["d-app", "d-site", "d-general"]);
    expect(findAll(tree, "a").map((props) => props.href)).toContain("#/chats");
  });

  test("labels the list and its states as chats", async () => {
    stubWindow();
    stubFetch((url) => (url === "/api/repos" ? { repos: [] } : { discussions: [] }));
    const workspace = mount(DiscussionsWorkspace);
    const render = () => workspace({ refreshKey: 0, subscribe: () => () => {} });

    const loading = render();
    expect(textOf(find(loading, "h1")!.children)).toBe("Chats");
    expect(textOf(find(loading, "label")!.children)).toBe("Include run chats");
    expect(textOf(loading)).toContain("Loading chats…");
    expect(textOf(loading)).toContain("Select a chat or start a new one.");
    await settle();
    expect(textOf(render())).toContain("No chats found.");
  });

  test("reports loading and failures of a thread and the list as chats", async () => {
    stubWindow();
    globalThis.fetch = (async () =>
      Response.json({ error: "Store is unreadable" }, { status: 500 })) as unknown as typeof fetch;
    const workspace = mount(DiscussionsWorkspace);
    const render = () =>
      workspace({ discussionId: "d-gone", refreshKey: 0, subscribe: () => () => {} });

    const loading = render();
    expect(textOf(loading)).toContain("Loading chat…");
    expect(textOf(loading)).toContain("All chats");
    await settle();
    const failed = textOf(render());
    expect(failed).toContain("Failed to load chats: Store is unreadable");
    expect(failed).toContain("Failed to load chat: Store is unreadable");
  });

  test("navigates to a newly created discussion", () => {
    const { location, render } = setup();
    const dialog = find(render(), NewDiscussionDialog)!;
    (dialog.onCreated as (created: Discussion) => void)(discussion("d-new"));
    expect(location.hash).toBe("#/chats/d-new");
  });
});

describe("NewDiscussionDialog", () => {
  test("titles the dialog and explains a blank prompt in chat terms", () => {
    const dialog = mount(NewDiscussionDialog);
    const tree = dialog({ recentRepos: [], onCreated: () => {} });
    expect(textOf(find(tree, DialogTitle)!.children)).toBe("New chat");

    const form = mount(NewDiscussionForm);
    const render = () =>
      form({ ...(find(tree, NewDiscussionForm) as ComponentProps<typeof NewDiscussionForm>) });
    expect(textOf(render())).not.toContain("Enter a prompt");
    (find(render(), "textarea")!.onBlur as () => void)();
    expect(textOf(render())).toContain("Enter a prompt to start the chat.");
  });

  test("submits a general discussion when the repository is blank", async () => {
    const requests = stubFetch(() => GENERAL);
    const created: Discussion[] = [];
    const dialog = mount(NewDiscussionDialog);
    const render = () =>
      dialog({ recentRepos: ["/work/recent"], onCreated: (next) => created.push(next) });
    const form = () => find(render(), NewDiscussionForm)!;

    (form().onRepoChange as (repo: string) => void)("  ");
    (form().onPromptChange as (prompt: string) => void)("Naming ideas?");
    await (form().onSubmit as (event: unknown) => unknown)({ preventDefault: () => {} });

    expect(requests).toEqual([
      ["POST", "/api/discussions", { scope: "general", initialMessage: "Naming ideas?" }],
    ]);
    expect(created.map(({ id }) => id)).toEqual(["d-general"]);
  });
});

describe("DiscussionDetailHeader", () => {
  function setup(partial: Partial<Discussion> = {}) {
    const renamed: Discussion[] = [];
    const deleted: string[] = [];
    const header = mount(DiscussionDetailHeader);
    const target = discussion("d7", {
      title: "Old title",
      repoPath: "/work/discussed",
      ...partial,
    });
    const render = () =>
      header({
        discussion: target,
        recentRepos: ["/work/recent"],
        onRenamed: (next) => renamed.push(next),
        onDeleted: (id) => deleted.push(id),
      });
    /** Icon buttons are named by their `title`, others by their text. */
    const button = (label: string) =>
      findAll(render(), Button).find(
        (props) => props.title === label || React.Children.toArray(props.children).includes(label),
      )!;
    const click = (label: string) => (button(label).onClick as () => unknown)();
    return { render, button, click, renamed, deleted };
  }

  test("asks to delete the chat", () => {
    expect(find(setup().render(), ConfirmDialog)!.title).toBe("Delete chat?");
  });

  test("links every spawned run", () => {
    const html = renderToStaticMarkup(
      createElement(DiscussionDetailHeader, {
        discussion: discussion("d7", { spawnedRunIds: ["run-x", "run-y"] }),
        recentRepos: [],
        onRenamed: () => {},
        onDeleted: () => {},
      }),
    );
    expect(html).toContain(">Spawned Runs</span>");
    expect(html).toContain('href="#/runs/run-x"');
    expect(html).toContain('href="#/runs/run-y"');
    expect(html).toContain("Promote to Plan</button>");
  });

  test("renames inline, and Escape cancels", async () => {
    const requests = stubFetch(() => discussion("d7", { title: "New title" }));
    const { render, click, renamed } = setup();
    const input = () => find(render(), "input");
    expect(input()).toBeUndefined();

    click("Rename");
    expect(input()).toMatchObject({ value: "Old title" });
    expect(input()!.className).toContain(FIELD_CLASSES);
    (input()!.onKeyDown as (event: unknown) => void)({ key: "Escape" });
    expect(input()).toBeUndefined();

    click("Rename");
    (input()!.onChange as (event: unknown) => void)({ target: { value: " New title " } });
    // Enter submits the form.
    await (find(render(), "form")!.onSubmit as (event: unknown) => unknown)({
      preventDefault: () => {},
    });
    expect(requests).toEqual([["PATCH", "/api/discussions/d7", { title: "New title" }]]);
    expect(renamed.map(({ title }) => title)).toEqual(["New title"]);
    expect(input()).toBeUndefined();
  });

  test("deletes only after confirmation", async () => {
    const requests = stubFetch(() => ({ ok: true }));
    const { render, click, deleted } = setup();
    expect(find(render(), ConfirmDialog)!.open).toBe(false);
    click("Delete");
    expect(find(render(), ConfirmDialog)!.open).toBe(true);
    expect(requests).toEqual([]);

    await (find(render(), ConfirmDialog)!.onConfirm as () => unknown)();
    expect(requests).toEqual([["DELETE", "/api/discussions/d7"]]);
    expect(deleted).toEqual(["d7"]);
  });

  /** Promotes a mounted header, returning its New Plan dialog and synthesis requests. */
  function promote(partial: Partial<Discussion> = {}) {
    const requests = stubSynthesis();
    const header = setup(partial);
    const dialog = () => find(header.render(), NewPlanDialog)!;
    const synthesis = () => dialog().synthesis as DiscussionSynthesisState;
    expect(dialog().open).toBe(false);
    header.click("Promote to Plan");
    const close = () => (dialog().onOpenChange as (open: boolean) => void)(false);
    return { ...header, requests, dialog, synthesis, close };
  }

  test("opens the New Plan dialog immediately and streams the synthesis into it", async () => {
    const location = stubWindow().location;
    const { button, requests, dialog, synthesis } = promote();

    expect(dialog()).toMatchObject({
      open: true,
      hideTrigger: true,
      initialRepo: "/work/discussed",
      discussionId: "d7",
      recentRepos: ["/work/recent"],
    });
    expect(synthesis()).toMatchObject({ active: true, phase: "starting", text: "" });
    expect(button("Promote to Plan").disabled).toBe(false);
    await settle();
    expect(requests).toMatchObject([
      {
        url: "/api/discussions/d7/synthesize",
        accept: "text/event-stream",
        body: { target: "plan" },
      },
    ]);

    await requests[0]!.send("status", { phase: "thinking" });
    expect(synthesis().phase).toBe("thinking");
    await requests[0]!.send("status", { phase: "writing" });
    await requests[0]!.send("delta", { delta: "Synthesized " });
    expect(synthesis()).toMatchObject({ active: true, phase: "writing", text: "Synthesized " });
    await requests[0]!.send("done", { prompt: "Synthesized plan" });
    expect(synthesis()).toMatchObject({ active: false, text: "Synthesized plan" });

    (dialog().onCreated as (result: unknown) => void)({ run_id: "run-new" });
    expect(location.hash).toBe("#/runs/run-new");
  });

  test("aborts the synthesis and discards the draft when the dialog closes", async () => {
    const { requests, dialog, synthesis, close } = promote();
    await settle();
    await requests[0]!.send("delta", { delta: "Draft" });

    close();
    await settle();

    expect(requests[0]!.signal.aborted).toBe(true);
    expect(dialog().open).toBe(false);
    expect(synthesis()).toMatchObject({ active: false, text: "", error: null });
  });

  test("promotes a repo-less discussion without preselecting a repository", () => {
    const { dialog } = promote({ scope: "general", repoPath: undefined });

    expect(dialog()).toMatchObject({ open: true, initialRepo: undefined, discussionId: "d7" });
  });

  test.each<[string, Partial<Discussion>]>([
    ["a turn is running", { status: "running" }],
    ["nothing was said", { messages: [] }],
  ])("disables Promote to Plan while %s", (_when, partial) => {
    expect(setup(partial).button("Promote to Plan").disabled).toBe(true);
    expect(setup().button("Promote to Plan").disabled).toBe(false);
  });
});
