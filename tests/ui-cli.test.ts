import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliDependencies, isPidAlive, runCli } from "../src/cli.ts";
import { readUiState, type UiState, writeUiState } from "../src/ui/lifecycle.ts";

let runsDir = "";
/** Stands in for a built UI bundle, so tests do not depend on `dist/ui` existing. */
let uiStaticDir = "";
/** Not created up front, so tests can tell whether a command touched it. */
let stateDir = "";

beforeEach(() => {
  runsDir = mkdtempSync(join(tmpdir(), "pato-ui-cli-"));
  uiStaticDir = mkdtempSync(join(tmpdir(), "pato-ui-cli-static-"));
  writeFileSync(join(uiStaticDir, "index.html"), "<h1>built</h1>");
  stateDir = join(runsDir, "state");
});

afterEach(() => {
  // Never leave a detached server behind, even when a test fails.
  const pid = readUiState(stateDir)?.pid;
  if (pid !== undefined && pid !== process.pid && isPidAlive(pid)) process.kill(pid, "SIGKILL");
  rmSync(runsDir, { recursive: true, force: true });
  rmSync(uiStaticDir, { recursive: true, force: true });
});

async function pato(args: string[], deps: CliDependencies = {}) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: runsDir,
    runsDir,
    stateDir,
    uiStaticDir,
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    ...deps,
  });
  return { code, out, err };
}

function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

/** Starts `pato ui --foreground` on a free port and resolves once it has printed its URL. */
async function startUi(deps: CliDependencies = {}, foregroundFlag = "--foreground") {
  const port = freePort();
  const printed = Promise.withResolvers<string>();
  const done = pato(["ui", foregroundFlag, "--port", String(port), "--host", "127.0.0.1"], {
    ...deps,
    stdout: printed.resolve,
  });
  const line = await Promise.race([
    printed.promise,
    done.then((res) => Promise.reject(new Error(`pato ui exited early: ${res.err}`))),
  ]);
  return { url: `http://127.0.0.1:${port}`, line, done };
}

async function expectHealthy(url: string): Promise<void> {
  const res = await fetch(`${url}/api/health`);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true });
}

/** Starts a detached `pato ui` on a free port. */
async function startDetached(deps: CliDependencies = {}) {
  const port = freePort();
  const res = await pato(["ui", "--port", String(port), "--host", "127.0.0.1"], deps);
  return { ...res, port, url: `http://127.0.0.1:${port}` };
}

async function deadPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""]);
  await child.exited;
  return child.pid;
}

function sampleState(pid: number): UiState {
  return {
    pid,
    host: "100.64.0.7",
    port: 5151,
    url: "http://100.64.0.7:5151",
    startedAt: "2026-03-04T05:06:07.000Z",
    logPath: join(stateDir, "custom.log"),
  };
}

describe("pato ui help", () => {
  test.each([[["ui", "--help"]], [["help", "ui"]]])(
    "pato %j documents the options and defaults without side effects",
    async (args) => {
      const res = await pato(args);

      expect(res.code).toBe(0);
      expect(res.err).toBe("");
      expect(res.out).toContain("usage: pato ui [status|stop|logs] [options]");
      expect(res.out).toMatch(/^ {2}-f, --foreground\s+\S/m);
      expect(res.out).toMatch(/--port <number> .*\(default: 4242\)/);
      expect(res.out).toMatch(/--host <addr> .*\(default: 127\.0\.0\.1\)/);
      expect(readdirSync(runsDir)).toEqual([]);
    },
  );

  test("pato help lists ui", async () => {
    const res = await pato(["help"]);

    expect(res.code).toBe(0);
    expect(res.out).toMatch(/^ {2}ui\s+\S/m);
    expect(readdirSync(runsDir)).toEqual([]);
  });
});

describe("pato ui argument validation", () => {
  test.each([
    [["--port", "0"], '--port must be an integer between 1 and 65535, got "0"'],
    [["--port", "65536"], '--port must be an integer between 1 and 65535, got "65536"'],
    [["--port", "-1"], '--port must be an integer between 1 and 65535, got "-1"'],
    [["--port", "abc"], '--port must be an integer between 1 and 65535, got "abc"'],
    [["--port", "12.34"], '--port must be an integer between 1 and 65535, got "12.34"'],
    [["--port="], '--port must be an integer between 1 and 65535, got ""'],
    [["--host", "   "], "--host must be a non-empty address"],
    [["--host="], "--host must be a non-empty address"],
    [["extra"], 'Unexpected argument "extra". Usage: pato ui [status|stop|logs] [options]'],
    [["status", "again"], 'Unexpected argument "again"'],
    [["stop", "--port", "5151"], '--port does not apply to "pato ui stop"'],
    [["status", "--host=0.0.0.0"], '--host does not apply to "pato ui status"'],
    [["logs", "--foreground"], '--foreground does not apply to "pato ui logs"'],
    [["stop", "-f"], '-f does not apply to "pato ui stop"'],
    [["logs", "-n", "1.5"], '--tail must be a non-negative integer, got "1.5"'],
  ])("rejects %j", async (args, message) => {
    const res = await pato(["ui", ...args]);

    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain(message);
    expect(existsSync(stateDir)).toBe(false);
  });
});

