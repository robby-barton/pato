import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  buildUiChildCommand,
  formatUiUrl,
  getUiLogPath,
  getUiStatePath,
  inspectUiState,
  readLogTail,
  readUiState,
  removeUiState,
  removeUiStateIfOwned,
  resolveHealthProbeUrl,
  startUiDetached,
  stopUiServer,
  type UiState,
  waitForUiHealth,
  writeUiState,
} from "../src/ui/lifecycle.ts";
import { getMissingUiBundleWarning, resolveUiStaticDir, startUiServer } from "../src/ui/server.ts";

const tempDirs: string[] = [];
const stoppers: Array<() => void> = [];
const children: Bun.Subprocess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  for (const stop of stoppers.splice(0)) stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pato-ui-lifecycle-"));
  tempDirs.push(dir);
  return dir;
}

function sampleState(stateDir: string, pid = 4321): UiState {
  return {
    pid,
    host: "100.64.0.7",
    port: 5151,
    url: "http://100.64.0.7:5151",
    startedAt: "2026-03-04T05:06:07.000Z",
    logPath: join(stateDir, "custom.log"),
  };
}

/** A process exit that never happens. */
const running = new Promise<number>(() => {});

describe("getMissingUiBundleWarning", () => {
  test("is null when index.html exists", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "index.html"), "<h1>built</h1>");
    expect(getMissingUiBundleWarning(dir)).toBeNull();
  });

  test("names the static dir and the build command when index.html is missing", () => {
    const dir = tempDir();
    expect(getMissingUiBundleWarning(dir)).toBe(
      `Warning: UI bundle not found in ${dir}; run "bun run ui:build".\n`,
    );
  });

  test("checks the default bundle directory when none is given", () => {
    expect(getMissingUiBundleWarning()).toBe(getMissingUiBundleWarning(resolveUiStaticDir()));
  });
});

describe("UI URLs", () => {
  test("formatUiUrl brackets IPv6 literals once", () => {
    expect(formatUiUrl("127.0.0.1", 4242)).toBe("http://127.0.0.1:4242");
    expect(formatUiUrl("fd7a::1", 4243)).toBe("http://[fd7a::1]:4243");
    expect(formatUiUrl("[fd7a::1]", 4244)).toBe("http://[fd7a::1]:4244");
  });

  test.each([
    ["0.0.0.0", "127.0.0.1"],
    ["::", "[::1]"],
    ["[::]", "[::1]"],
    ["127.0.0.1", "127.0.0.1"],
    ["192.168.1.20", "192.168.1.20"],
    ["100.64.0.7", "100.64.0.7"],
    ["fd7a:115c:a1e0::1", "[fd7a:115c:a1e0::1]"],
  ])("resolveHealthProbeUrl probes host %s through %s", (host, connectHost) => {
    expect(resolveHealthProbeUrl(host, 5151)).toBe(`http://${connectHost}:5151/api/health`);
  });
});

