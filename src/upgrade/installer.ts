/**
 * Side effects of `pato upgrade`: checksum-verified atomic replacement of the binary, and handing a
 * running `pato ui` daemon over to it.
 */
import { chmodSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolveStateDir } from "../config.ts";
import {
  formatUiUrl,
  inspectUiState,
  type StopUiResult,
  stopUiServer,
  type UiInspection,
} from "../ui/lifecycle.ts";

export interface DownloadAndReplaceOptions {
  downloadUrl: string;
  expectedSha256: string;
  targetPath: string;
  fetchFn?: typeof fetch;
}

export interface UiDaemonController {
  inspect(): UiInspection;
  stop(): Promise<StopUiResult>;
  start(options: { binaryPath: string; host: string; port: number }): Promise<void>;
}

function errorCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

/** Follows symlinks so the link itself survives the swap; a missing target is used as given. */
function resolveTarget(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch (err) {
    if (errorCode(err) === "ENOENT") return resolve(targetPath);
    throw err;
  }
}

/**
 * Downloads `downloadUrl`, verifies its SHA-256, and atomically renames it over `targetPath`,
 * returning the resolved path that was replaced.
 */
export async function downloadAndReplaceBinary({
  downloadUrl,
  expectedSha256,
  targetPath,
  fetchFn = fetch,
}: DownloadAndReplaceOptions): Promise<string> {
  let resolvedTarget = resolve(targetPath);
  try {
    resolvedTarget = resolveTarget(targetPath);
    // Staged beside the target so the rename never crosses filesystems.
    const tmpPath = join(dirname(resolvedTarget), `.pato.upgrade.${process.pid}.tmp`);
    try {
      const res = await fetchFn(downloadUrl);
      if (!res.ok) {
        throw new Error(`Failed to download ${downloadUrl}: HTTP ${res.status} ${res.statusText}`);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      writeFileSync(tmpPath, bytes);
      const expected = expectedSha256.toLowerCase();
      if (actual !== expected) {
        throw new Error(
          `Checksum mismatch for ${downloadUrl}: expected ${expected}, got ${actual}. ` +
            "The existing binary was not changed.",
        );
      }
      chmodSync(tmpPath, 0o755);
      renameSync(tmpPath, resolvedTarget);
    } finally {
      rmSync(tmpPath, { force: true });
    }
  } catch (err) {
    const code = errorCode(err);
    if (code !== "EACCES" && code !== "EPERM") throw err;
    throw new Error(
      `Cannot replace ${resolvedTarget}: the directory ${dirname(resolvedTarget)} is not writable ` +
        `(${code}). Re-run with sudo, or reinstall pato to ~/.local/bin.`,
      { cause: err },
    );
  }
  return resolvedTarget;
}

function spawnAttached(command: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return Bun.spawn(command, { env, stdin: "ignore", stdout: "inherit", stderr: "inherit" }).exited;
}

export function createDefaultUiDaemonController({
  stateDir,
  env = process.env,
  runsDir,
  globalConfigPath,
  uiStaticDir,
  spawnCommand = spawnAttached,
}: {
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
  runsDir?: string;
  globalConfigPath?: string;
  uiStaticDir?: string;
  spawnCommand?: (command: string[], env: NodeJS.ProcessEnv) => Promise<number>;
} = {}): UiDaemonController {
  const resolvedStateDir = resolveStateDir({ stateDir, env });
  return {
    inspect: () => inspectUiState(resolvedStateDir),
    stop: () => stopUiServer({ stateDir: resolvedStateDir }),
    async start({ binaryPath, host, port }) {
      const childEnv: NodeJS.ProcessEnv = { ...env, PATO_STATE_DIR: resolvedStateDir };
      if (runsDir) childEnv.PATO_RUNS_DIR = resolve(runsDir);
      if (globalConfigPath) childEnv.PATO_GLOBAL_CONFIG = resolve(globalConfigPath);
      if (uiStaticDir) childEnv.PATO_UI_STATIC_DIR = resolve(uiStaticDir);
      const command = [binaryPath, "ui", "--host", host, "--port", String(port)];
      const exitCode = await spawnCommand(command, childEnv);
      if (exitCode !== 0) throw new Error(`"pato ui" exited with code ${exitCode}`);
    },
  };
}

/** Restarts a running UI daemon from `binaryPath`; failures are warnings, not upgrade errors. */
export async function handoffUiDaemon({
  controller,
  binaryPath,
  stdout,
  stderr,
}: {
  controller: UiDaemonController;
  binaryPath: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}): Promise<void> {
  try {
    const inspection = controller.inspect();
    if (!inspection.running) return;

    const { host, port } = inspection.state;
    const stopped = await controller.stop();
    // It exited on its own since the inspection, so there is nothing to hand over.
    if (stopped.status === "not_running") return;
    if (stopped.status === "timeout") {
      throw new Error(`pid ${stopped.state.pid} did not exit after SIGTERM`);
    }
    await controller.start({ binaryPath, host, port });
    stdout(`Restarted Pato UI with the new binary at ${formatUiUrl(host, port)}.\n`);
  } catch (err) {
    stderr(
      `Warning: could not restart Pato UI: ${err instanceof Error ? err.message : String(err)}.\n` +
        "Restart it manually with: pato ui stop && pato ui\n",
    );
  }
}
