import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BuildInfo, getBuildInfo } from "../version.ts";
import {
  commitsMatch,
  compareReleaseWithBuild,
  compareSemver,
  findAssetChecksum,
  formatBuildLabel,
  formatReleaseLabel,
  isHomebrewManagedPath,
  normalizeVersionTag,
  parseChecksums,
  parseSemver,
  ReleaseMetadataSchema,
  resolveAssetName,
  resolveUpgradeTarget,
} from "./core.ts";

const FULL_SHA = "bbbb222cccc333dddd444eeee555ffff66667777";

function build(overrides: Partial<BuildInfo> = {}): BuildInfo {
  return getBuildInfo({ version: "0.2.0", channel: "stable", commit: "aaaa111", ...overrides });
}

function release(overrides: Record<string, unknown> = {}) {
  return ReleaseMetadataSchema.parse({
    version: "0.2.0",
    channel: "stable",
    tag: "v0.2.0",
    ...overrides,
  });
}

const unstableRelease = release({
  channel: "unstable",
  tag: "unstable",
  commit: FULL_SHA,
  shortCommit: "bbbb222",
});

describe("ReleaseMetadataSchema", () => {
  test("defaults omitted fields and rejects unknown channels", () => {
    expect(release().assets).toEqual([]);
    expect(release().commit).toBeUndefined();
    expect(() => release({ channel: "local" })).toThrow();
  });
});

describe("normalizeVersionTag", () => {
  test("trims and adds a leading v only when absent", () => {
    expect(normalizeVersionTag("0.1.0")).toBe("v0.1.0");
    expect(normalizeVersionTag("  v0.1.5\n")).toBe("v0.1.5");
  });

  test.each(["", "   ", "0.1 .0", "v1/2", "..", "v0..1"])("rejects %j", (raw) => {
    expect(() => normalizeVersionTag(raw)).toThrow("Invalid version tag");
  });
});

describe("resolveUpgradeTarget", () => {
  test.each([
    [{ stable: true, unstable: true }, "--stable and --unstable"],
    [{ version: "0.1.0", unstable: true }, "--unstable and --version"],
    [{ version: "0.1.0", stable: true }, "--stable and --version"],
  ])("rejects conflicting flags %j", (flags, named) => {
    expect(() => resolveUpgradeTarget(flags, build())).toThrow(`Conflicting flags: ${named}`);
  });

  test("honors explicit flags over the build channel", () => {
    const unstable = build({ channel: "unstable" });
    expect(resolveUpgradeTarget({ stable: true }, unstable)).toEqual({ kind: "stable" });
    expect(resolveUpgradeTarget({ unstable: true }, build())).toEqual({ kind: "unstable" });
    expect(resolveUpgradeTarget({ version: "0.1.0" }, unstable)).toEqual({
      kind: "version",
      tag: "v0.1.0",
    });
  });

  test("defaults to the unstable channel only for unstable builds", () => {
    expect(resolveUpgradeTarget({}, build({ channel: "unstable" }))).toEqual({ kind: "unstable" });
    for (const channel of ["stable", "local", "dev"] as const) {
      expect(resolveUpgradeTarget({ check: true }, build({ channel }))).toEqual({ kind: "stable" });
    }
  });
});

describe("resolveAssetName", () => {
  test("maps supported platforms and architectures", () => {
    expect(resolveAssetName("linux", "x64")).toBe("pato-linux-x64");
    expect(resolveAssetName("darwin", "arm64")).toBe("pato-darwin-arm64");
  });

  test("rejects unsupported platforms and architectures", () => {
    expect(() => resolveAssetName("win32", "x64")).toThrow("Unsupported operating system: win32");
    expect(() => resolveAssetName("linux", "ia32")).toThrow("Unsupported architecture: ia32");
  });
});

describe("semver and commit comparison", () => {
  test("parses major.minor.patch with an optional v", () => {
    expect(parseSemver("v1.2.3")).toEqual([1, 2, 3]);
    expect(parseSemver("4.5.6")).toEqual([4, 5, 6]);
    expect(parseSemver("1.2")).toBeNull();
    expect(parseSemver("unstable")).toBeNull();
  });

  test("orders versions numerically by component precedence", () => {
    expect(compareSemver("0.10.0", "0.9.0")).toBe(1);
    expect(compareSemver("1.0.0", "0.9.9")).toBe(1);
    expect(compareSemver("0.1.9", "0.2.0")).toBe(-1);
    expect(compareSemver("v0.2.1", "0.2.1")).toBe(0);
    expect(() => compareSemver("0.1.0", "nightly")).toThrow('"nightly"');
  });

  test("matches full SHAs and short prefixes of at least 7 characters", () => {
    expect(commitsMatch(FULL_SHA, FULL_SHA)).toBe(true);
    expect(commitsMatch("bbbb222", FULL_SHA)).toBe(true);
    expect(commitsMatch("BBBB222C", FULL_SHA, "bbbb222")).toBe(true);
    expect(commitsMatch(FULL_SHA, undefined, "bbbb222")).toBe(true);
    expect(commitsMatch("bbbb22", FULL_SHA)).toBe(false);
    expect(commitsMatch("aaaa111", FULL_SHA, "bbbb222")).toBe(false);
    expect(commitsMatch("dev", FULL_SHA, "bbbb222")).toBe(false);
    expect(commitsMatch("bbbb222")).toBe(false);
  });
});

