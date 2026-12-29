import { afterEach, describe, expect, test } from "bun:test";
import { createElement, type MouseEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHashRoute } from "../lib/router.ts";
import { AppHeader, AppHeaderBrand, PATO_DUCK_ASCII } from "./AppHeader.tsx";

const DUCK_LINES = ["    __", "  <(o )___", "   ( ._> /", "    `---'"];
const RUN_HASH = "#/runs/20260101-abc";

function renderHeader(hash: string): string {
  return renderToStaticMarkup(
    createElement(AppHeader, {
      route: parseHashRoute(hash),
      refreshKey: 0,
      onRefresh: () => {},
      streamStatus: "live",
    }),
  );
}

function unescapeHtml(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
}

describe("AppHeader brand markup", () => {
  test("wraps the duck and title in a link to Mission Control", () => {
    const html = renderHeader(RUN_HASH);
    const brand = /<a href="#\/" class="([^"]*)">(<pre[\s\S]*?)<\/a>/.exec(html);
    expect(brand?.[1]).toContain("cursor-pointer");
    expect(brand?.[1]).toContain("hover:bg-accent/50");
    expect(brand?.[1]).toContain("focus-visible:ring-2");
    expect(brand?.[2]).toContain(">Pato</span>");
    expect(brand?.[2]).toContain(">control plane</span>");
  });

  test("renders the decorative ASCII duck with its whitespace intact", () => {
    const pre = /<pre aria-hidden="true" class="([^"]*)">([\s\S]*?)<\/pre>/.exec(
      renderHeader("#/"),
    );
    for (const name of [
      "shrink-0",
      "select-none",
      "whitespace-pre",
      "leading-[1.15]",
      "font-mono",
      "text-[9px]",
    ]) {
      expect(pre?.[1]).toContain(name);
    }
    expect(unescapeHtml(pre?.[2] ?? "").split("\n")).toEqual(DUCK_LINES);
    expect(PATO_DUCK_ASCII.split("\n")).toEqual(DUCK_LINES);
  });

  test("keeps the breadcrumb, indicators, and Refresh button", () => {
    const html = renderHeader(RUN_HASH);
    expect(html).toContain('aria-label="Breadcrumb"');
    expect(html).toContain("20260101-abc");
    expect(html).toContain("Live");
    expect(html).toContain("Checking API");
    expect(html).toContain("Refresh</span></button>");
  });
});

describe("AppHeader responsive markup", () => {
  function classesOf(html: string, pattern: RegExp): string[] {
    return pattern.exec(html)?.[1]?.split(" ") ?? [];
  }

  test("sticks to the top with safe-area insets and a centred 1600px bar", () => {
    const html = renderHeader("#/");
    const header = classesOf(html, /^<header class="([^"]*)"/);
    for (const name of ["sticky", "top-0", "z-30", "safe-pt", "safe-px", "bg-card/95"]) {
      expect(header).toContain(name);
    }
    const bar = classesOf(html, /^<header [^>]*><div class="([^"]*)"/);
    for (const name of ["mx-auto", "w-full", "max-w-[1600px]", "flex-wrap", "px-3", "lg:px-6"]) {
      expect(bar).toContain(name);
    }
    // `safe-px` here would clash with the bar's own horizontal padding.
    expect(bar).not.toContain("safe-px");
  });

  test("hides the brand subtitle below sm", () => {
    const subtitle = classesOf(renderHeader("#/"), /<span class="([^"]*)">control plane</);
    expect(subtitle).toContain("hidden");
    expect(subtitle).toContain("sm:inline");
  });

  test("compacts the indicators to titled dots below md", () => {
    const html = renderHeader("#/");
    for (const label of ["Live", "Checking API"]) {
      const output = new RegExp(
        `<output title="${label}"[^>]*><span class="([^"]*)"></span><span class="sr-only md:not-sr-only">${label}</span></output>`,
      );
      expect(classesOf(html, output)).toContain("shrink-0");
    }
  });

  test("compacts Refresh to a titled icon below sm", () => {
    const html = renderHeader("#/");
    expect(html).toMatch(
      /<button [^>]*title="Refresh"[^>]*><svg [\s\S]*?<\/svg><span class="sr-only sm:not-sr-only">Refresh<\/span><\/button>/,
    );
  });

  test("wraps the breadcrumb to its own row below md and truncates the run ID", () => {
    const html = renderHeader(RUN_HASH);
    const nav = classesOf(html, /<nav aria-label="Breadcrumb" class="([^"]*)"/);
    for (const name of [
      "order-last",
      "basis-full",
      "min-w-0",
      "md:order-none",
      "md:basis-auto",
      "md:flex-1",
      "md:w-0",
    ]) {
      expect(nav).toContain(name);
    }
    expect(html).toContain('<span data-mono="true" class="truncate">20260101-abc</span>');
  });
});

describe("AppHeader brand click", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    globalThis.window = originalWindow;
  });

  function click(init: Partial<MouseEvent> = {}) {
    const location = { hash: RUN_HASH };
    globalThis.window = { location } as unknown as typeof globalThis.window;
    let navigations = 0;
    const brand = AppHeaderBrand({ onNavigate: () => navigations++ });
    brand.props.onClick({
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      ...init,
    });
    return { route: parseHashRoute(location.hash), navigations };
  }

  test("navigates from a run detail view back to Mission Control", () => {
    expect(click()).toEqual({ route: { view: "runs" }, navigations: 1 });
  });

  test.each([
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
    { button: 1 },
  ])("leaves modified or non-primary clicks to the browser: %o", (init) => {
    expect(click(init)).toEqual({
      route: { view: "run", runId: "20260101-abc" },
      navigations: 0,
    });
  });
});