describe("pato ui --foreground", () => {
  test("serves the API at the printed URL until the signal aborts", async () => {
    const controller = new AbortController();
    const { url, line, done } = await startUi({ signal: controller.signal });
    try {
      expect(line).toBe(`Pato UI server listening at ${url}\n`);
      await expectHealthy(url);
    } finally {
      controller.abort();
    }

    expect(await done).toMatchObject({ code: 0, err: "" });
    await expect(fetch(`${url}/api/health`)).rejects.toThrow();
  });

  test.each(["missing", "without index.html"])(
    "warns once but still serves when the UI bundle directory is %s",
    async (kind) => {
      rmSync(join(uiStaticDir, "index.html"));
      const dir = kind === "missing" ? join(uiStaticDir, "nope") : uiStaticDir;
      const controller = new AbortController();
      const { url, line, done } = await startUi({ uiStaticDir: dir, signal: controller.signal });
      try {
        expect(line).toBe(`Pato UI server listening at ${url}\n`);
        await expectHealthy(url);
      } finally {
        controller.abort();
      }

      const res = await done;
      expect(res.code).toBe(0);
      expect(res.err).toMatch(/^Warning: [^\n]*bun run ui:build[^\n]*\n$/);
      expect(res.err).toContain(dir);
    },
  );

  test.each(["SIGINT", "SIGTERM"] as const)("-f shuts down cleanly on %s", async (signal) => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const { url, done } = await startUi({}, "-f");
    await expectHealthy(url);
    writeUiState(stateDir, sampleState(process.pid));

    process.emit(signal, signal);

    expect(await done).toMatchObject({ code: 0, err: "" });
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
    expect(readUiState(stateDir)).toBeNull();
  });

  test.each([
    ["removes ui.json recording its own PID", true],
    ["keeps ui.json recording another PID", false],
  ])("%s on exit", async (_name, owned) => {
    const pid = owned ? process.pid : await deadPid();
    const controller = new AbortController();
    const { done } = await startUi({ signal: controller.signal });
    writeUiState(stateDir, sampleState(pid));

    controller.abort();

    expect((await done).code).toBe(0);
    expect(readUiState(stateDir)).toEqual(owned ? null : sampleState(pid));
  });
});

describe("pato ui detached start", () => {
  test("returns once healthy, persisting metadata and printing how to manage it", async () => {
    const res = await startDetached();

    expect(res).toMatchObject({ code: 0, err: "" });
    const state = readUiState(stateDir)!;
    expect(state).toMatchObject({
      host: "127.0.0.1",
      port: res.port,
      url: res.url,
      logPath: join(stateDir, "ui.log"),
    });
    expect(state.pid).not.toBe(process.pid);
    expect(res.out).toBe(
      `Pato UI server listening at ${res.url}\nPID: ${state.pid}\nLog: ${state.logPath}\n` +
        "Stop it with: pato ui stop\n",
    );
    await expectHealthy(res.url);
  });

  test("prints the missing-bundle warning to the parent's stderr", async () => {
    rmSync(join(uiStaticDir, "index.html"));

    const res = await startDetached();

    expect(res.code).toBe(0);
    expect(res.err).toMatch(/^Warning: [^\n]*bun run ui:build[^\n]*\n$/);
    expect(res.err).toContain(uiStaticDir);
    await expectHealthy(res.url);
  });

  test("takes the static directory from PATO_UI_STATIC_DIR", async () => {
    const previous = process.env.PATO_UI_STATIC_DIR;
    const dir = join(uiStaticDir, "from-env");
    process.env.PATO_UI_STATIC_DIR = dir;
    try {
      const res = await startDetached({ uiStaticDir: undefined });

      expect(res.code).toBe(0);
      expect(res.err).toContain(dir);
    } finally {
      if (previous === undefined) delete process.env.PATO_UI_STATIC_DIR;
      else process.env.PATO_UI_STATIC_DIR = previous;
    }
  });

  test("reports the running server instead of starting a second one", async () => {
    const first = await startDetached();
    const state = readUiState(stateDir)!;

    const second = await startDetached();

    expect(second).toMatchObject({
      code: 0,
      err: "",
      out: `Pato UI is already running at ${first.url} (pid ${state.pid}).\n`,
    });
    expect(readUiState(stateDir)).toEqual(state);
    await expect(fetch(`${second.url}/api/health`)).rejects.toThrow();
  });

  test("replaces stale metadata", async () => {
    writeUiState(stateDir, sampleState(await deadPid()));

    const res = await startDetached();

    expect(res.code).toBe(0);
    expect(readUiState(stateDir)?.port).toBe(res.port);
    await expectHealthy(res.url);
  });

  test("exits non-zero with the log tail when the server cannot start", async () => {
    const blocker = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response(null, { status: 404 }),
    });
    try {
      const res = await pato(["ui", "--port", String(blocker.port)]);

      expect(res.code).toBe(1);
      expect(res.out).toBe("");
      expect(res.err).toContain("Pato UI server exited with code 1.");
      expect(res.err).toContain(`Log: ${join(stateDir, "ui.log")}\nError: `);
      expect(res.err).toContain(String(blocker.port));
      expect(readUiState(stateDir)).toBeNull();
    } finally {
      blocker.stop(true);
    }
  });
});

