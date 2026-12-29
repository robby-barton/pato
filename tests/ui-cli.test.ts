import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliDependencies, runCli } from "../src/cli.ts";

let runsDir = "";
/** Stands in for a built UI bundle, so tests do not depend on `dist/ui` existing. */
let uiStaticDir = "";

beforeEach(() => {
  runsDir = mkdtempSync(join(tmpdir(), "pato-ui-cli-"));
  uiStaticDir = mkdtempSync(join(tmpdir(), "pato-ui-cli-static-"));
  writeFileSync(join(uiStaticDir, "index.html"), "<h1>built</h1>");
});

afterEach(() => {
  rmSync(runsDir, { recursive: true, force: true });
  rmSync(uiStaticDir, { recursive: true, force: true });
});

async function pato(args: string[], deps: CliDependencies = {}) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: runsDir,
    runsDir,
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

/** Starts `pato ui` on a free port and resolves once it has printed its listening URL. */
async function startUi(deps: CliDependencies = {}) {
  const port = freePort();
  const printed = Promise.withResolvers<string>();
  const done = pato(["ui", "--port", String(port), "--host", "127.0.0.1"], {
    uiStaticDir,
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

describe("pato ui help", () => {
  test.each([[["ui", "--help"]], [["help", "ui"]]])(
    "pato %j documents the options and defaults without side effects",
    async (args) => {
      const res = await pato(args);

      expect(res.code).toBe(0);
      expect(res.err).toBe("");
      expect(res.out).toContain("usage: pato ui [options]");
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
    [["extra"], 'Unexpected argument "extra"'],
  ])("rejects %j", async (args, message) => {
    // Already aborted, so that wrongly accepted arguments fail the test instead of hanging it.
    const res = await pato(["ui", ...args], { signal: AbortSignal.abort() });

    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain(message);
  });
});

describe("pato ui server", () => {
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

  test.each(["SIGINT", "SIGTERM"] as const)("shuts down cleanly on %s", async (signal) => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
    const { url, done } = await startUi();
    await expectHealthy(url);

    process.emit(signal, signal);

    expect(await done).toMatchObject({ code: 0, err: "" });
    expect([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")]).toEqual(before);
  });
});
