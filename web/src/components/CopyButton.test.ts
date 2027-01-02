import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import * as React from "react";
import { createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { COPY_RESET_MS, CopyButton, type CopyButtonProps } from "./CopyButton.tsx";
import { Button } from "./ui/button.tsx";

type AnyProps = Record<string, unknown> & { children?: ReactNode };

/** Depth-first search of an unrendered element tree. */
function findAll(node: ReactNode, type: unknown): AnyProps[] {
  if (Array.isArray(node)) return node.flatMap((child) => findAll(child, type));
  if (!isValidElement<AnyProps>(node)) return [];
  const own = node.type === type ? [node.props] : [];
  return [...own, ...findAll(node.props.children, type)];
}

/**
 * Runs the component's hooks without a DOM, which the static renderer cannot do: it skips effects.
 * `render` returns the element tree and then runs the due effects; `unmount` runs their cleanups.
 */
function mount(props: CopyButtonProps) {
  const internals = (
    React as unknown as {
      __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown };
    }
  ).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots: unknown[] = [];
  const cleanups: Array<() => void> = [];
  let index = 0;
  let effects: Array<() => void> = [];
  let stateUpdates = 0;
  const slot = <T>(initial: () => T): [number, T] => {
    const at = index++;
    if (!(at in slots)) slots[at] = initial();
    return [at, slots[at] as T];
  };
  const dispatcher = {
    useState(initial: unknown) {
      const [at, value] = slot(() => initial);
      const set = (next: unknown) => {
        stateUpdates++;
        slots[at] = next;
      };
      return [value, set];
    },
    useRef: (initial: unknown) => slot(() => ({ current: initial }))[1],
    useEffect(effect: () => () => void) {
      // Only mount-time effects are supported, which is all the component has.
      const [, state] = slot(() => ({ ran: false }));
      if (state.ran) return;
      state.ran = true;
      effects.push(() => cleanups.push(effect()));
    },
  };
  const render = () => {
    const outer = internals.H;
    internals.H = dispatcher;
    index = 0;
    const tree = CopyButton(props);
    internals.H = outer;
    for (const effect of effects) effect();
    effects = [];
    return tree;
  };
  render();
  const button = () => findAll(render(), Button)[0]!;
  return {
    button,
    /** Clicks like a browser: a disabled button ignores it. */
    async click() {
      const { disabled, onClick } = button();
      if (!disabled) await (onClick as () => Promise<void>)();
    },
    html: () => renderToStaticMarkup(render()),
    unmount() {
      for (const cleanup of cleanups) cleanup();
    },
    stateUpdates: () => stateUpdates,
  };
}

/** An `onCopy` that records its calls and answers with `result`. */
function stubCopy(result: () => Promise<boolean> = async () => true) {
  const copied: string[] = [];
  const onCopy = (text: string) => {
    copied.push(text);
    return result();
  };
  return { copied, onCopy };
}

const TEXT = "bun test --watch";

const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
  if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
});

describe("CopyButton when idle", () => {
  const render = (props: Partial<CopyButtonProps> = {}) =>
    renderToStaticMarkup(createElement(CopyButton, { text: TEXT, ...props }));

  test("is an accessible icon button with a silent live region", () => {
    const html = render();
    expect(html).toContain('type="button"');
    expect(html).toContain('aria-label="Copy"');
    expect(html).toContain('title="Copy"');
    expect(html).toContain('<span class="sr-only" aria-live="polite"></span>');
    expect(html).toContain('data-size="icon-xs"');
    expect(html).toContain('data-variant="ghost"');
    expect(html).toContain("lucide-copy");
    expect(html).not.toContain('disabled=""');
  });

  test("shows the label only with showLabel", () => {
    const html = render({ label: "Copy code", showLabel: true });
    expect(html).toContain('aria-label="Copy code"');
    expect(html).toContain('title="Copy code"');
    expect(html).toContain('<span aria-live="polite">Copy code</span>');
    expect(html).toContain('data-size="xs"');
    expect(render({ label: "Copy code" })).not.toContain(">Copy code<");
  });

  test("passes size, variant, and className to the button", () => {
    const html = render({ size: "sm", variant: "outline", className: "ml-auto" });
    expect(html).toContain('data-size="sm"');
    expect(html).toContain('data-variant="outline"');
    expect(html).toContain("ml-auto");
  });

  test("is disabled for empty text only", async () => {
    expect(render({ text: "" })).toContain('disabled=""');
    expect(render({ text: "  \n" })).not.toContain('disabled=""');

    const { copied, onCopy } = stubCopy();
    await mount({ text: "", onCopy }).click();
    expect(copied).toEqual([]);
  });
});

