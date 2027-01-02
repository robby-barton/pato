import { describe, expect, mock, test } from "bun:test";
import * as React from "react";
import {
  type ComponentProps,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DiscussionSynthesisState } from "../lib/use-discussion-synthesis.ts";
import { RevisePlanContent, RevisePlanDialog } from "./RevisePlanDialog.tsx";
import { Button } from "./ui/button.tsx";
import { Dialog, DialogContent } from "./ui/dialog.tsx";

type AnyProps = Record<string, unknown> & { children?: ReactNode };

/** Depth-first search of an unrendered element tree. */
function findElements(node: ReactNode, type: unknown): AnyProps[] {
  if (Array.isArray(node)) return node.flatMap((child) => findElements(child, type));
  if (!isValidElement<AnyProps>(node)) return [];
  const own = node.type === type ? [node.props] : [];
  return [...own, ...findElements(node.props.children, type)];
}

/** What the browser receives; apostrophes and angle brackets arrive HTML-escaped. */
function render(element: ReactElement): string {
  return renderToStaticMarkup(createElement(Dialog, null, element))
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function content(overrides: Partial<ComponentProps<typeof RevisePlanContent>> = {}) {
  return {
    shortId: "k3x9",
    feedback: "Split t2",
    copyState: null,
    onFeedbackChange: () => {},
    onCopy: () => {},
    ...overrides,
  };
}

const buttons = (html: string) => html.match(/<button.*?<\/button>/g) ?? [];
const button = (html: string, label: string) =>
  buttons(html).find((markup) => markup.endsWith(`${label}</button>`));

describe("RevisePlanDialog", () => {
  test("pre-fills the editable feedback and the escaped command", () => {
    const dialog = RevisePlanDialog({
      open: true,
      onOpenChange: () => {},
      shortId: "k3x9",
      initialFeedback: "Don't merge t1 and t2",
    });
    const [dialogContent] = findElements(dialog, DialogContent);
    const html = render(dialogContent!.children as ReactElement);

    const textarea = /<textarea class="([^"]*)">([^<]*)<\/textarea>/.exec(html);
    expect(textarea?.[2]).toBe("Don't merge t1 and t2");
    expect(textarea?.[1]?.split(" ")).toContain("text-base");
    expect(textarea?.[1]?.split(" ")).toContain("pointer-fine:text-sm");
    expect(html).toContain(">pato replan k3x9 'Don'\\''t merge t1 and t2'</pre>");
    expect(html).toContain("runs via the CLI");
    expect(button(html, "Copy command")).toBeDefined();
    expect(button(html, "Copy feedback")).toBeDefined();
  });

  test("copies the escaped command and the edited feedback", () => {
    const onCopy = mock();
    const tree = RevisePlanContent(content({ feedback: "  Drop t3's retries\n", onCopy }));
    // The copy buttons are the only ones with a click handler; Close is handled by the dialog.
    for (const { onClick } of findElements(tree, Button)) (onClick as (() => void) | undefined)?.();

    expect(onCopy.mock.calls).toEqual([
      ["feedback", "Drop t3's retries"],
      ["command", "pato replan k3x9 'Drop t3'\\''s retries'"],
    ]);
  });

  test("marks only the copied button", () => {
    const html = render(
      createElement(RevisePlanContent, content({ copyState: { target: "feedback", ok: true } })),
    );

    expect(button(html, "Copied")).toBeDefined();
    expect(button(html, "Copy command")).toBeDefined();
    expect(button(html, "Copy feedback")).toBeUndefined();
    expect(html).not.toContain("Copy failed");
  });

  test("reports a failed copy without claiming success", () => {
    const html = render(
      createElement(RevisePlanContent, content({ copyState: { target: "command", ok: false } })),
    );

    expect(html).toContain("Copy failed — select the command and copy it manually.");
    expect(button(html, "Copied")).toBeUndefined();
  });

  test("disables copying blank feedback", () => {
    const html = render(createElement(RevisePlanContent, content({ feedback: "  \n" })));

    for (const label of ["Copy command", "Copy feedback"]) {
      expect(button(html, label)).toContain('disabled=""');
    }
  });
});

function synthesisState(
  overrides: Partial<DiscussionSynthesisState> = {},
): DiscussionSynthesisState {
  return {
    active: true,
    phase: "writing",
    text: "",
    error: null,
    stop: () => {},
    retry: () => {},
    ...overrides,
  };
}

/**
 * Mounts the dialog's stateful body without a DOM, which the static renderer cannot do: it skips
 * effects. `render` returns the props that the body hands to `RevisePlanContent`.
 */
