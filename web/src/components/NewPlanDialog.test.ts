import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DiscoveredRepo } from "../lib/types.ts";
import { NewPlanForm } from "./NewPlanDialog.tsx";
import { RepoPicker } from "./RepoPicker.tsx";
import { Dialog } from "./ui/dialog.tsx";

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