describe("CopyButton feedback", () => {
  test("confirms a copy, then resets after COPY_RESET_MS", async () => {
    const { copied, onCopy } = stubCopy();
    const view = mount({ text: TEXT, label: "Copy code", copiedLabel: "Got it", onCopy });

    await view.click();

    expect(COPY_RESET_MS).toBe(2000);
    expect(copied).toEqual([TEXT]);
    expect(view.button()).toMatchObject({ "aria-label": "Got it", title: "Got it" });
    expect(view.html()).toContain("lucide-check");
    expect(view.html()).toContain('<span class="sr-only" aria-live="polite">Got it</span>');

    jest.advanceTimersByTime(COPY_RESET_MS - 1);
    expect(view.button()["aria-label"]).toBe("Got it");
    jest.advanceTimersByTime(1);
    expect(view.button()["aria-label"]).toBe("Copy code");
    expect(view.html()).toContain("lucide-copy");
  });

  test.each([
    ["returns false", async () => false],
    ["rejects", async () => Promise.reject(new Error("NotAllowedError"))],
  ])("reports a failure when onCopy %s, then resets", async (_name, result) => {
    const view = mount({ text: TEXT, showLabel: true, onCopy: stubCopy(result).onCopy });

    await view.click();

    expect(view.button()).toMatchObject({ "aria-label": "Copy failed", title: "Copy failed" });
    expect(view.html()).toContain('<span aria-live="polite">Copy failed</span>');
    expect(view.html()).toContain("lucide-circle-alert");

    jest.advanceTimersByTime(COPY_RESET_MS);
    expect(view.button()["aria-label"]).toBe("Copy");
  });

  test("copies to the clipboard by default", async () => {
    const written: string[] = [];
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText: async (text: string) => written.push(text) } },
      configurable: true,
    });
    await mount({ text: TEXT }).click();

    expect(written).toEqual([TEXT]);
  });
});

describe("CopyButton reset timer", () => {
  test("restarts on a re-click", async () => {
    const view = mount({ text: TEXT, onCopy: stubCopy().onCopy });

    await view.click();
    jest.advanceTimersByTime(1500);
    await view.click();
    expect(jest.getTimerCount()).toBe(1);

    jest.advanceTimersByTime(1500);
    expect(view.button()["aria-label"]).toBe("Copied");
    jest.advanceTimersByTime(500);
    expect(view.button()["aria-label"]).toBe("Copy");
  });

  test("keeps a single timer when copies overlap", async () => {
    const view = mount({ text: TEXT, onCopy: stubCopy().onCopy });

    await Promise.all([view.click(), view.click()]);

    expect(jest.getTimerCount()).toBe(1);
  });

  test("is cancelled on unmount", async () => {
    const view = mount({ text: TEXT, onCopy: stubCopy().onCopy });
    await view.click();

    view.unmount();

    expect(jest.getTimerCount()).toBe(0);
  });

  test("is never started when unmounted while copying", async () => {
    const pending = Promise.withResolvers<boolean>();
    const view = mount({ text: TEXT, onCopy: stubCopy(() => pending.promise).onCopy });
    const click = view.click();

    view.unmount();
    pending.resolve(true);
    await click;

    expect(jest.getTimerCount()).toBe(0);
    expect(view.stateUpdates()).toBe(0);
  });
});
