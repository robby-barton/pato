#!/usr/bin/env bun
/** Builds `pato` from this checkout, installs it atomically, and restarts a running UI daemon. */
import { chmodSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { resolveStateDir } from "../src/config.ts";
import { inspectUiState, type StopUiServerOptions, stopUiServer } from "../src/ui/lifecycle.ts";
import { type BuildBinaryOptions, buildBinary, getShortGitCommit } from "./build-binary.ts";

export interface InstallLocalOptions extends Pick<StopUiServerOptions, "isPidAlive" | "killFn"> {
  buildFn?: (options: BuildBinaryOptions) => unknown;
  /** Runs the command that restarts the UI daemon and resolves with its exit code. */
  spawnUiRestart?: (command: string[], env: NodeJS.ProcessEnv) => Promise<number>;
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export function isDirOnPath(dir: string, pathValue: string = process.env.PATH ?? ""): boolean {
  const wanted = resolve(dir);
  return pathValue.split(delimiter).some((entry) => entry !== "" && resolve(entry) === wanted);
}

function spawnAttached(command: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return Bun.spawn(command, { env, stdin: "ignore", stdout: "inherit", stderr: "inherit" }).exited;
}

/** Restarts a running UI daemon from `binaryPath`; failures are warnings, not install errors. */
async function restartUiDaemon(
  binaryPath: string,
  {
    env = process.env,
    stdout = (text) => process.stdout.write(text),
    stderr = (text) => process.stderr.write(text),
    spawnUiRestart = spawnAttached,
    isPidAlive,
    killFn,
  }: InstallLocalOptions,
): Promise<void> {
  const stateDir = resolveStateDir({ env });
  const inspection = inspectUiState(stateDir, { isPidAlive });
  if (!inspection.running) return;

  const { host, port } = inspection.state;
  const command = [binaryPath, "ui", "--host", host, "--port", String(port)];
  try {
    const stopped = await stopUiServer({ stateDir, isPidAlive, killFn });
    if (stopped.status === "not_running") return;
    if (stopped.status === "timeout") {
      throw new Error(`pid ${stopped.state.pid} did not exit after SIGTERM`);
    }
    stdout("Restarting Pato UI with the new binary...\n");
    const exitCode = await spawnUiRestart(command, env);
    if (exitCode !== 0) throw new Error(`"pato ui" exited with code ${exitCode}`);
    stdout("Pato UI restarted.\n");
  } catch (err) {
    stderr(
      `Warning: could not restart Pato UI: ${err instanceof Error ? err.message : String(err)}.\n` +
        `Restart it manually with: ${command.join(" ")}\n`,
    );
  }
}

/** Builds and installs the binary, returning its path. */
export async function installLocalBinary(options: InstallLocalOptions = {}): Promise<string> {
  const {
    buildFn = buildBinary,
    env = process.env,
    stdout = (text) => process.stdout.write(text),
    stderr = (text) => process.stderr.write(text),
  } = options;
  // Resolved here because `buildBinary` resolves relative paths against the repository root.
  const installDir = resolve(env.PATO_INSTALL_DIR?.trim() || join(homedir(), ".local", "bin"));
  const targetPath = join(installDir, "pato");
  const tmpPath = join(installDir, `.pato.tmp.${process.pid}`);
  const commit = getShortGitCommit();

  mkdirSync(installDir, { recursive: true });
  try {
    buildFn({
      outfile: tmpPath,
      version: pkg.version,
      channel: "local",
      commit,
      skipUiBuild: false,
    });
    chmodSync(tmpPath, 0o755);
    renameSync(tmpPath, targetPath);
  } finally {
    rmSync(tmpPath, { force: true });
  }
  stdout(`Installed pato (local, ${commit}) to ${targetPath}\n`);

  if (!isDirOnPath(installDir, env.PATH ?? "")) {
    stderr(
      `Warning: ${installDir} is not on your PATH. Add it to your shell profile:\n` +
        `  export PATH="${installDir}:$PATH"\n`,
    );
  }
  await restartUiDaemon(targetPath, options);
  return targetPath;
}

if (import.meta.main) {
  try {
    await installLocalBinary();
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