describe("pato ui status", () => {
  test("reports a running server", async () => {
    const { url } = await startDetached();
    const { pid, logPath } = readUiState(stateDir)!;

    expect(await pato(["ui", "status"])).toEqual({
      code: 0,
      out: `Pato UI is running.\nPID: ${pid}\nURL: ${url}\nLog: ${logPath}\n`,
      err: "",
    });
  });

  test("reports a stopped server", async () => {
    expect(await pato(["ui", "status"])).toEqual({
      code: 0,
      out: `Pato UI is stopped.\nLog: ${join(stateDir, "ui.log")}\n`,
      err: "",
    });
  });

  test("cleans up metadata for a dead PID", async () => {
    writeUiState(stateDir, sampleState(await deadPid()));

    const res = await pato(["ui", "status"]);

    expect(res.code).toBe(0);
    expect(res.out).toBe(
      `Pato UI is stopped (removed stale metadata).\nLog: ${join(stateDir, "custom.log")}\n`,
    );
    expect(readUiState(stateDir)).toBeNull();
  });
});

describe("pato ui stop", () => {
  test("terminates the detached server and removes ui.json", async () => {
    const { url } = await startDetached();
    const { pid } = readUiState(stateDir)!;

    const res = await pato(["ui", "stop"]);

    expect(res).toEqual({ code: 0, out: `Stopped Pato UI (pid ${pid}).\n`, err: "" });
    expect(isPidAlive(pid)).toBe(false);
    expect(existsSync(join(stateDir, "ui.json"))).toBe(false);
    await expect(fetch(`${url}/api/health`)).rejects.toThrow();
  });

  test("reports when nothing is running", async () => {
    expect(await pato(["ui", "stop"])).toEqual({
      code: 0,
      out: "Pato UI is not running.\n",
      err: "",
    });
  });

  test("cleans up metadata for a dead PID", async () => {
    writeUiState(stateDir, sampleState(await deadPid()));

    const res = await pato(["ui", "stop"]);

    expect(res.out).toBe("Pato UI is not running (removed stale metadata).\n");
    expect(readUiState(stateDir)).toBeNull();
  });

  test("fails when the process ignores SIGTERM", async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)',
      ],
      { stdout: "pipe" },
    );
    try {
      await child.stdout.getReader().read();
      writeUiState(stateDir, sampleState(child.pid));

      const res = await pato(["ui", "stop"]);

      expect(res).toEqual({
        code: 1,
        out: "",
        err: `Error: Pato UI (pid ${child.pid}) did not exit after SIGTERM.\n`,
      });
      expect(readUiState(stateDir)?.pid).toBe(child.pid);
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
  }, 10_000);
});

describe("pato ui logs", () => {
  const lines = Array.from({ length: 60 }, (_, i) => `entry ${i + 1}\n`);

  function writeLog(content: string): void {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "ui.log"), content);
  }

  test.each(["missing", "empty"])("names the log path when the log is %s", async (kind) => {
    if (kind === "empty") writeLog("");

    expect(await pato(["ui", "logs"])).toEqual({
      code: 0,
      out: `No UI log output yet. Log: ${join(stateDir, "ui.log")}\n`,
      err: "",
    });
  });

  test.each([
    [[], lines.slice(10)],
    [["-n", "3"], lines.slice(57)],
    [["--tail=2"], lines.slice(58)],
    [["--tail", "0"], []],
  ])("prints the tail of the log with %j", async (args, expected) => {
    writeLog(lines.join(""));

    expect(await pato(["ui", "logs", ...args])).toEqual({
      code: 0,
      out: expected.join(""),
      err: "",
    });
  });
});
