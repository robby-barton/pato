/**
 * `pato upgrade`: replaces the running compiled binary with a GitHub release build and hands a
 * running `pato ui` daemon over to it.
 */
import { realpathSync } from "node:fs";
import {
  compareReleaseWithBuild,
  findAssetChecksum,
  isHomebrewManagedPath,
  resolveAssetName,
  resolveUpgradeTarget,
  type UpgradeFlags,
} from "../upgrade/core.ts";
import {
  createDefaultUiDaemonController,
  downloadAndReplaceBinary,
  handoffUiDaemon,
  type UiDaemonController,
} from "../upgrade/installer.ts";
import { fetchChecksumsText, fetchTargetRelease } from "../upgrade/release.ts";
import { isCompiledBinary } from "../utils/self-spawn.ts";
import { type BuildInfo, getBuildInfo } from "../version.ts";

/** Every field defaults to the real process; tests override them. */
export interface UpgradeDependencies {
  buildInfo?: BuildInfo;
  isCompiledBinary?: () => boolean;
  execPath?: string;
  platform?: string;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  fetchFn?: typeof fetch;
  realpathFn?: (path: string) => string;
  daemonController?: UiDaemonController;
  stateDir?: string;
  runsDir?: string;
  globalConfigPath?: string;
  uiStaticDir?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

const USAGE = "Usage: pato upgrade [--stable | --unstable | --version <tag>] [--check] [--force]";

export async function executeUpgrade(
  flags: UpgradeFlags,
  deps: UpgradeDependencies = {},
): Promise<number> {
  const {
    buildInfo = getBuildInfo(),
    execPath = process.execPath,
    env = process.env,
    fetchFn = fetch,
    realpathFn = realpathSync,
    stdout = (text: string) => process.stdout.write(text),
    stderr = (text: string) => process.stderr.write(text),
  } = deps;
  const target = resolveUpgradeTarget(flags, buildInfo);

  // Checked before Homebrew: from source, `execPath` is `bun`, which Homebrew may well manage.
  const compiled = (deps.isCompiledBinary ?? isCompiledBinary)();
  if (!compiled && !flags.check) {
    stderr(
      "Error: pato is running from source, so there is no binary to upgrade.\n" +
        "Update your checkout with `git pull`, or install a binary with `bun run install:local`.\n",
    );
    return 1;
  }
  if (compiled && isHomebrewManagedPath(execPath, realpathFn)) {
    stdout("pato is managed by Homebrew. Run: brew upgrade pato\n");
    return 0;
  }

  const assetName = resolveAssetName(deps.platform, deps.arch);
  const release = await fetchTargetRelease(target, { env, fetchFn });
  const comparison = compareReleaseWithBuild(target, buildInfo, release.metadata);
  const upToDateMessage = `pato is already up to date (${comparison.currentLabel}).\n`;

  if (flags.check) {
    stdout(
      comparison.upToDate
        ? upToDateMessage
        : `Update available: ${comparison.currentLabel} -> ${comparison.targetLabel}\n`,
    );
    return 0;
  }
  if (comparison.upToDate && !flags.force) {
    stdout(upToDateMessage);
    return 0;
  }

  const checksums = await fetchChecksumsText(release.downloadBaseUrl, { fetchFn });
  const binaryPath = await downloadAndReplaceBinary({
    downloadUrl: `${release.downloadBaseUrl}/${assetName}`,
    expectedSha256: findAssetChecksum(checksums, assetName),
    targetPath: execPath,
    fetchFn,
  });

  const controller =
    deps.daemonController ??
    createDefaultUiDaemonController({
      stateDir: deps.stateDir,
      env,
      runsDir: deps.runsDir,
      globalConfigPath: deps.globalConfigPath,
      uiStaticDir: deps.uiStaticDir,
    });
  await handoffUiDaemon({ controller, binaryPath, stdout, stderr });

  stdout(`Upgraded pato: ${comparison.currentLabel} -> ${comparison.targetLabel}\n`);
  return 0;
}

export async function handleUpgradeCommand(
  args: string[],
  flags: Map<string, string | boolean>,
  deps: UpgradeDependencies,
): Promise<number> {
  if (args.length > 0) {
    throw new Error(`Unexpected argument "${args[0]}". ${USAGE}`);
  }
  // `--version` is a bare boolean when written before `upgrade`; ignoring it would upgrade to
  // something other than what was asked for.
  const version = flags.get("--version");
  if (version !== undefined && typeof version !== "string") {
    throw new Error(`--version requires a tag after "upgrade". ${USAGE}`);
  }

  return executeUpgrade(
    {
      stable: flags.get("--stable") === true,
      unstable: flags.get("--unstable") === true,
      version,
      check: flags.get("--check") === true,
      force: flags.get("--force") === true,
    },
    deps,
  );
}