describe("UI state file", () => {
  test("writes ui.json into a new state directory without leaving temp files", () => {
    const stateDir = join(tempDir(), "nested", "state");
    const state = sampleState(stateDir);
    writeUiState(stateDir, state);

    expect(getUiStatePath(stateDir)).toBe(join(stateDir, "ui.json"));
    expect(JSON.parse(readFileSync(getUiStatePath(stateDir), "utf-8"))).toEqual(state);
    expect(readUiState(stateDir)).toEqual(state);
    expect(readdirSync(stateDir)).toEqual(["ui.json"]);
  });

  test("rejects invalid state without writing it", () => {
    const stateDir = tempDir();
    expect(() => writeUiState(stateDir, { ...sampleState(stateDir), port: 70000 })).toThrow();
    expect(existsSync(getUiStatePath(stateDir))).toBe(false);
  });

  test("removeUiState tolerates a missing file", () => {
    const stateDir = tempDir();
    writeUiState(stateDir, sampleState(stateDir));
    removeUiState(stateDir);
    removeUiState(stateDir);
    expect(readUiState(stateDir)).toBeNull();
  });

  test("removeUiStateIfOwned only removes metadata recording the owner PID", () => {
    const stateDir = tempDir();
    writeUiState(stateDir, sampleState(stateDir, 4321));

    removeUiStateIfOwned(stateDir, 9999);
    expect(readUiState(stateDir)?.pid).toBe(4321);

    removeUiStateIfOwned(stateDir, 4321);
    expect(existsSync(getUiStatePath(stateDir))).toBe(false);
  });

  test("inspectUiState reports a live server and keeps its metadata", () => {
    const stateDir = tempDir();
    const state = sampleState(stateDir);
    writeUiState(stateDir, state);
    const probed: number[] = [];

    const result = inspectUiState(stateDir, {
      isPidAlive: (pid) => {
        probed.push(pid);
        return true;
      },
    });

    expect(result).toEqual({ running: true, state });
    expect(probed).toEqual([4321]);
    expect(readUiState(stateDir)).toEqual(state);
  });

  test("inspectUiState removes metadata for a dead PID", () => {
    const stateDir = tempDir();
    const state = sampleState(stateDir);
    writeUiState(stateDir, state);

    expect(inspectUiState(stateDir, { isPidAlive: () => false })).toEqual({
      running: false,
      staleRemoved: true,
      logPath: state.logPath,
    });
    expect(existsSync(getUiStatePath(stateDir))).toBe(false);
  });

  test.each(["{not json", '{"pid": -1}', "null"])("inspectUiState removes corrupt %s", (raw) => {
    const stateDir = tempDir();
    writeFileSync(getUiStatePath(stateDir), raw);

    expect(inspectUiState(stateDir, { isPidAlive: () => true })).toEqual({
      running: false,
      staleRemoved: true,
      logPath: getUiLogPath(stateDir),
    });
    expect(existsSync(getUiStatePath(stateDir))).toBe(false);
  });

  test("inspectUiState reports nothing removed when there is no metadata", () => {
    const stateDir = join(tempDir(), "absent");
    expect(inspectUiState(stateDir)).toEqual({
      running: false,
      staleRemoved: false,
      logPath: join(stateDir, "ui.log"),
    });
  });

  test("inspectUiState checks real processes by default", async () => {
    const stateDir = tempDir();
    writeUiState(stateDir, sampleState(stateDir, process.pid));
    expect(inspectUiState(stateDir).running).toBe(true);

    const child = Bun.spawn([process.execPath, "-e", ""]);
    await child.exited;
    writeUiState(stateDir, sampleState(stateDir, child.pid));
    expect(inspectUiState(stateDir)).toMatchObject({ running: false, staleRemoved: true });
  });
});

