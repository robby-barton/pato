/** End-to-end smoke test of the standalone binary, run from outside the repository. */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { getShortGitCommit } from "../scripts/build-binary.ts";
import { isPidAlive } from "../src/cli.ts";
import { readUiState } from "../src/ui/lifecycle.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tmp = mkdtempSync(join(tmpdir(), "pato-compiled-"));
const binary = join(tmp, "pato");
const stateDir = join(tmp, "state");

const env: Record<string, string | undefined> = {
  ...process.env,
  PATO_STATE_DIR: stateDir,
  PATO_RUNS_DIR: join(tmp, "runs"),
  // Keeps the server away from the developer's config and push subscriptions.
  XDG_CONFIG_HOME: join(tmp, "config"),
};
delete env.PATO_GLOBAL_CONFIG;
delete env.PATO_UI_STATIC_DIR;
// `bun test` sets this to "test", which would produce a non-production UI bundle.
delete env.NODE_ENV;

async function run(command: string[], cwd: string = tmpdir()) {
  const child = Bun.spawn(command, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, out, err };
}

function listBuildDir(): string[] {
  const buildDir = join(REPO_ROOT, ".build");
  return existsSync(buildDir) ? readdirSync(buildDir) : [];
}

function freePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = server.port!;
  server.stop(true);
  return port;
}

beforeAll(async () => {
  const before = listBuildDir();
  const build = await run(
    [process.execPath, "run", "build:binary", "--outfile", binary, "--channel", "local"],
    REPO_ROOT,
  );
  if (build.code !== 0) throw new Error(`build:binary failed:\n${build.out}\n${build.err}`);
  accessSync(binary, constants.X_OK);
  expect(listBuildDir()).toEqual(before);
}, 60_000);

// Never leave the detached server behind, even when `pato ui stop` fails.
afterEach(() => {
  const pid = readUiState(stateDir)?.pid;
  if (pid !== undefined && isPidAlive(pid)) process.kill(pid, "SIGKILL");
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

test("reports its build metadata", async () => {
  const commit = getShortGitCommit();

  expect(await run([binary, "--version"])).toEqual({
    code: 0,
    out: `pato ${pkg.version} (local, ${commit})\n`,
    err: "",
  });

  const json = await run([binary, "version", "--json"]);
  expect(json.code).toBe(0);
  expect(JSON.parse(json.out)).toEqual({
    version: pkg.version,
    channel: "local",
    commit,
    buildDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
  });
});

test("serves the embedded UI from a detached daemon until stopped", async () => {
  const port = freePort();
  const url = `http://127.0.0.1:${port}`;

  const start = await run([binary, "ui", "--host", "127.0.0.1", "--port", String(port)]);
  expect(start).toMatchObject({ code: 0, err: "" });
  expect(start.out).toContain(`Pato UI server listening at ${url}\n`);
  const pid = readUiState(stateDir)!.pid;

  const index = await fetch(`${url}/`);
  expect(index.status).toBe(200);
  expect(index.headers.get("content-type")).toContain("text/html");
  const html = await index.text();
  expect(html).toContain("<title>Pato UI</title>");
  // The missing-bundle placeholder has no root element.
  expect(html).toContain('<div id="root">');

  const serviceWorker = await fetch(`${url}/sw.js`);
  expect(serviceWorker.status).toBe(200);
  expect(serviceWorker.headers.get("content-type")).toContain("application/javascript");
  expect(serviceWorker.headers.get("cache-control")).toBe("no-cache");
  expect(await serviceWorker.text()).toBe(
    await Bun.file(join(REPO_ROOT, "web/public/sw.js")).text(),
  );

  const manifest = await fetch(`${url}/manifest.webmanifest`);
  expect(manifest.status).toBe(200);
  expect(manifest.headers.get("content-type")).toContain("application/manifest+json");

  const route = await fetch(`${url}/runs/123`);
  expect(route.status).toBe(200);
  expect(await route.text()).toBe(html);

  expect((await fetch(`${url}/assets/nonexistent.js`)).status).toBe(404);

  expect(await run([binary, "ui", "stop"])).toEqual({
    code: 0,
    out: `Stopped Pato UI (pid ${pid}).\n`,
    err: "",
  });
  expect(isPidAlive(pid)).toBe(false);
  expect(readUiState(stateDir)).toBeNull();
}, 30_000);
