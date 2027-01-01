import pkg from "../package.json" with { type: "json" };

// Injected by `bun build --define`; undeclared at runtime in dev mode, hence the typeof guards.
declare const PATO_BUILD_VERSION: string | undefined;
declare const PATO_BUILD_CHANNEL: string | undefined;
declare const PATO_BUILD_COMMIT: string | undefined;
declare const PATO_BUILD_DATE: string | undefined;

const BUILD_CHANNELS = ["dev", "local", "unstable", "stable"] as const;

export type BuildChannel = (typeof BUILD_CHANNELS)[number];

export interface BuildInfo {
  version: string;
  channel: BuildChannel;
  commit: string;
  buildDate: string | null;
}

function toBuildChannel(value: string | undefined): BuildChannel {
  return BUILD_CHANNELS.find((channel) => channel === value) ?? "dev";
}

export function getBuildInfo(overrides?: Partial<BuildInfo>): BuildInfo {
  return {
    version: typeof PATO_BUILD_VERSION !== "undefined" ? PATO_BUILD_VERSION : pkg.version,
    channel: toBuildChannel(
      typeof PATO_BUILD_CHANNEL !== "undefined" ? PATO_BUILD_CHANNEL : undefined,
    ),
    commit: typeof PATO_BUILD_COMMIT !== "undefined" ? PATO_BUILD_COMMIT : "dev",
    buildDate: typeof PATO_BUILD_DATE !== "undefined" ? PATO_BUILD_DATE : null,
    ...overrides,
  };
}

export function formatVersionString(info: BuildInfo = getBuildInfo()): string {
  const { version, channel, commit } = info;
  if (channel === "stable") return `pato ${version}`;
  if (!commit || commit === channel) return `pato ${version} (${channel})`;
  return `pato ${version} (${channel}, ${commit})`;
}