describe("readLogTail", () => {
  test("returns null for a missing log and an empty string for an empty one", () => {
    const logPath = join(tempDir(), "ui.log");
    expect(readLogTail(logPath)).toBeNull();
    writeFileSync(logPath, "");
    expect(readLogTail(logPath)).toBe("");
  });

  test("returns the last maxLines lines, 40 by default", () => {
    const logPath = join(tempDir(), "ui.log");
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}\n`);
    writeFileSync(logPath, lines.join(""));

    expect(readLogTail(logPath)).toBe(lines.slice(10).join(""));
    expect(readLogTail(logPath, 2)).toBe("line 49\nline 50\n");

    writeFileSync(logPath, "first\nsecond\nunterminated");
    expect(readLogTail(logPath, 2)).toBe("second\nunterminated");
  });
});

describe("waitForUiHealth", () => {
  test("succeeds against a running UI server", async () => {
    const handle = startUiServer({ port: 0, runsDir: tempDir(), staticDir: tempDir() });
    stoppers.push(handle.stop);

    const url = resolveHealthProbeUrl(handle.host, handle.port);
    expect(await waitForUiHealth({ url, exited: running })).toEqual({ ok: true });
  });

  test("retries until the server answers 200 with ok: true", async () => {
    const responses = [
      () => Promise.reject(new Error("connection refused")),
      async () => Response.json({ ok: true }, { status: 503 }),
      async () => Response.json({ ok: false }),
      async () => Response.json({ ok: true }),
    ];
    let calls = 0;

    const result = await waitForUiHealth({
      url: "http://127.0.0.1:1/api/health",
      exited: running,
      pollIntervalMs: 1,
      fetchFn: () => responses[calls++]!(),
    });

    expect(result).toEqual({ ok: true });
    expect(calls).toBe(4);
  });

  test("reports the exit code as soon as the process exits, cancelling the request", async () => {
    const { promise: exited, resolve: exit } = Promise.withResolvers<number>();
    let signal: AbortSignal | undefined;

    const result = waitForUiHealth({
      url: "http://127.0.0.1:1/api/health",
      exited,
      timeoutMs: 60_000,
      fetchFn: (_url, init) => {
        signal = init.signal!;
        return new Promise<Response>(() => {});
      },
    });
    exit(3);

    expect(await result).toEqual({ ok: false, reason: "exited", exitCode: 3 });
    expect(signal?.aborted).toBe(true);
  });

  test("times out when the server never responds", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Promise<Response>(() => {}),
    });
    stoppers.push(() => server.stop(true));

    const url = resolveHealthProbeUrl("127.0.0.1", server.port!);
    expect(await waitForUiHealth({ url, exited: running, timeoutMs: 200 })).toEqual({
      ok: false,
      reason: "timeout",
    });
  });
});

/** Passes `Bun.spawn` through, recording each child for assertions and cleanup. */
function trackSpawns() {
  const spawn = Bun.spawn;
  const calls: Array<{
    command: string[];
    options: Record<string, unknown>;
    child: Bun.Subprocess;
    unrefCalls: () => number;
  }> = [];
  const spy = spyOn(Bun, "spawn").mockImplementation(((command: string[], options: object) => {
    const child = spawn(command, options);
    const unref = spyOn(child, "unref");
    children.push(child);
    calls.push({
      command,
      options: options as Record<string, unknown>,
      child,
      unrefCalls: () => unref.mock.calls.length,
    });
    return child;
  }) as typeof Bun.spawn);
  stoppers.push(() => spy.mockRestore());
  return calls;
}

function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

/** Whether this process holds an open descriptor on `path`; only observable through procfs. */
function holdsOpen(path: string): boolean {
  if (!existsSync("/proc/self/fd")) return false;
  const target = realpathSync(path);
  return readdirSync("/proc/self/fd").some((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === target;
    } catch {
      return false;
    }
  });
}

/** A stand-in CLI: logs how it was invoked, then answers health checks on `--port`. */
const FAKE_CLI = `
import { existsSync } from "node:fs";
import { join } from "node:path";
const { PATO_STATE_DIR, PATO_RUNS_DIR, PATO_GLOBAL_CONFIG, PATO_UI_STATIC_DIR, MARKER } = process.env;
console.log(JSON.stringify({
  args: process.argv.slice(2),
  cwd: process.cwd(),
  env: { PATO_STATE_DIR, PATO_RUNS_DIR, PATO_GLOBAL_CONFIG, PATO_UI_STATIC_DIR, MARKER },
  hadStateFile: existsSync(join(PATO_STATE_DIR, "ui.json")),
}));
console.error("fake stderr line");
Bun.serve({
  port: Number(process.argv.at(-1)),
  hostname: "127.0.0.1",
  fetch: (req) => new URL(req.url).pathname === "/api/health"
    ? Response.json({ ok: true })
    : new Response(null, { status: 404 }),
});
`;

describe("buildUiChildCommand", () => {
  test("re-runs an existing entry script, including through a symlinked bin", () => {
    const dir = tempDir();
    const entry = join(dir, "cli.ts");
    writeFileSync(entry, "");
    const bin = join(dir, "pato");
    symlinkSync(entry, bin);

    for (const cliEntryPath of [entry, bin]) {
      expect(
        buildUiChildCommand({ cliEntryPath, host: "0.0.0.0", port: 5151, execPath: "/opt/bun" }),
      ).toEqual([
        "/opt/bun",
        cliEntryPath,
        "ui",
        "--foreground",
        "--host",
        "0.0.0.0",
        "--port",
        "5151",
      ]);
    }
  });

  test("omits an entry script that is not on disk and defaults to this executable", () => {
    const cliEntryPath = join(tempDir(), "missing.ts");
    expect(buildUiChildCommand({ cliEntryPath, host: "100.64.0.7", port: 6161 })).toEqual([
      process.execPath,
      "ui",
      "--foreground",
      "--host",
      "100.64.0.7",
      "--port",
      "6161",
    ]);
  });
});

describe("startUiDetached", () => {
  test("starts a detached server, logs its output, and persists its metadata", async () => {
    const calls = trackSpawns();
    const root = realpathSync(tempDir());
    const stateDir = join(root, "state");
    const cliEntryPath = join(root, "fake-cli.ts");
    writeFileSync(cliEntryPath, FAKE_CLI);
    const port = freePort();
    const before = Date.now();

    const result = await startUiDetached({
      host: "127.0.0.1",
      port,
      // Relative paths must reach the child resolved, since it runs in another cwd.
      stateDir: relative(process.cwd(), stateDir),
      cliEntryPath,
      cwd: root,
      runsDir: "some-runs",
      globalConfigPath: "some-config.yaml",
      staticDir: "some-static",
      env: { MARKER: "from-options" },
      timeoutMs: 10_000,
    });

    const logPath = join(stateDir, "ui.log");
    expect(result).toEqual({
      status: "started",
      state: {
        pid: calls[0]!.child.pid,
        host: "127.0.0.1",
        port,
        url: `http://127.0.0.1:${port}`,
        startedAt: expect.any(String),
        logPath,
      },
    });
    const state = readUiState(stateDir)!;
    expect(result).toEqual({ status: "started", state });
    expect(Date.parse(state.startedAt)).toBeGreaterThanOrEqual(before);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.options).toMatchObject({ detached: true, stdin: "ignore", cwd: root });
    expect(calls[0]!.unrefCalls()).toBe(1);
    expect(holdsOpen(logPath)).toBe(false);

    const [invocation, stderrLine] = readFileSync(logPath, "utf-8").split("\n");
    expect(JSON.parse(invocation!)).toEqual({
      args: ["ui", "--foreground", "--host", "127.0.0.1", "--port", String(port)],
      cwd: root,
      env: {
        PATO_STATE_DIR: stateDir,
        PATO_RUNS_DIR: resolve("some-runs"),
        PATO_GLOBAL_CONFIG: resolve("some-config.yaml"),
        PATO_UI_STATIC_DIR: resolve("some-static"),
        MARKER: "from-options",
      },
      hadStateFile: false,
    });
    expect(stderrLine).toBe("fake stderr line");
  });

  test("removes stale metadata before starting and appends to the existing log", async () => {
    trackSpawns();
    const stateDir = tempDir();
    writeUiState(stateDir, sampleState(stateDir));
    writeFileSync(getUiLogPath(stateDir), "earlier run\n");
    const cliEntryPath = join(stateDir, "fake-cli.ts");
    writeFileSync(cliEntryPath, FAKE_CLI);
    const port = freePort();

    const result = await startUiDetached({
      host: "127.0.0.1",
      port,
      stateDir,
      cliEntryPath,
      isPidAlive: () => false,
      timeoutMs: 10_000,
    });

    expect(result.status).toBe("started");
    expect(readUiState(stateDir)?.port).toBe(port);
    const [earlier, invocation] = readFileSync(getUiLogPath(stateDir), "utf-8").split("\n");
    expect(earlier).toBe("earlier run");
    expect(JSON.parse(invocation!).hadStateFile).toBe(false);
  });

  test("does not spawn when a server is already running", async () => {
    const calls = trackSpawns();
    const stateDir = tempDir();
    const state = sampleState(stateDir);
    writeUiState(stateDir, state);

    const result = await startUiDetached({
      host: "127.0.0.1",
      port: freePort(),
      stateDir,
      cliEntryPath: join(stateDir, "unused.ts"),
      isPidAlive: (pid) => pid === 4321,
    });

    expect(result).toEqual({ status: "already_running", state });
    expect(calls).toHaveLength(0);
    expect(readUiState(stateDir)).toEqual(state);
    expect(existsSync(getUiLogPath(stateDir))).toBe(false);
  });

  test("reports the exit code and log tail when the child crashes", async () => {
    const calls = trackSpawns();
    const stateDir = tempDir();

    const result = await startUiDetached({
      host: "127.0.0.1",
      port: freePort(),
      stateDir,
      cliEntryPath: join(stateDir, "unused.ts"),
      spawnCommand: [
        process.execPath,
        "-e",
        'console.log("booting"); console.error("port exploded"); process.exit(7)',
      ],
      timeoutMs: 10_000,
      logTailLines: 1,
    });

    expect(result).toEqual({
      status: "failed",
      reason: "exited",
      exitCode: 7,
      logPath: getUiLogPath(stateDir),
      logTail: "port exploded\n",
    });
    expect(readFileSync(getUiLogPath(stateDir), "utf-8")).toBe("booting\nport exploded\n");
    expect(existsSync(getUiStatePath(stateDir))).toBe(false);
    expect(calls[0]!.unrefCalls()).toBe(0);
  });

  test("terminates a child that never becomes healthy", async () => {
    const calls = trackSpawns();
    const stateDir = tempDir();

    const result = await startUiDetached({
      host: "127.0.0.1",
      port: freePort(),
      stateDir,
      cliEntryPath: join(stateDir, "unused.ts"),
      spawnCommand: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 200,
    });

    expect(result).toMatchObject({ status: "failed", reason: "timeout", exitCode: null });
    expect(existsSync(getUiStatePath(stateDir))).toBe(false);
    const { child } = calls[0]!;
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
  });
});

