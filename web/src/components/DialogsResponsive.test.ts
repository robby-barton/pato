import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PruneRunsResponse } from "../lib/types.ts";
import { AutoApproveField, AutoPrField, FIELD_CLASSES, planDescription } from "./NewPlanDialog.tsx";
import { AGE_INPUT_CLASSES, AGE_LABEL_CLASSES, PreviewPanel } from "./PruneRunsDialog.tsx";
import { DIALOG_CONTENT_CLASSES, DialogHeader } from "./ui/dialog.tsx";
import { SHEET_CLOSE_CLASSES, SHEET_CONTENT_CLASSES } from "./ui/sheet.tsx";

function expectClasses(classes: string | undefined, expected: string[]) {
  const names = classes?.split(" ") ?? [];
  for (const name of expected) expect(names).toContain(name);
}

describe("Dialog responsive classes", () => {
  test("caps the content to the dynamic viewport minus safe-area insets", () => {
    expectClasses(DIALOG_CONTENT_CLASSES, [
      "max-h-[calc(100dvh-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px)-1.5rem)]",
      "max-w-[calc(100vw-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px)-1.5rem)]",
      "overflow-y-auto",
      "overscroll-contain",
    ]);
  });

  test("does not scale-animate on open so 16px inputs stay >= 16px on iOS", () => {
    const names = DIALOG_CONTENT_CLASSES.split(" ");
    expect(names).not.toContain("data-open:zoom-in-95");
    expect(names).not.toContain("data-closed:zoom-out-95");
  });

  test("reserves room for the close button in the header", () => {
    const html = renderToStaticMarkup(createElement(DialogHeader, { className: "text-left" }));
    expectClasses(/class="([^"]*)"/.exec(html)?.[1], ["pr-8", "text-left"]);
  });
});

describe("Sheet responsive classes", () => {
  test.each([
    ["left", "pl"],
    ["right", "pr"],
  ])("sizes the %s sheet to the dynamic viewport inside the safe area", (side, padding) => {
    expectClasses(SHEET_CONTENT_CLASSES, [
      `data-[side=${side}]:h-dvh`,
      `data-[side=${side}]:pt-[env(safe-area-inset-top,0px)]`,
      `data-[side=${side}]:pb-[env(safe-area-inset-bottom,0px)]`,
      `data-[side=${side}]:${padding}-[env(safe-area-inset-${side},0px)]`,
    ]);
  });

  test("offsets the close button by the top and right insets", () => {
    expectClasses(SHEET_CLOSE_CLASSES, [
      "top-[calc(env(safe-area-inset-top,0px)+0.75rem)]",
      "right-[calc(env(safe-area-inset-right,0px)+0.75rem)]",
    ]);
  });
});

describe("modal form fields", () => {
  test.each([
    ["New Plan fields", FIELD_CLASSES],
    ["Prune age input", AGE_INPUT_CLASSES],
  ])("%s use 16px text on touch devices so iOS does not zoom", (_name, classes) => {
    expectClasses(classes, ["text-base", "pointer-fine:text-sm"]);
  });

  test("stacks the age label on phones without flexing the input vertically", () => {
    expectClasses(AGE_LABEL_CLASSES, [
      "flex-col",
      "items-stretch",
      "gap-1",
      "sm:flex-row",
      "sm:items-center",
      "sm:gap-2",
    ]);
    expectClasses(AGE_INPUT_CLASSES, ["h-8", "sm:flex-1"]);
    expect(AGE_INPUT_CLASSES.split(" ")).not.toContain("flex-1");
  });
});

describe("New Plan auto-approve", () => {
  const render = (checked: boolean, enabledGlobally: boolean) =>
    renderToStaticMarkup(
      createElement(AutoApproveField, { checked, enabledGlobally, onChange: () => {} }),
    );

  test("renders a labeled checkbox reflecting the effective value", () => {
    const on = render(true, false);
    expect(on).toContain("Auto-approve plan");
    expect(on).toContain('type="checkbox"');
    expect(on).toContain('checked=""');
    expectClasses(/<input[^>]*class="([^"]*)"/.exec(on)?.[1], ["size-4", "accent-primary"]);
    expect(render(false, true)).not.toContain('checked=""');
  });

  test("notes the global default only when it is enabled", () => {
    expect(render(false, true)).toContain("(enabled globally)");
    expect(render(true, false)).not.toContain("(enabled globally)");
  });

  test("describes whether execution waits for approval", () => {
    expect(planDescription(true)).toContain("starts automatically once planning finishes");
    expect(planDescription(false)).toContain("waits for your approval");
  });
});

describe("New Plan auto-create PRs", () => {
  const render = (checked: boolean, enabledGlobally: boolean) =>
    renderToStaticMarkup(
      createElement(AutoPrField, { checked, enabledGlobally, onChange: () => {} }),
    );

  test("renders a labeled checkbox reflecting the effective value", () => {
    const on = render(true, false);
    expect(on).toMatch(/<label[^>]*><input[^>]*\/>Auto-create PRs/);
    expect(on).toContain('type="checkbox"');
    expect(on).toContain('checked=""');
    expectClasses(/<input[^>]*class="([^"]*)"/.exec(on)?.[1], ["size-4", "accent-primary"]);
    expect(render(false, true)).not.toContain('checked=""');
  });

  test("notes the global default only when it is enabled", () => {
    expect(render(false, true)).toContain("(enabled globally)");
    expect(render(true, false)).not.toContain("(enabled globally)");
  });

  test("hints that it applies to repos with valid remotes", () => {
    expect(render(false, false)).toContain("repos with valid remotes");
  });
});

describe("Prune preview list", () => {
  const result: PruneRunsResponse = {
    ok: true,
    dry_run: true,
    nothing_to_prune: false,
    runs: [
      {
        run_id: "20260101-000000-a-very-long-run-identifier",
        short_id: "k3x9",
        status: "merged",
        run_dir: "/repo/.pato/runs/20260101-000000-a-very-long-run-identifier",
        bytes: 2048,
      },
    ],
    worktrees_count: 2,
    branches_count: 3,
    warnings: [],
    summary: {
      runs_pruned: 1,
      orphan_dirs_removed: 0,
      worktrees_removed: 2,
      branches_deleted: 3,
      bytes_reclaimed: 4096,
      reclaimed_human: "4.0 KB",
    },
  };
  const html = renderToStaticMarkup(createElement(PreviewPanel, { preview: { result } }));

  function classesBefore(text: string): string | undefined {
    return new RegExp(`class="([^"]*)"[^<>]*>${text}<`).exec(html)?.[1];
  }

  test("uses a shorter scrolling list on phones", () => {
    expectClasses(/<ul class="([^"]*)"/.exec(html)?.[1], [
      "max-h-48",
      "sm:max-h-60",
      "overflow-y-auto",
    ]);
  });

  test("truncates only the run id", () => {
    expectClasses(classesBefore("k3x9"), ["shrink-0"]);
    expectClasses(classesBefore("Merged"), ["shrink-0"]);
    expectClasses(classesBefore("2\\.0 KB"), ["shrink-0"]);
    expectClasses(classesBefore(result.runs[0]!.run_id), ["min-w-0", "flex-1", "truncate"]);
  });
});
