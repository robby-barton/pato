/**
 * Lifecycle of a detached `pato ui` server: state file, log tail, health probe, start, and stop.
 */
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { getSelfSpawnCommand, isCompiledBinary } from "../utils/self-spawn.ts";

export const UiStateSchema = z.object({
  pid: z.number().int().positive(),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535),
  url: z.string().min(1),
  startedAt: z.string().min(1),
  logPath: z.string().min(1),
});

export type UiState = z.infer<typeof UiStateSchema>;

export type UiInspection =
  { running: true; state: UiState } | { running: false; staleRemoved: boolean; logPath: string };

export type UiHealthResult =
  | { ok: true }
  | { ok: false; reason: "exited"; exitCode: number }
  | { ok: false; reason: "timeout" };

export interface WaitForUiHealthOptions {
  url: string;
  /** Resolves with the exit code if the server process exits. */
  exited: Promise<number>;
  timeoutMs?: number;
  pollIntervalMs?: number;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface BuildUiChildCommandOptions {
  cliEntryPath: string;
  host: string;
  port: number;
  execPath?: string;
}

export interface StartUiDetachedOptions {
  host: string;
  port: number;
  stateDir: string;
  cliEntryPath: string;
  cwd?: string;
  runsDir?: string;
  globalConfigPath?: string;
  staticDir?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  pollIntervalMs?: number;
  logTailLines?: number;
  isPidAlive?: (pid: number) => boolean;
  /** Replaces the command built by `buildUiChildCommand`. */
  spawnCommand?: string[];
}

export type StartUiResult =
  | { status: "already_running"; state: UiState }
  | { status: "started"; state: UiState }
  | {
      status: "failed";
      reason: "exited" | "timeout";
      /** `null` when the server timed out rather than exited. */
      exitCode: number | null;
      logPath: string;
      logTail: string | null;
    };

export interface StopUiServerOptions {
  stateDir: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  isPidAlive?: (pid: number) => boolean;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
}

export type StopUiResult =
  | { status: "not_running"; staleRemoved: boolean }
  | { status: "stopped"; state: UiState }
  | { status: "timeout"; state: UiState };

export function getUiStatePath(stateDir: string): string {
  return join(stateDir, "ui.json");
}

export function getUiLogPath(stateDir: string): string {
  return join(stateDir, "ui.log");
}

export function formatUiUrl(host: string, port: number): string {
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${urlHost}:${port}`;
}

/** The health endpoint to poll; wildcard bind addresses are probed through loopback. */
export function resolveHealthProbeUrl(host: string, port: number): string {
  let connectHost = host;
  if (host === "0.0.0.0") connectHost = "127.0.0.1";
  if (host === "::" || host === "[::]") connectHost = "::1";
  return `${formatUiUrl(connectHost, port)}/api/health`;
}

/** The recorded server state, or `null` when `ui.json` is missing or corrupt. */
export function readUiState(stateDir: string): UiState | null {
  try {
    return UiStateSchema.parse(JSON.parse(readFileSync(getUiStatePath(stateDir), "utf-8")));
  } catch (err) {
    const missing = (err as NodeJS.ErrnoException).code === "ENOENT";
    if (missing || err instanceof SyntaxError || err instanceof z.ZodError) return null;
    throw err;
  }
}

export function writeUiState(stateDir: string, state: UiState): void {
  const validated = UiStateSchema.parse(state);
  mkdirSync(stateDir, { recursive: true });
  const statePath = getUiStatePath(stateDir);
  const tmpPath = `${statePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, "utf-8");
  renameSync(tmpPath, statePath);
}

export function removeUiState(stateDir: string): void {
  rmSync(getUiStatePath(stateDir), { force: true });
}

/** Removes `ui.json` only if it still records `ownerPid`. */
export function removeUiStateIfOwned(stateDir: string, ownerPid: number): void {
  if (readUiState(stateDir)?.pid === ownerPid) removeUiState(stateDir);
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Reports whether the recorded server is alive, deleting stale or corrupt metadata. */
export function inspectUiState(
  stateDir: string,
  { isPidAlive = defaultIsPidAlive }: { isPidAlive?: (pid: number) => boolean } = {},
): UiInspection {
  const state = readUiState(stateDir);
  if (state && isPidAlive(state.pid)) return { running: true, state };
  const staleRemoved = existsSync(getUiStatePath(stateDir));
  removeUiState(stateDir);
  return { running: false, staleRemoved, logPath: state?.logPath ?? getUiLogPath(stateDir) };
}

/** The last `maxLines` lines of the log, or `null` when there is no log file. */
export function readLogTail(logPath: string, maxLines = 40): string | null {
  try {
    // Splitting after each newline keeps the line endings intact.
    return readFileSync(logPath, "utf-8")
      .split(/(?<=\n)/)
      .slice(-maxLines)
      .join("");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Polls the health endpoint until it answers, the process exits, or `timeoutMs` elapses. */
export async function waitForUiHealth({
  url,
  exited,
  timeoutMs = 3000,
  pollIntervalMs = 50,
  fetchFn = fetch,
}: WaitForUiHealthOptions): Promise<UiHealthResult> {
  const deadline = Date.now() + timeoutMs;
  // Cancels the in-flight request once the race is decided.
  const settled = new AbortController();

  const poll = async (): Promise<UiHealthResult> => {
    while (!settled.signal.aborted && Date.now() < deadline) {
      try {
        const timeout = AbortSignal.timeout(Math.max(1, deadline - Date.now()));
        const res = await fetchFn(url, { signal: AbortSignal.any([settled.signal, timeout]) });
        const body = (await res.json()) as { ok?: unknown } | null;
        if (res.status === 200 && body?.ok === true) return { ok: true };
      } catch {
        // Not listening or not ready yet.
      }
      await Bun.sleep(pollIntervalMs);
    }
    return { ok: false, reason: "timeout" };
  };

  const exit = exited.then(
    (exitCode): UiHealthResult => ({ ok: false, reason: "exited", exitCode }),
  );
  try {
    return await Promise.race([exit, poll()]);
  } finally {
    settled.abort();
  }
}

/** The command re-running this CLI as an attached UI server. */
export function buildUiChildCommand({
  cliEntryPath,
  host,
  port,
  execPath = process.execPath,
}: BuildUiChildCommandOptions): string[] {
  const args = ["ui", "--foreground", "--host", host, "--port", String(port)];
  // Without an entry script on disk, `execPath` is the CLI itself.
  if (!isCompiledBinary({ execPath }) && !existsSync(cliEntryPath)) return [execPath, ...args];
  return getSelfSpawnCommand(args, { execPath, entryScriptPath: cliEntryPath });
}

/** Starts the server in the background, returning once it is healthy or has failed to start. */
export async function startUiDetached(options: StartUiDetachedOptions): Promise<StartUiResult> {
  const { host, port, cwd, runsDir, globalConfigPath, staticDir, isPidAlive } = options;
  // The child may run in another cwd, so every path handed to it is resolved here.
  const stateDir = resolve(options.stateDir);

  const inspection = inspectUiState(stateDir, { isPidAlive });
  if (inspection.running) return { status: "already_running", state: inspection.state };

  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), PATO_STATE_DIR: stateDir };
  if (runsDir) env.PATO_RUNS_DIR = resolve(runsDir);
  if (globalConfigPath) env.PATO_GLOBAL_CONFIG = resolve(globalConfigPath);
  if (staticDir) env.PATO_UI_STATIC_DIR = resolve(staticDir);
  const command = options.spawnCommand ?? buildUiChildCommand(options);

  mkdirSync(stateDir, { recursive: true });
  const logPath = getUiLogPath(stateDir);
  const logFd = openSync(logPath, "a");
  let child: Bun.Subprocess;
  try {
    child = Bun.spawn(command, {
      cwd,
      env,
      stdin: "ignore",
      stdout: logFd,
      stderr: logFd,
      detached: true,
    });
  } finally {
    closeSync(logFd);
  }

  const health = await waitForUiHealth({
    url: resolveHealthProbeUrl(host, port),
    exited: child.exited,
    timeoutMs: options.timeoutMs,
    pollIntervalMs: options.pollIntervalMs,
  });
  if (!health.ok) {
    if (health.reason === "timeout") child.kill("SIGTERM");
    return {
      status: "failed",
      reason: health.reason,
      exitCode: health.reason === "exited" ? health.exitCode : null,
      logPath,
      logTail: readLogTail(logPath, options.logTailLines),
    };
  }

  const state: UiState = {
    pid: child.pid,
    host,
    port,
    url: formatUiUrl(host, port),
    startedAt: new Date().toISOString(),
    logPath,
  };
  writeUiState(stateDir, state);
  child.unref();
  return { status: "started", state };
}

/** Sends `SIGTERM` to the recorded server and waits for it to exit. */
export async function stopUiServer({
  stateDir,
  timeoutMs = 3000,
  pollIntervalMs = 50,
  isPidAlive = defaultIsPidAlive,
  killFn = (pid, signal) => process.kill(pid, signal),
}: StopUiServerOptions): Promise<StopUiResult> {
  const inspection = inspectUiState(stateDir, { isPidAlive });
  if (!inspection.running) return { status: "not_running", staleRemoved: inspection.staleRemoved };
  const { state } = inspection;
  // Our own PID here means the server is gone and its PID was reused; never signal ourselves.
  if (state.pid === process.pid) {
    removeUiState(stateDir);
    return { status: "not_running", staleRemoved: true };
  }

  let exited = false;
  try {
    killFn(state.pid, "SIGTERM");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    exited = true;
  }
  const deadline = Date.now() + timeoutMs;
  while (!exited && isPidAlive(state.pid)) {
    if (Date.now() >= deadline) return { status: "timeout", state };
    await Bun.sleep(pollIntervalMs);
  }
  removeUiStateIfOwned(stateDir, state.pid);
  return { status: "stopped", state };
}
