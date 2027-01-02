import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { formatTimestamp } from "../lib/format.ts";
import type { UiRunSummary } from "../lib/types.ts";
import { RunCard, RunsList } from "./MissionControl.tsx";

const RUN: UiRunSummary = {
  id: "20261229-090000-fix the parser",
  short_id: "q7m2",
  goal: "Teach the parser about trailing commas",
  status: "running",
  display_status: "running",
  stage: "verifying",
  repos: { api: "/src/api", docs: "/src/docs" },
  repo_label: "api, docs",
  repo_root: null,
  wave_count: 2,
  task_counts: {
    total: 17,
    pending: 1,
    running: 2,
    verifying: 1,
    investigating: 1,
    reviewing: 1,
    merged: 6,
    failed: 0,
    blocked: 3,
    skipped: 2,
  },
  started_at: "2026-12-29T09:00:00Z",
  updated_at: "2026-12-29T11:34:56Z",
  merged_at: null,
};
const HREF = "#/runs/20261229-090000-fix%20the%20parser";

const listHtml = renderToStaticMarkup(
  createElement(RunsList, { runs: [RUN], onPruned: () => {}, onPlanCreated: () => {} }),
);

/** Class names of every element in `html`, one list per element. */
function classLists(html: string): string[][] {
  return [...html.matchAll(/class="([^"]*)"/g)].map((match) => match[1]!.split(" "));
}

function expectElement(html: string, expected: string[]) {
  expect(classLists(html)).toContainEqual(expect.arrayContaining(expected));
}

describe("Mission Control toolbar", () => {
  test("scrolls the filter tabs inside their own container", () => {
    const wrapper = /<div class="([^"]*)"><div [^>]*role="tablist"[^>]*>/.exec(listHtml);
    expect(wrapper?.[1]?.split(" ")).toEqual(
      expect.arrayContaining(["max-w-full", "overflow-x-auto"]),
    );
    const tabList = /<div [^>]*role="tablist"[^>]*>/.exec(listHtml)?.[0] ?? "";
    expectElement(tabList, ["w-max"]);
  });
});

describe("RunCard", () => {
  const html = renderToStaticMarkup(createElement(RunCard, { run: RUN }));

  test("is a single link to the run with no nested click targets", () => {
    expect(html.startsWith(`<a href="${HREF}"`)).toBe(true);
    expect(html.match(/<a |<button/g)).toHaveLength(1);
  });

  test("summarizes the run", () => {
    for (const text of [
      ">q7m2<",
      ">Running<",
      ">Verifying<",
      `>${RUN.goal}<`,
      `>${RUN.id}<`,
      "2 waves · 6/17 tasks",
      ">5 active<",
      ">3 blocked<",
      ">api<",
      ">docs<",
    ]) {
      expect(html.replaceAll("<!-- -->", "")).toContain(text);
    }
    for (const value of [RUN.started_at, RUN.updated_at]) {
      expect(html).toContain(`<time dateTime="${value}">${formatTimestamp(value)}</time>`);
    }
  });

  test("clamps the goal and truncates the full id", () => {
    expectElement(html, ["line-clamp-2"]);
    expectElement(html, ["truncate", "font-mono"]);
  });
});

describe("pull request badges", () => {
  const url = "https://github.com/acme/api/pull/78";
  const run: UiRunSummary = { ...RUN, pr: { url, number: 78, state: "draft" } };

  test("keeps the card a single link while showing the PR", () => {
    const html = renderToStaticMarkup(createElement(RunCard, { run }));
    expect(html.match(/<a |<button/g)).toHaveLength(1);
    expect(html).toContain(">PR #78<");
    expect(html).toContain(">Draft<");
    expect(html).not.toContain(url);
  });

  test("links the PR once, from the table row", () => {
    const html = renderToStaticMarkup(
      createElement(RunsList, { runs: [run], onPruned: () => {}, onPlanCreated: () => {} }),
    );
    expect(html.split(`href="${url}" target="_blank" rel="noopener noreferrer"`)).toHaveLength(2);
    expect(html.indexOf(`href="${url}"`)).toBeGreaterThan(html.indexOf("<table"));
  });

  test("shows no PR badge for a run without one", () => {
    expect(listHtml).not.toContain("PR #");
  });
});

describe("sync badge", () => {
  const badge = /<span data-slot="badge"[^>]*text-sky-300[^>]*>Syncing<\/span>/g;

  function render(sync_status?: UiRunSummary["sync_status"]) {
    // A completed run, so that no status or stage badge is sky-colored itself.
    const run: UiRunSummary = { ...RUN, status: "completed", display_status: "completed" };
    const runs = [{ ...run, sync_status }];
    return {
      card: renderToStaticMarkup(createElement(RunCard, { run: runs[0]! })),
      list: renderToStaticMarkup(
        createElement(RunsList, { runs, onPruned: () => {}, onPlanCreated: () => {} }),
      ),
    };
  }

  test("marks the card and the table row of a syncing run", () => {
    const { card, list } = render("running");
    expect(card.match(badge)).toHaveLength(1);
    // The list holds both the card and the table row.
    expect(list.match(badge)).toHaveLength(2);
  });

  test.each([undefined, "completed", "failed"] as const)("is absent for a %s sync", (status) => {
    const { card, list } = render(status);
    expect(card).not.toContain("Syncing");
    expect(list).not.toContain("Syncing");
  });
});

describe("responsive runs layout", () => {
  test("shows a single-column card list below lg", () => {
    expectElement(listHtml, ["flex", "flex-col", "gap-2.5", "lg:hidden"]);
  });

  test("never lays runs out in a grid at any width", () => {
    const gridClasses = classLists(listHtml)
      .flat()
      .filter((name) => /(^|:)(inline-)?grid($|-cols-)/.test(name));
    expect(gridClasses).toEqual([]);
  });

  test("shows a fluid table from lg up", () => {
    expectElement(listHtml, ["hidden", "lg:block"]);
    expectElement(listHtml, ["w-full", "table-fixed"]);
    expect(listHtml).not.toContain("min-w-5xl");
    const widths = [...listHtml.matchAll(/<th [^>]*class="([^"]*)"/g)].map((match) =>
      match[1]!.split(" ").filter((name) => /^(xl:)?w-/.test(name)),
    );
    expect(widths).toEqual([
      ["w-40", "xl:w-48"],
      [],
      ["w-36", "xl:w-40"],
      ["w-28", "xl:w-36"],
      ["w-36", "xl:w-44"],
      ["w-36", "xl:w-44"],
    ]);
  });

  test("links both the card and the table row to the run", () => {
    expect(listHtml.split(`href="${HREF}"`)).toHaveLength(3);
  });
});
