import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { classifyViewport, resolveDiffStyle, useViewport, type ViewportState } from "./viewport.ts";

type Case = [string, number, number, Omit<ViewportState, "width" | "height">];

function expected(
  tier: ViewportState["tier"],
  isShort: boolean,
  isPortrait: boolean,
  canSplitDiff: boolean,
): Case[3] {
  return { tier, isShort, isPortrait, canSplitDiff };
}

describe("classifyViewport", () => {
  test.each<Case>([
    ["iPhone portrait", 393, 852, expected("compact", false, true, false)],
    ["iPhone landscape", 844, 390, expected("medium", true, false, false)],
    ["Duo single screen", 540, 720, expected("compact", false, true, false)],
    ["Duo spanned", 1114, 720, expected("expanded", false, false, true)],
    ["narrow desktop split-screen", 768, 900, expected("medium", false, true, false)],
    ["standard desktop", 1280, 800, expected("expanded", false, false, true)],
    ["wide desktop", 1920, 1080, expected("wide", false, false, true)],
    ["ultrawide desktop", 3440, 1440, expected("wide", false, false, true)],
  ])("%s (%ix%i)", (_name, width, height, state) => {
    expect(classifyViewport(width, height)).toEqual({ width, height, ...state });
  });

  test.each([
    [639, "compact"],
    [640, "medium"],
    [1023, "medium"],
    [1024, "expanded"],
    [1439, "expanded"],
    [1440, "wide"],
  ] as const)("width %i is %s", (width, tier) => {
    expect(classifyViewport(width, 800).tier).toBe(tier);
  });

  test("allows split diffs from 900px and is short below 500px", () => {
    expect(classifyViewport(899, 800).canSplitDiff).toBe(false);
    expect(classifyViewport(900, 800).canSplitDiff).toBe(true);
    expect(classifyViewport(900, 499).isShort).toBe(true);
    expect(classifyViewport(900, 500).isShort).toBe(false);
  });

  test.each([0, -320, Number.NaN, Number.POSITIVE_INFINITY])(
    "normalizes an invalid dimension (%p) to 0",
    (invalid) => {
      expect(classifyViewport(invalid, 720)).toMatchObject({
        width: 0,
        height: 720,
        tier: "compact",
        canSplitDiff: false,
      });
      expect(classifyViewport(1114, invalid)).toMatchObject({ width: 1114, height: 0 });
    },
  );
});

describe("resolveDiffStyle", () => {
  test("forces unified when there is no room to split", () => {
    expect(resolveDiffStyle("split", false)).toBe("unified");
    expect(resolveDiffStyle("unified", false)).toBe("unified");
  });

  test("keeps the requested style when there is room", () => {
    expect(resolveDiffStyle("split", true)).toBe("split");
    expect(resolveDiffStyle("unified", true)).toBe("unified");
  });
});

function Probe() {
  const { width, height } = useViewport();
  return `${width}x${height}`;
}

describe("useViewport", () => {
  test("renders a 1280x800 viewport on the server", () => {
    expect(renderToStaticMarkup(createElement(Probe))).toBe("1280x800");
  });
});