describe("stopUiServer", () => {
  /** A `killFn` that only records, so no real process is ever signalled. */
  function recordingKill() {
    const signals: Array<[number, string]> = [];
    return { signals, killFn: (pid: number, signal: string) => void signals.push([pid, signal]) };
  }

  test("reports not running without metadata", async () => {
    const { signals, killFn } = recordingKill();
    expect(await stopUiServer({ stateDir: tempDir(), killFn })).toEqual({
      status: "not_running",
      staleRemoved: false,
    });
    expect(signals).toEqual([]);
  });

  test.each([
    ["a dead PID", 4321],
    // A recorded PID matching our own can only have been reused.
    ["our own PID", process.pid],
  ])("cleans up metadata for %s without signalling", async (_name, pid) => {
    const stateDir = tempDir();
    writeUiState(stateDir, sampleState(stateDir, pid));
    const { signals, killFn } = recordingKill();

    const result = await stopUiServer({
      stateDir,
      killFn,
      isPidAlive: () => pid === process.pid,
    });

    expect(result).toEqual({ status: "not_running", staleRemoved: true });
    expect(signals).toEqual([]);
    expect(existsSync(getUiStatePath(stateDir))).toBe(false);
  });

  test("terminates a real process with SIGTERM and removes its metadata", async () => {
    const stateDir = tempDir();
    const child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
    children.push(child);
    const state = sampleState(stateDir, child.pid);
    writeUiState(stateDir, state);

    expect(await stopUiServer({ stateDir })).toEqual({ status: "stopped", state });
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(existsSync(getUiStatePath(stateDir))).toBe(false);
  });

  test("keeps the metadata when the process outlives the timeout", async () => {
    const stateDir = tempDir();
    const state = sampleState(stateDir);
    writeUiState(stateDir, state);
    const { signals, killFn } = recordingKill();

    const result = await stopUiServer({
      stateDir,
      killFn,
      isPidAlive: () => true,
      timeoutMs: 20,
      pollIntervalMs: 5,
    });

    expect(result).toEqual({ status: "timeout", state });
    expect(signals).toEqual([[4321, "SIGTERM"]]);
    expect(readUiState(stateDir)).toEqual(state);
  });

  test("treats ESRCH from the signal as already exited", async () => {
    const stateDir = tempDir();
    const state = sampleState(stateDir);
    writeUiState(stateDir, state);

    const result = await stopUiServer({
      stateDir,
      isPidAlive: () => true,
      killFn: () => {
        throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      },
    });

    expect(result).toEqual({ status: "stopped", state });
    expect(existsSync(getUiStatePath(stateDir))).toBe(false);
  });

  test("propagates other signal errors and keeps the metadata", async () => {
    const stateDir = tempDir();
    const state = sampleState(stateDir);
    writeUiState(stateDir, state);

    const result = stopUiServer({
      stateDir,
      isPidAlive: () => true,
      killFn: () => {
        throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      },
    });

    await expect(result).rejects.toThrow("not permitted");
    expect(readUiState(stateDir)).toEqual(state);
  });
});
