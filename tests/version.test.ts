import { describe, expect, test } from "bun:test";
import pkg from "../package.json" with { type: "json" };
import { formatVersionString, getBuildInfo } from "../src/version.ts";

describe("getBuildInfo", () => {
  test("returns dev-mode defaults without build-time defines", () => {
    expect(getBuildInfo()).toEqual({
      version: pkg.version,
      channel: "dev",
      commit: "dev",
      buildDate: null,
    });
  });

  test("applies overrides on top of the defaults", () => {
    expect(getBuildInfo({ channel: "local", commit: "a1b2c3d" })).toEqual({
      version: pkg.version,
      channel: "local",
      commit: "a1b2c3d",
      buildDate: null,
    });
  });
});

describe("formatVersionString", () => {
  test("formats the current dev build by default", () => {
    expect(formatVersionString()).toBe(`pato ${pkg.version} (dev)`);
  });

  test("omits channel and commit for stable", () => {
    const info = getBuildInfo({ version: "1.2.3", channel: "stable", commit: "f00dbab" });
    expect(formatVersionString(info)).toBe("pato 1.2.3");
  });

  test("includes channel and commit for local", () => {
    const info = getBuildInfo({ version: "2.3.4", channel: "local", commit: "a1b2c3d" });
    expect(formatVersionString(info)).toBe("pato 2.3.4 (local, a1b2c3d)");
  });

  test("includes channel and commit for unstable", () => {
    const info = getBuildInfo({ version: "3.4.5", channel: "unstable", commit: "9e8d7c6" });
    expect(formatVersionString(info)).toBe("pato 3.4.5 (unstable, 9e8d7c6)");
  });

  test("shows only the channel when the commit is empty", () => {
    const info = getBuildInfo({ version: "4.5.6", channel: "unstable", commit: "" });
    expect(formatVersionString(info)).toBe("pato 4.5.6 (unstable)");
  });
});
