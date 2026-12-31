import { afterEach, describe, expect, mock, test } from "bun:test";
import { GitMerge } from "lucide-react";
import {
  type ComponentProps,
  createElement,
  Fragment,
  isValidElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PR_MERGE_METHODS } from "../lib/actions-utils.ts";
import { ConfirmDialog, loadPrCapabilities, MergePrDialog } from "./RunActionBar.tsx";
import { DialogContent } from "./ui/dialog.tsx";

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

function mergePrDialog(overrides: Partial<ComponentProps<typeof MergePrDialog>> = {}) {
  return MergePrDialog({
    open: true,
    onOpenChange: () => {},
    shortId: "k3x9",
    pending: false,
    disabled: false,
    error: null,
    onConfirm: () => {},
    method: "rebase",
    onMethodChange: () => {},
    deleteBranch: false,
    onDeleteBranchChange: () => {},
    ...overrides,
  });
}

function fields(overrides?: Parameters<typeof mergePrDialog>[0]) {
  return createElement(Fragment, null, mergePrDialog(overrides).props.children);
}

function contentProps(props: ComponentProps<typeof ConfirmDialog>) {
  return findElement(ConfirmDialog(props), DialogContent);
}

/** Runs the merge PR modal's auto-focus handler, as wired to `DialogContent`. */
function openAutoFocus(currentTarget: unknown) {
  const element = mergePrDialog();
  expect(element.type).toBe(ConfirmDialog);
  const handler = contentProps(element.props)?.onOpenAutoFocus as (event: Event) => void;
  expect(handler).toBeFunction();
  const preventDefault = mock();
  handler({ preventDefault, currentTarget } as unknown as Event);
  return preventDefault;
}

describe("MergePrDialog auto focus", () => {
  test("prevents the default and focuses the dialog content without scrolling", () => {
    const focus = mock();
    const preventDefault = openAutoFocus({ focus });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
  });

  test.each([
    ["null", null],
    ["without focus", {}],
    ["with a non-callable focus", { focus: true }],
  ])("still prevents the default when currentTarget is %s", (_name, currentTarget) => {
    expect(openAutoFocus(currentTarget)).toHaveBeenCalledTimes(1);
  });
});

describe("MergePrDialog fields", () => {
  test("renders every merge strategy without auto focus", () => {
    const html = renderToStaticMarkup(fields());
    expect(html).toContain("Merge strategy");
    expect(html.toLowerCase()).not.toContain("autofocus");
    const options = [...html.matchAll(/<option value="([^"]*)"( selected="")?>([^<]*)</g)];
    expect(options.map(([, value, , label]) => ({ value, label }))).toEqual(
      PR_MERGE_METHODS.map(({ value, label }) => ({ value: String(value), label })),
    );
    expect(options.filter(([, , selected]) => selected).map(([, value]) => value)).toEqual([
      "rebase",
    ]);
  });

  test("reports strategy and delete-branch changes and submits", () => {
    const onMethodChange = mock();
    const onDeleteBranchChange = mock();
    const onConfirm = mock();
    const { props } = mergePrDialog({ onMethodChange, onDeleteBranchChange, onConfirm });
    const select = findElement(props.children, "select") as ComponentProps<"select">;
    select.onChange?.({ target: { value: "merge" } } as never);
    expect(onMethodChange.mock.calls).toEqual([["merge"]]);
    const [, checkbox] = props.children as [unknown, { props: AnyProps }];
    expect(checkbox.props).toMatchObject({
      label: "Delete remote branch (--delete-branch)",
      checked: false,
      onChange: onDeleteBranchChange,
    });
    expect(props.onConfirm).toBe(onConfirm);
  });
});

