import { describe, expect, mock, test } from "bun:test";
import {
  type ComponentProps,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
