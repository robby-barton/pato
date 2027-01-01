import { afterEach, describe, expect, mock, test } from "bun:test";
import * as React from "react";
import { type ComponentProps, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DiscoveredRepo } from "../lib/types.ts";
import { NewPlanDialog, NewPlanForm } from "./NewPlanDialog.tsx";
import { RepoPicker } from "./RepoPicker.tsx";
import { Dialog, DialogTrigger } from "./ui/dialog.tsx";

const repo = (
  name: string,
  path: string,
  displayPath: string,
  isRecent: boolean,
): DiscoveredRepo => ({ name, path, displayPath, isRecent });

// Discovered repos come first here, so section order cannot pass by input order alone.
const REPOS = [
  repo("docs", "/srv/sites/handbook", "/srv/sites/handbook", false),
  repo("Zeta", "/home/dev/src/zeta-checkout", "~/src/zeta-checkout", true),
  repo("Widget", "/home/dev/oss/w1", "~/oss/w1", false),
  repo("api", "/home/dev/work/backend", "~/work/backend", true),
];

function renderPicker(props: { initialQuery?: string; value?: string } = {}) {
  return renderToStaticMarkup(
    createElement(RepoPicker, {
      repos: REPOS,
      value: "",
      defaultOpen: true,
      onChange: () => {},
      ...props,
    }),
  );
}

/** The `name` of each listed option, in order. */
function listedNames(html: string): string[] {
  return [...html.matchAll(/font-medium">([^<]*)</g)].map((match) => match[1]!);
}

describe("RepoPicker", () => {
  test("lists the Recent section before the Discovered section with names and paths", () => {
    const html = renderPicker();
    const order = [
      ">Recent<",
      ">Zeta<",
      ">~/src/zeta-checkout<",
      ">api<",
      ">~/work/backend<",
      ">Discovered<",
      ">docs<",
      ">/srv/sites/handbook<",
      ">Widget<",
      ">~/oss/w1<",
    ].map((text) => html.indexOf(text));

    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).not.toContain("Use custom path");
  });

  test.each([
    ["name", "wIdGeT", ["Widget"]],
    ["displayPath", "~/SRC", ["Zeta"]],
    ["path", "/HOME/DEV/", ["Zeta", "api", "Widget"]],
  ])("filters by %s case-insensitively", (_field, initialQuery, names) => {
    expect(listedNames(renderPicker({ initialQuery }))).toEqual(names);
  });

  test("offers a custom path only when the text is not a listed repo path", () => {
    expect(renderPicker({ initialQuery: "/tmp/elsewhere" })).toContain(
      "Use custom path: /tmp/elsewhere",
    );
    for (const initialQuery of ["~/work/backend", "/home/dev/work/backend"]) {
      const html = renderPicker({ initialQuery });
      expect(listedNames(html)).toEqual(["api"]);
      expect(html).not.toContain("Use custom path");
    }
  });

  test("shows the selection's displayPath, or a custom value, when closed", () => {
    const closed = (value: string) =>
      renderToStaticMarkup(createElement(RepoPicker, { repos: REPOS, value, onChange: () => {} }));

    expect(closed("/home/dev/work/backend")).toContain('value="~/work/backend"');
    expect(closed("/tmp/elsewhere")).toContain('value="/tmp/elsewhere"');
    expect(closed("/tmp/elsewhere")).toContain('aria-expanded="false"');
    expect(closed("/tmp/elsewhere")).not.toContain('role="listbox"');
    expect(closed("/tmp/elsewhere")).toContain('aria-label="Clear repository"');
    expect(closed("")).not.toContain('aria-label="Clear repository"');
  });

  test("marks only the selected option", () => {
    const html = renderPicker({ value: "/home/dev/work/backend" });
    const selected = html.match(/aria-selected="true".*?<\/button>/g) ?? [];

    expect(selected).toHaveLength(1);
    expect(selected[0]).toContain(">api<");
    expect(selected[0]).toContain("lucide-check");
  });
});

describe("NewPlanForm repository selection", () => {
  const render = (value: string) =>
    renderToStaticMarkup(
      createElement(
        Dialog,
        null,
        createElement(NewPlanForm, {
          repos: REPOS,
          reposLoading: false,
          repo: value,
          submitting: false,
          onRepoChange: () => {},
          onSubmit: () => {},
        }),
      ),
    );
  const submitButton = (html: string) => /<button[^>]*type="submit"[^>]*>/.exec(html)?.[0];
  const hint = "Select or enter a repository path.";

  test.each(["", "   "])("blocks submit and shows a hint for the repo %p", (value) => {
    const html = render(value);

    expect(submitButton(html)).toContain('disabled=""');
    expect(html).toContain(hint);
  });

  test("enables submit without a hint once a repo is selected", () => {
    const html = render("/home/dev/work/backend");

    expect(submitButton(html)).toBeDefined();
    expect(submitButton(html)).not.toContain('disabled=""');
    expect(html).not.toContain(hint);
  });
});

type AnyProps = Record<string, unknown> & { children?: ReactNode };

/** Depth-first search of an unrendered element tree. */
function findElement(node: ReactNode, type: unknown): AnyProps | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, type);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<AnyProps>(node)) return undefined;
  return node.type === type ? node.props : findElement(node.props.children, type);
}