describe("MergePrDialog admin bypass", () => {
  const LABEL = "Admin bypass (--admin)";
  const HELP = "Bypass review rulesets once required CI checks pass.";

  /** The admin checkbox is the only one that can be checked while delete-branch is off. */
  function checkedBoxes(overrides: Parameters<typeof mergePrDialog>[0]) {
    return renderToStaticMarkup(fields(overrides)).match(/<input[^>]*checked=""/g) ?? [];
  }

  test("offers an unchecked checkbox with helper text to admins", () => {
    const html = renderToStaticMarkup(fields({ canAdmin: true }));
    expect(html).toContain(LABEL);
    expect(html).toContain(HELP);
    expect(checkedBoxes({ canAdmin: true })).toHaveLength(0);
    expect(checkedBoxes({ canAdmin: true, admin: true })).toHaveLength(1);
  });

  test.each([
    ["false", { canAdmin: false, admin: true }],
    ["omitted", {}],
  ])("is hidden when canAdmin is %s", (_name, overrides) => {
    const html = renderToStaticMarkup(fields(overrides));
    expect(html).not.toContain(LABEL);
    expect(html).not.toContain(HELP);
    expect(mergePrDialog(overrides).props.confirmDisabled).toBeUndefined();
  });

  test("reports changes and follows the disabled state", () => {
    const onAdminChange = mock();
    const { props } = mergePrDialog({ canAdmin: true, disabled: true, onAdminChange });
    const wrapper = findElement(props.children, "div");
    const [checkbox] = (wrapper?.children ?? []) as [{ props: AnyProps }];
    expect(checkbox.props).toMatchObject({ label: LABEL, checked: false, disabled: true });
    (checkbox.props.onChange as (checked: boolean) => void)(true);
    expect(onAdminChange.mock.calls).toEqual([[true]]);
  });

  test("shows a preflight error in the dialog alert", () => {
    const error = "Required checks are not green: build (pending), lint (failing)";
    const element = mergePrDialog({ canAdmin: true, admin: true, error });
    // A direct child of the content, unlike the helper text nested among the fields.
    const content = contentProps(element.props)?.children as ReactNode[];
    const alert = content.find((child) => isValidElement(child) && child.type === "p");
    expect(alert).toMatchObject({ props: { role: "alert", children: error } });
  });
});

describe("loadPrCapabilities", () => {
  const realFetch = globalThis.fetch;
  let requests: Array<{ url: string; signal: AbortSignal }> = [];

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  function stubFetch(respond: () => Response) {
    requests = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), signal: init!.signal! });
      return respond();
    }) as typeof fetch;
  }

  /** Lets the stubbed request and its body settle. */
  const settle = () => new Promise<void>((done) => setImmediate(done));

  test.each([
    ["an admin", () => Response.json({ canAdmin: true }), true],
    ["a non-admin", () => Response.json({ canAdmin: false }), false],
    ["an HTTP error", () => Response.json({ error: "Run not found" }, { status: 404 }), false],
    [
      "a network failure",
      (): Response => {
        throw new TypeError("fetch failed");
      },
      false,
    ],
  ])("reports %s", async (_name, respond, expected) => {
    stubFetch(respond);
    const onResult = mock();
    const stop = loadPrCapabilities("run-7", onResult);
    await settle();

    expect(requests.map(({ url }) => url)).toEqual(["/api/runs/run-7/pr/capabilities"]);
    expect(onResult.mock.calls).toEqual([[expected]]);
    stop();
  });

  test("cleanup aborts the request and drops its stale result", async () => {
    stubFetch(() => Response.json({ canAdmin: true }));
    const onResult = mock();
    loadPrCapabilities("run-7", onResult)();
    await settle();

    expect(requests.map(({ signal }) => signal.aborted)).toEqual([true]);
    expect(onResult).not.toHaveBeenCalled();
  });
});

describe("ConfirmDialog auto focus", () => {
  test("keeps the Radix default when onOpenAutoFocus is omitted", () => {
    const props = contentProps({
      open: true,
      onOpenChange: () => {},
      title: "Merge run k3x9",
      description: "Merge the run's feature branch into its base branch.",
      confirmLabel: "Merge",
      icon: GitMerge,
      pending: false,
      error: null,
      onConfirm: () => {},
    });
    expect(props).toBeDefined();
    expect(props?.onOpenAutoFocus).toBeUndefined();
  });
});