describe("release labels", () => {
  test("includes channel and commit for non-stable builds and releases", () => {
    expect(formatBuildLabel(build())).toBe("0.2.0");
    expect(formatBuildLabel(build({ channel: "unstable" }))).toBe("0.2.0 (unstable, aaaa111)");
    expect(formatBuildLabel(build({ channel: "dev", commit: "dev" }))).toBe("0.2.0 (dev)");
    expect(formatReleaseLabel(release())).toBe("0.2.0");
    expect(formatReleaseLabel(unstableRelease)).toBe("0.2.0 (unstable, bbbb222)");
  });
});

describe("compareReleaseWithBuild", () => {
  const stable = { kind: "stable" } as const;
  const pinned = { kind: "version", tag: "v0.2.0" } as const;
  const unstable = { kind: "unstable" } as const;

  test.each([
    ["0.1.0", false, false],
    ["0.2.0", true, true],
    // A newer local build is current for the stable channel but not for a pinned version.
    ["0.3.0", true, false],
  ])("compares stable build %s against release 0.2.0", (version, onStable, onPinned) => {
    const info = build({ version });
    expect(compareReleaseWithBuild(stable, info, release()).upToDate).toBe(onStable);
    expect(compareReleaseWithBuild(pinned, info, release()).upToDate).toBe(onPinned);
  });

  test.each(["unstable", "local", "dev"] as const)(
    "switching from %s to a stable release always updates",
    (channel) => {
      const info = build({ channel });
      expect(compareReleaseWithBuild(stable, info, release()).upToDate).toBe(false);
      expect(compareReleaseWithBuild(pinned, info, release()).upToDate).toBe(false);
    },
  );

  test("compares unstable builds by commit", () => {
    for (const commit of [FULL_SHA, "bbbb222"]) {
      const info = build({ channel: "unstable", commit });
      expect(compareReleaseWithBuild(unstable, info, unstableRelease).upToDate).toBe(true);
    }
    const old = build({ channel: "unstable" });
    expect(compareReleaseWithBuild(unstable, old, unstableRelease)).toEqual({
      upToDate: false,
      currentLabel: "0.2.0 (unstable, aaaa111)",
      targetLabel: "0.2.0 (unstable, bbbb222)",
    });
  });

  test("switching from stable to unstable updates even on the same commit", () => {
    const info = build({ commit: "bbbb222" });
    expect(compareReleaseWithBuild(unstable, info, unstableRelease).upToDate).toBe(false);
  });
});

describe("checksums", () => {
  const gnu = "a".repeat(64);
  const binary = "B".repeat(64);
  const content = `${gnu}  pato-linux-x64\n\n${binary} *pato-darwin-arm64\r\n`;

  test("parses text and binary entries with lowercase digests", () => {
    expect(parseChecksums(content)).toEqual(
      new Map([
        ["pato-linux-x64", gnu],
        ["pato-darwin-arm64", "b".repeat(64)],
      ]),
    );
    expect(findAssetChecksum(content, "pato-darwin-arm64")).toBe("b".repeat(64));
  });

  test.each([
    "not a checksum",
    `${"a".repeat(63)}  pato-linux-x64`,
    `${"g".repeat(64)}  pato-linux-x64`,
    `${gnu} pato-linux-x64`,
    gnu,
  ])("rejects malformed line %j", (line) => {
    expect(() => parseChecksums(`${content}${line}\n`)).toThrow("Malformed checksums.txt line 4");
  });

  test("requires an exact filename match", () => {
    const nearMisses = `${gnu}  pato-linux-x64.sig\n${gnu}  dist/pato-linux-x64\n`;
    expect(() => findAssetChecksum(nearMisses, "pato-linux-x64")).toThrow(
      "pato-linux-x64 is not listed in checksums.txt",
    );
  });
});

describe("isHomebrewManagedPath", () => {
  const identity = (path: string) => path;

  test.each([
    "/opt/homebrew/bin/pato",
    "/usr/local/Cellar/pato/0.1.0/bin/pato",
    "/home/linuxbrew/.linuxbrew/bin/pato",
  ])("detects %s", (path) => {
    expect(isHomebrewManagedPath(path, identity)).toBe(true);
  });

  test("checks the symlink target rather than the link", () => {
    const toCellar = () => "/usr/local/Cellar/pato/0.1.0/bin/pato";
    expect(isHomebrewManagedPath("/usr/local/bin/pato", toCellar)).toBe(true);
    const outOfBrew = () => "/home/dev/.local/bin/pato";
    expect(isHomebrewManagedPath("/opt/homebrew/bin/pato", outOfBrew)).toBe(false);
  });

  test("falls back to the given path when it cannot be resolved", () => {
    const fail = () => {
      throw new Error("ENOENT");
    };
    expect(isHomebrewManagedPath("/opt/homebrew/bin/pato", fail)).toBe(true);
    expect(isHomebrewManagedPath("/home/dev/.local/bin/pato", fail)).toBe(false);
  });

  test("resolves real symlinks by default", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "pato-upgrade-core-")));
    try {
      mkdirSync(join(dir, ".local/bin"), { recursive: true });
      writeFileSync(join(dir, ".local/bin/pato"), "");
      symlinkSync(join(dir, ".local/bin/pato"), join(dir, "link"));
      expect(isHomebrewManagedPath(join(dir, "link"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
