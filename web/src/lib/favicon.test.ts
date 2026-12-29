import { describe, expect, test } from "bun:test";
import { PATO_DUCK_ASCII } from "../components/AppHeader.tsx";

const indexHtml = await Bun.file(new URL("../../index.html", import.meta.url)).text();
const svg = await Bun.file(new URL("../../public/favicon.svg", import.meta.url)).text();

describe("favicon", () => {
  test("index.html links the SVG icon in <head>", () => {
    const head = indexHtml.match(/<head>([\s\S]*?)<\/head>/)?.[1];

    expect(head).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg" />');
  });

  test("is a standalone square SVG with an opaque dark rounded background", () => {
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">')).toBe(
      true,
    );
    expect(svg.trimEnd().endsWith("</svg>")).toBe(true);
    expect(svg).toContain('<rect width="64" height="64" rx="12" fill="#0f172a"/>');
    expect(svg).toContain('xml:space="preserve"');
    expect(svg).toContain('style="white-space:pre"');
    expect(svg).toMatch(/font-family="[^"]*monospace"/);
  });

  test("renders the header duck with the shared indent removed", () => {
    const escaped = [...svg.matchAll(/<tspan\b[^>]*>([^<]*)<\/tspan\s*>/g)].map((m) => m[1]!);
    const rendered = escaped.map((line) => line.replaceAll("&lt;", "<").replaceAll("&gt;", ">"));
    const duck = PATO_DUCK_ASCII.split("\n");

    expect(escaped.join("")).not.toContain(">");
    expect(duck.every((line) => line.startsWith("  "))).toBe(true);
    expect(rendered).toEqual(duck.map((line) => line.slice(2)));
  });
});
