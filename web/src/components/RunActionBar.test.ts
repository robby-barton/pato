import { describe, expect, mock, test } from "bun:test";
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
import { ConfirmDialog, MergePrDialog } from "./RunActionBar.tsx";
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
  function fields(overrides?: Parameters<typeof mergePrDialog>[0]) {
    return createElement(Fragment, null, mergePrDialog(overrides).props.children);
  }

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