type DialogProps = ComponentProps<typeof NewPlanDialog>;

/**
 * Runs `NewPlanDialog`'s hooks without a DOM, which the static renderer cannot do: it skips
 * effects and portal content. Each `render` returns the element tree and then runs due effects.
 */
function mountDialog() {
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
  const dispatcher = {
    useState(initial: unknown) {
      const [at, value] = slot(() => initial);
      const set = (next: unknown) => {
        slots[at] = typeof next === "function" ? next(slots[at]) : next;
      };
      return [value, set];
    },
    useRef: (initial: unknown) => slot(() => ({ current: initial }))[1],
    useEffect(effect: () => void, deps: unknown[]) {
      const [at, previous] = slot<unknown[] | null>(() => null);
      if (!previous || deps.some((dep, i) => !Object.is(dep, previous[i]))) effects.push(effect);
      slots[at] = deps;
    },
  };
  return (props: DialogProps) => {
    const outer = internals.H;
    internals.H = dispatcher;
    index = 0;
    const tree = NewPlanDialog(props);
    internals.H = outer;
    for (const effect of effects) effect();
    effects = [];
    return tree;
  };
}

describe("NewPlanDialog", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  /** Serves the dialog's requests, and collects the bodies of the plan requests. */
  function serveApi() {
    const planned: unknown[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/repos") {
        return Response.json({ repos: [repo("api", "/work/fetched", "~/fetched", true)] });
      }
      if (path === "/api/config") return Response.json({ auto_approve: false });
      planned.push(JSON.parse(String(init?.body)));
      return Response.json({ ok: true, run_id: "run-1" });
    }) as typeof fetch;
    return planned;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const shown = (tree: ReactNode) => ({
    open: findElement(tree, Dialog)?.open,
    trigger: findElement(tree, DialogTrigger) !== undefined,
    repo: findElement(tree, NewPlanForm)?.repo,
    prompt: findElement(tree, "textarea")?.value,
  });
  const submit = async (tree: ReactNode) => {
    const onSubmit = findElement(tree, NewPlanForm)?.onSubmit as (event: unknown) => Promise<void>;
    await onSubmit({ preventDefault: () => {} });
  };

  test("pre-fills a controlled handoff and submits its discussionId", async () => {
    const planned = serveApi();
    const onOpenChange = mock();
    const onCreated = mock();
    const render = mountDialog();
    const props: DialogProps = {
      recentRepos: ["/work/recent"],
      onCreated,
      onOpenChange,
      open: false,
      hideTrigger: true,
    };
    render(props);
    const opened: DialogProps = {
      ...props,
      open: true,
      initialPrompt: "Synthesized plan",
      initialRepo: "/work/discussed",
      discussionId: "disc-7",
    };
    render(opened);
    await settle();
    const tree = render(opened);

    expect(shown(tree)).toEqual({
      open: true,
      trigger: false,
      repo: "/work/discussed",
      prompt: "Synthesized plan",
    });

    await submit(tree);
    expect(planned).toEqual([
      { prompt: "Synthesized plan", repo: "/work/discussed", discussionId: "disc-7" },
    ]);
    expect(onOpenChange.mock.calls).toEqual([[false]]);
    expect(onCreated).toHaveBeenCalledTimes(1);
  });

  test("takes the fetched default repository without an initialRepo", async () => {
    serveApi();
    const render = mountDialog();
    const props = { recentRepos: [], onCreated: () => {}, open: true, initialPrompt: "Follow up" };
    render(props);
    await settle();

    expect(shown(render(props))).toMatchObject({ repo: "/work/fetched", prompt: "Follow up" });
  });

  test("opens from its own trigger when uncontrolled", async () => {
    const planned = serveApi();
    const render = mountDialog();
    const props = { recentRepos: ["/work/recent"], onCreated: () => {} };
    const closed = render(props);
    expect(shown(closed)).toMatchObject({ open: false, trigger: true });

    const dialog = findElement(closed, Dialog)!;
    (dialog.onOpenChange as (open: boolean) => void)(true);
    render(props);
    await settle();
    const opened = render(props);
    expect(shown(opened)).toMatchObject({ open: true, repo: "/work/recent", prompt: "" });

    const textarea = findElement(opened, "textarea")!;
    (textarea.onChange as (event: unknown) => void)({ target: { value: "Add search" } });
    await submit(render(props));

    expect(planned).toEqual([{ prompt: "Add search", repo: "/work/recent" }]);
    expect(shown(render(props)).open).toBe(false);
  });
});
