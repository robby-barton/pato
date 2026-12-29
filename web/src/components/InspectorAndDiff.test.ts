import { describe, expect, test } from "bun:test";
import { cn } from "cn";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseUnifiedDiff } from "../lib/diff-utils.ts";
import type { UiRepoDiff, UiTaskItem, UiTaskLogDetail } from "../lib/types.ts";
import { classifyViewport, resolveDiffStyle } from "../lib/viewport.ts";
import { RepoDiffToolbar, RunDiffView } from "./RunDiffView.tsx";
import {
  FilterTabs,
  Inspector,
  LogFile,
  TASK_INSPECTOR_SHEET_CLASS,
} from "./TaskInspectorDrawer.tsx";
import { SHEET_CONTENT_CLASSES, Sheet } from "./ui/sheet.tsx";

const LONG_PATH = `web/src/${"deeply-nested/".repeat(12)}component.tsx`;

/** The class names of the first element whose opening tag matches. */
function classesOf(html: string, tag: RegExp): string[] {
  const opening = html.match(/<[a-z][^>]*>/g)?.find((element) => tag.test(element));
  return /class="([^"]*)"/.exec(opening ?? "")?.[1]?.split(" ") ?? [];
}

function expectClasses(classes: string[], expected: string[]) {
  for (const name of expected) expect(classes).toContain(name);
}

describe("task inspector drawer", () => {
  test("widens progressively, overriding the sheet's default width", () => {
    const merged = cn(SHEET_CONTENT_CLASSES, TASK_INSPECTOR_SHEET_CLASS).split(" ");
    expectClasses(merged, [
      "gap-0",
      "data-[side=right]:w-full",
      "data-[side=right]:sm:max-w-xl",
      "data-[side=right]:lg:max-w-2xl",
      "data-[side=right]:xl:max-w-3xl",
    ]);
    expect(merged).not.toContain("data-[side=right]:w-3/4");
    expect(merged).not.toContain("data-[side=right]:sm:max-w-sm");
  });

  const task: UiTaskItem = {
    id: "t7",
    title: "Handle foldables",
    instructions: "Do it",
    files: [LONG_PATH],
    approach_and_constraints: [],
    acceptance_criteria: [],
    state: {
      status: "failed",
      attempts: 2,
      last_error: "gate failed",
    } as UiTaskItem["state"],
  };
  const html = renderToStaticMarkup(
    createElement(
      Sheet,
      { open: true },
      createElement(Inspector, { runId: "run-1", task, subscribe: () => () => {} }),
    ),
  );

  test("caps the header so the logs keep their height on short viewports", () => {
    expectClasses(classesOf(html, /data-slot="sheet-header"/), [
      "shrink-0",
      "max-h-[38dvh]",
      "overflow-y-auto",
      "p-3",
      "pr-12",
      "sm:p-4",
      "sm:pr-12",
    ]);
    // Otherwise the flex column would squash the error instead of scrolling the header.
    expectClasses(classesOf(html, /role="alert"/), ["shrink-0", "max-h-32"]);
    expectClasses(classesOf(html, /data-slot="scroll-area"/), ["min-h-0", "flex-1"]);
  });

  test("truncates long file paths inside their badges", () => {
    expectClasses(classesOf(html, /data-slot="badge"[^>]*title="web\//), ["max-w-full"]);
    expect(html).toContain(`<span class="truncate">${LONG_PATH}</span>`);
  });

  test("keeps wrapped filter tabs from stretching", () => {
    const tabs = renderToStaticMarkup(
      createElement(FilterTabs, {
        label: "Attempt",
        value: "all",
        options: [
          ["all", "All"],
          ["3", "Attempt 3"],
        ],
        onChange: () => {},
      }),
    );
    const triggers = tabs.match(/<button[^>]*>/g) ?? [];
    expect(triggers).toHaveLength(2);
    for (const trigger of triggers) {
      const classes = classesOf(trigger, /button/);
      expect(classes).toContain("flex-none");
      expect(classes).not.toContain("flex-1");
    }
  });
});

describe("LogFile", () => {
  const log: UiTaskLogDetail = {
    filename: `${"t7-implementer-".repeat(10)}attempt-2.jsonl`,
    task: "t7",
    role: "implementer",
    attempt: 2,
    format: "jsonl",
    size: 2048,
    mtime: "2026-01-02T03:04:05Z",
    actual_model: null,
    model_status: "no_model_response",
    entries: [
      {
        index: 0,
        type: "tool_execution_start",
        timestamp: null,
        text: `[03:04:05] tool bash cat ${LONG_PATH}`,
      },
    ],
  };
  const html = renderToStaticMarkup(createElement(LogFile, { log }));

  test("breaks long filenames", () => {
    expect(html).toContain(log.filename);
    expectClasses(classesOf(html, /^<h4/), ["break-all"]);
  });

  test("contains tool calls within the drawer", () => {
    expectClasses(classesOf(html, /^<details/), ["min-w-0", "max-w-full", "overflow-hidden"]);
    expectClasses(classesOf(html, /^<pre/), ["whitespace-pre-wrap", "wrap-anywhere"]);
  });
});

describe("branch diff toolbar", () => {
  const repoDiff = (repo: string, featureBranch: string): UiRepoDiff => ({
    repo,
    path: `/work/${repo}`,
    base_branch: "main",
    feature_branch: featureBranch,
    available: true,
    diff: "",
  });
  const diffs = [repoDiff("api", "pato/a-very-long-feature-branch"), repoDiff("web", "pato/other")];
  const patch = "--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-old\n+new\n";

  function render(width: number, height: number) {
    return renderToStaticMarkup(
      createElement(RepoDiffToolbar, {
        diffs,
        selected: diffs[0]!,
        parsed: parseUnifiedDiff(patch),
        diffStyle: "split",
        canSplitDiff: classifyViewport(width, height).canSplitDiff,
        onRepoChange: () => {},
        onDiffStyleChange: () => {},
      }),
    );
  }

  test.each([
    [390, 844],
    [844, 390],
    [899, 700],
  ])("hides the layout switcher at %dx%d and stays unified", (width, height) => {
    const html = render(width, height);
    expect(html).not.toContain('aria-label="Diff layout"');
    expect(html).not.toContain(">Split</button>");
    expect(html).toContain('aria-label="Repo"');
    expect(html).toContain("1 file<");
    expect(resolveDiffStyle("split", classifyViewport(width, height).canSplitDiff)).toBe("unified");
  });

  test.each([
    [900, 700],
    [1440, 900],
  ])("offers both layouts at %dx%d with the preference selected", (width, height) => {
    const html = render(width, height);
    expect(html).toContain('aria-label="Diff layout"');
    expect(html).toContain(">Unified</button>");
    expect(html).toMatch(/aria-selected="true"[^>]*>Split<\/button>/);
    expect(resolveDiffStyle("split", classifyViewport(width, height).canSplitDiff)).toBe("split");
  });

  test("breaks long branch names", () => {
    expectClasses(classesOf(render(390, 844), /title="\/work\/api"/), ["min-w-0", "break-all"]);
  });

  test("RunDiffView server-renders its loading state with the viewport hook", () => {
    const html = renderToStaticMarkup(createElement(RunDiffView, { runId: "r", refreshKey: 0 }));
    expect(html).toContain("Loading diff…");
  });
});
