/**
 * Pure domain types and helpers for `pato upgrade`: target selection, release comparison,
 * checksum parsing, and install guards. No network access or filesystem writes.
 */
import { realpathSync } from "node:fs";
import { z } from "zod";
import type { BuildInfo } from "../version.ts";

export const DEFAULT_PATO_REPO = "robby-barton/pato";
export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const HOMEBREW_PREFIXES = [
  "/opt/homebrew/",
  "/usr/local/Cellar/",
  "/home/linuxbrew/.linuxbrew/",
];

/** Shape of the `release-metadata.json` asset published by `.github/workflows/release.yml`. */
export const ReleaseMetadataSchema = z.object({
  version: z.string().min(1),
  channel: z.enum(["stable", "unstable"]),
  tag: z.string().min(1),
  commit: z.string().optional(),
  shortCommit: z.string().optional(),
  publishedAt: z.string().optional(),
  assets: z.array(z.string()).default([]),
});

export type ReleaseMetadata = z.infer<typeof ReleaseMetadataSchema>;

export interface UpgradeFlags {
  stable?: boolean;
  unstable?: boolean;
  version?: string;
  check?: boolean;
  force?: boolean;
}

export type UpgradeTarget =
  { kind: "stable" } | { kind: "unstable" } | { kind: "version"; tag: string };

export interface ComparisonResult {
  upToDate: boolean;
  currentLabel: string;
  targetLabel: string;
}

export function normalizeVersionTag(raw: string): string {
  const tag = raw.trim();
  if (!tag || /\s|\/|\\|\.\./.test(tag)) {
    throw new Error(`Invalid version tag: "${raw}" (expected a release tag such as v0.1.0)`);
  }
  return tag.startsWith("v") ? tag : `v${tag}`;
}

export function resolveUpgradeTarget(flags: UpgradeFlags, buildInfo: BuildInfo): UpgradeTarget {
  const selected = [
    flags.stable && "--stable",
    flags.unstable && "--unstable",
    flags.version !== undefined && "--version",
  ].filter(Boolean);
  if (selected.length > 1) {
    throw new Error(
      `Conflicting flags: ${selected.join(" and ")} cannot be combined; ` +
        "use only one of --stable, --unstable, or --version <tag>",
    );
  }

  if (flags.version !== undefined) {
    return { kind: "version", tag: normalizeVersionTag(flags.version) };
  }
  if (flags.stable) return { kind: "stable" };
  if (flags.unstable) return { kind: "unstable" };
  return { kind: buildInfo.channel === "unstable" ? "unstable" : "stable" };
}

export function resolveAssetName(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  if (platform !== "linux" && platform !== "darwin") {
    throw new Error(`Unsupported operating system: ${platform} (supported: linux, darwin)`);
  }
  if (arch !== "x64" && arch !== "arm64") {
    throw new Error(`Unsupported architecture: ${arch} (supported: x64, arm64)`);
  }
  return `pato-${platform}-${arch}`;
}

export function parseSemver(version: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Returns -1, 0, or 1 as `a` is older than, equal to, or newer than `b`. */
export function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) {
    throw new Error(`Invalid semver version: "${left ? b : a}" (expected major.minor.patch)`);
  }
  return Math.sign(left[0] - right[0] || left[1] - right[1] || left[2] - right[2]);
}

// Rejects placeholders such as "dev" and prefixes too short to identify a commit.
function isCommitSha(value: string): boolean {
  return /^[0-9a-f]{7,}$/i.test(value);
}

export function commitsMatch(
  buildCommit: string,
  fullCommit?: string,
  shortCommit?: string,
): boolean {
  const releaseCommit = fullCommit && isCommitSha(fullCommit) ? fullCommit : shortCommit;
  if (!releaseCommit || !isCommitSha(releaseCommit) || !isCommitSha(buildCommit)) return false;
  const build = buildCommit.toLowerCase();
  const release = releaseCommit.toLowerCase();
  return release.startsWith(build) || build.startsWith(release);
}

export function formatBuildLabel(info: BuildInfo): string {
  const { version, channel, commit } = info;
  if (channel === "stable") return version;
  if (!commit || commit === channel) return `${version} (${channel})`;
  return `${version} (${channel}, ${commit})`;
}

export function formatReleaseLabel(release: ReleaseMetadata): string {
  const { version, channel, commit, shortCommit } = release;
  if (channel === "stable") return version;
  const label = shortCommit || commit?.slice(0, 7);
  return label ? `${version} (${channel}, ${label})` : `${version} (${channel})`;
}

/** A switch between channels is never up to date, even when the base versions match. */
export function compareReleaseWithBuild(
  target: UpgradeTarget,
  buildInfo: BuildInfo,
  release: ReleaseMetadata,
): ComparisonResult {
  let upToDate = false;
  if (target.kind === "unstable") {
    upToDate =
      buildInfo.channel === "unstable" &&
      commitsMatch(buildInfo.commit, release.commit, release.shortCommit);
  } else if (buildInfo.channel === "stable") {
    const order = compareSemver(buildInfo.version, release.version);
    // A pinned version may be a downgrade; the stable channel only moves forward.
    upToDate = target.kind === "version" ? order === 0 : order >= 0;
  }
  return {
    upToDate,
    currentLabel: formatBuildLabel(buildInfo),
    targetLabel: formatReleaseLabel(release),
  };
}

/** Parses `sha256sum` output into a filename -> lowercase digest map. */
export function parseChecksums(content: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const [index, line] of content.split("\n").entries()) {
    if (!line.trim()) continue;
    const match = /^([0-9a-f]{64}) [ *](\S+)$/i.exec(line.trimEnd());
    if (!match) {
      throw new Error(`Malformed checksums.txt line ${index + 1}: "${line.trimEnd()}"`);
    }
    checksums.set(match[2]!, match[1]!.toLowerCase());
  }
  return checksums;
}

export function findAssetChecksum(content: string, assetName: string): string {
  const checksum = parseChecksums(content).get(assetName);
  if (!checksum) {
    throw new Error(`${assetName} is not listed in checksums.txt`);
  }
  return checksum;
}

export function isHomebrewManagedPath(
  execPath: string,
  realpathFn: (path: string) => string = realpathSync,
): boolean {
  let resolved = execPath;
  try {
    resolved = realpathFn(execPath);
  } catch {
    // Unresolvable paths are checked as given.
  }
  return HOMEBREW_PREFIXES.some((prefix) => resolved.startsWith(prefix));
}