function mountReview() {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots: unknown[] = [];
  let index = 0;
  let effects: (() => void)[] = [];
  const slot = <T>(initial: () => T): [number, T] => {
    const at = index++;
    if (!(at in slots)) slots[at] = initial();
    return [at, slots[at] as T];
  };
  const dispatcher = {
    useState(initial: unknown) {
      const [at, value] = slot(() => initial);
      return [
        value,
        (next: unknown) => {
          slots[at] = next;
        },
      ];
    },
    useRef: (initial: unknown) => slot(() => ({ current: initial }))[1],
    useEffect(effect: () => void, deps: unknown[]) {
      const [at, previous] = slot<{ deps?: unknown[] }>(() => ({}));
      if (previous.deps?.every((dep, i) => Object.is(dep, deps[i]))) return;
      slots[at] = { deps };
      effects.push(effect);
    },
  };
  const renderOnce = (synthesis: DiscussionSynthesisState) => {
    const dialog = RevisePlanDialog({
      open: true,
      onOpenChange: () => {},
      shortId: "k3x9",
      initialFeedback: "",
      synthesis,
    });
    const [dialogContent] = findElements(dialog, DialogContent);
    const review = dialogContent!.children as ReactElement<AnyProps>;
    const outer = internals.H;
    internals.H = dispatcher;
    index = 0;
    const tree = (review.type as (props: AnyProps) => ReactElement)(review.props);
    internals.H = outer;
    return tree.props as ComponentProps<typeof RevisePlanContent>;
  };
  return {
    render(synthesis: DiscussionSynthesisState) {
      renderOnce(synthesis);
      for (const effect of effects) effect();
      effects = [];
      return renderOnce(synthesis);
    },
  };
}

describe("RevisePlanDialog synthesis", () => {
  const streaming = (overrides: Partial<DiscussionSynthesisState> = {}) =>
    render(
      createElement(
        RevisePlanContent,
        content({ feedback: "Partial draft", synthesis: synthesisState(overrides) }),
      ),
    );

  test.each([
    [null, "Starting..."],
    ["starting", "Starting..."],
    ["thinking", "Thinking..."],
    ["writing", "Drafting feedback..."],
  ] as const)("shows the %s phase with a spinner and Stop", (phase, label) => {
    const html = streaming({ phase });

    expect(html).toContain(label);
    expect(html).toContain("animate-spin");
    expect(button(html, "Stop")).toBeDefined();
  });

  test("locks the textarea and both copy buttons while streaming partial text", () => {
    const html = streaming();

    expect(html).toMatch(/<textarea [^>]*readOnly=""[^>]*>Partial draft<\/textarea>/);
    for (const label of ["Copy command", "Copy feedback"]) {
      expect(button(html, label)).toContain('disabled=""');
    }
  });

  test("Stop calls synthesis.stop and leaves the partial feedback editable", () => {
    const stop = mock();
    const tree = RevisePlanContent(
      content({ feedback: "Partial draft", synthesis: synthesisState({ stop }) }),
    );
    const stopButton = findElements(tree, Button).find(({ children }) => children === "Stop");
    (stopButton!.onClick as () => void)();
    expect(stop).toHaveBeenCalledTimes(1);

    const html = streaming({ active: false, phase: null });
    expect(html).not.toContain("readOnly");
    expect(html).not.toContain("animate-spin");
    expect(button(html, "Stop")).toBeUndefined();
    for (const label of ["Copy command", "Copy feedback"]) {
      expect(button(html, label)).not.toContain('disabled=""');
    }
  });

  test("shows the error with Retry and keeps the feedback editable", () => {
    const retry = mock();
    const synthesis = synthesisState({
      active: false,
      phase: null,
      error: "Model overloaded",
      retry,
    });
    const tree = RevisePlanContent(content({ synthesis }));
    const retryButton = findElements(tree, Button).find(({ children }) => children === "Retry");
    (retryButton!.onClick as () => void)();
    expect(retry).toHaveBeenCalledTimes(1);

    const html = render(createElement(RevisePlanContent, content({ synthesis })));
    expect(html).toMatch(/role="alert"[^>]*><span[^>]*>Model overloaded<\/span>/);
    expect(button(html, "Retry")).toBeDefined();
    expect(html).not.toContain("readOnly");
  });

  test("follows streamed text, then preserves edits once the stream stops", () => {
    const review = mountReview();

    expect(review.render(synthesisState({ text: "Split" })).feedback).toBe("Split");
    expect(review.render(synthesisState({ text: "Split t2" })).feedback).toBe("Split t2");

    const stopped = synthesisState({ active: false, phase: null, text: "Split t2" });
    review.render(stopped).onFeedbackChange("Split t2 by module");
    expect(review.render({ ...stopped }).feedback).toBe("Split t2 by module");
  });
});
