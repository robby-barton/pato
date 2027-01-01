/**
 * `pato upgrade` end to end: `runCli` against a local release server and a real binary file.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatCommandHelp, getCommandHelp } from "../cli/help.ts";
import { runCli } from "../cli.ts";
import type { UpgradeDependencies } from "../commands/upgrade.ts";
import { writeUiState } from "../ui/lifecycle.ts";
import { type BuildInfo, formatVersionString, getBuildInfo } from "../version.ts";
import type { UiDaemonController } from "./installer.ts";

const ASSET = "pato-linux-arm64";
const OLD_BYTES = "old binary";

const routes = new Map<string, string>();
let requests: string[] = [];

const server = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    requests.push(path);
    const body = routes.get(path);
    return body === undefined ? new Response("Not Found", { status: 404 }) : new Response(body);
  },
});
const origin = `http://localhost:${server.port}`;

const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

function publish(
  tag: string,
  release: { version: string; channel: "stable" | "unstable"; commit: string },
  bytes: string,
  checksum = sha256(bytes),
): void {
  const base = `/download/${tag}`;
  const metadata = { ...release, tag, shortCommit: release.commit.slice(0, 7) };
  routes.set(`${base}/release-metadata.json`, JSON.stringify(metadata));
  routes.set(
    `${base}/checksums.txt`,
    `${sha256("another platform")}  pato-linux-x64\n${checksum}  ${ASSET}\n`,
  );
  routes.set(`${base}/${ASSET}`, bytes);
}

function publishDefaults(): void {
  routes.set("/repos/acme/pato/releases/latest", JSON.stringify({ tag_name: "v0.2.0" }));
  publish("v0.2.0", { version: "0.2.0", channel: "stable", commit: "2222222aaa" }, "stable 0.2.0");
  publish("v0.1.5", { version: "0.1.5", channel: "stable", commit: "1515151bbb" }, "pinned 0.1.5");
  publish("unstable", { version: "0.3.0", channel: "unstable", commit: "bbbb222ccc" }, "nightly");
}

const STABLE = getBuildInfo({ version: "0.1.0", channel: "stable", commit: "1010101" });
const UNSTABLE = getBuildInfo({ version: "0.3.0", channel: "unstable", commit: "aaaa111" });

let tmp: string;
let binDir: string;
let target: string;

beforeEach(() => {
  routes.clear();
  requests = [];
  publishDefaults();
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "pato-upgrade-")));
  binDir = join(tmp, "bin");
  target = join(binDir, "pato");
  mkdirSync(binDir);
  writeFileSync(target, OLD_BYTES);
  chmodSync(target, 0o700);
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

afterAll(() => {
  server.stop(true);
});

async function pato(args: string[], upgradeDeps: Partial<UpgradeDependencies> = {}) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: tmp,
    // Never the real state directory: a successful upgrade restarts the daemon recorded there.
    stateDir: join(tmp, "state"),
    env: {
      PATO_REPO: "acme/pato",
      PATO_GITHUB_API_URL: origin,
      PATO_RELEASE_BASE_URL: origin,
    },
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    upgradeDeps: {
      buildInfo: STABLE,
      isCompiledBinary: () => true,
      execPath: target,
      platform: "linux",
      arch: "arm64",
      ...upgradeDeps,
    },
  });
  return { code, out, err };
}

function expectReplaced(bytes: string): void {
  expect(readFileSync(target, "utf-8")).toBe(bytes);
  expect(statSync(target).mode & 0o777).toBe(0o755);
  expect(readdirSync(binDir)).toEqual(["pato"]);
}

function expectUntouched(): void {
  expect(readFileSync(target, "utf-8")).toBe(OLD_BYTES);
  expect(statSync(target).mode & 0o777).toBe(0o700);
  expect(readdirSync(binDir)).toEqual(["pato"]);
}

describe("upgrading the binary", () => {
  test("upgrades to the latest stable release", async () => {
    expect(await pato(["upgrade"])).toEqual({
      code: 0,
      out: "Upgraded pato: 0.1.0 -> 0.2.0\n",
      err: "",
    });
    expectReplaced("stable 0.2.0");
  });

  test("upgrades an unstable build to a newer commit", async () => {
    const result = await pato(["upgrade", "--unstable"], { buildInfo: UNSTABLE });

    expect(result).toEqual({
      code: 0,
      out: "Upgraded pato: 0.3.0 (unstable, aaaa111) -> 0.3.0 (unstable, bbbb222)\n",
      err: "",
    });
    expectReplaced("nightly");
  });

  test.each([[["--version", "v0.1.5"]], [["--version", "0.1.5"]], [["--version=v0.1.5"]]])(
    "installs the release named by %j",
    async (flags) => {
      const result = await pato(["upgrade", ...flags]);

      expect(result).toEqual({ code: 0, out: "Upgraded pato: 0.1.0 -> 0.1.5\n", err: "" });
      expectReplaced("pinned 0.1.5");
    },
  );

  test.each<[string, BuildInfo, string, string]>([
    ["--unstable", STABLE, "0.1.0 -> 0.3.0 (unstable, bbbb222)", "nightly"],
    ["--stable", UNSTABLE, "0.3.0 (unstable, aaaa111) -> 0.2.0", "stable 0.2.0"],
  ])("switches channel with %s", async (flag, buildInfo, transition, bytes) => {
    const result = await pato(["upgrade", flag], { buildInfo });

    expect(result).toEqual({ code: 0, out: `Upgraded pato: ${transition}\n`, err: "" });
    expectReplaced(bytes);
  });

  test("does nothing when up to date, unless forced", async () => {
    const buildInfo = { ...STABLE, version: "0.2.0" };

    expect(await pato(["upgrade"], { buildInfo })).toEqual({
      code: 0,
      out: "pato is already up to date (0.2.0).\n",
      err: "",
    });
    expectUntouched();
    expect(requests).not.toContain(`/download/v0.2.0/${ASSET}`);

    expect(await pato(["upgrade", "--force"], { buildInfo })).toEqual({
      code: 0,
      out: "Upgraded pato: 0.2.0 -> 0.2.0\n",
      err: "",
    });
    expectReplaced("stable 0.2.0");
  });

  test("leaves the binary untouched on a checksum mismatch", async () => {
    const wrong = sha256("tampered");
    publish(
      "v0.2.0",
      { version: "0.2.0", channel: "stable", commit: "2222222aaa" },
      "corrupt download",
      wrong,
    );

    const result = await pato(["upgrade"]);

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain(`expected ${wrong}, got ${sha256("corrupt download")}`);
    expectUntouched();
  });

  test("fails cleanly on an unsupported platform", async () => {
    const result = await pato(["upgrade"], { platform: "win32" });

    expect(result.code).toBe(1);
    expect(result.err).toContain("Unsupported operating system: win32");
    expectUntouched();
    expect(requests).toEqual([]);
  });
});

describe("--check", () => {
  test.each<[string, Partial<UpgradeDependencies>, string]>([
    ["an available update", {}, "Update available: 0.1.0 -> 0.2.0\n"],
    [
      "an up-to-date build",
      { buildInfo: { ...STABLE, version: "0.2.0" } },
      "pato is already up to date (0.2.0).\n",
    ],
    [
      "an update from a source checkout",
      {
        isCompiledBinary: () => false,
        buildInfo: getBuildInfo({ version: "0.1.0", channel: "dev", commit: "dev" }),
        // Would be Homebrew-managed `bun` when running from source.
        realpathFn: () => "/opt/homebrew/bin/bun",
      },
      "Update available: 0.1.0 (dev) -> 0.2.0\n",
    ],
  ])("reports %s without installing", async (_name, deps, out) => {
    expect(await pato(["upgrade", "--check"], deps)).toEqual({ code: 0, out, err: "" });
    expectUntouched();
    expect(requests).not.toContain(`/download/v0.2.0/${ASSET}`);
  });
});

describe("install guards", () => {
  test("refuses to replace anything when running from source, even under Homebrew", async () => {
    const result = await pato(["upgrade", "--force"], {
      isCompiledBinary: () => false,
      realpathFn: () => "/opt/homebrew/bin/bun",
    });

    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("running from source");
    expect(result.err).toContain("git pull");
    expect(result.err).toContain("bun run install:local");
    expectUntouched();
    expect(requests).toEqual([]);
  });

  test("defers to Homebrew for a Homebrew-managed binary", async () => {
    const result = await pato(["upgrade", "--force"], {
      realpathFn: () => "/usr/local/Cellar/pato/0.1.0/bin/pato",
    });

    expect(result).toEqual({
      code: 0,
      out: "pato is managed by Homebrew. Run: brew upgrade pato\n",
      err: "",
    });
    expectUntouched();
    expect(requests).toEqual([]);
  });
});

describe("pato ui handoff", () => {
  const state = {
    pid: 987654,
    host: "100.64.0.7",
    port: 5151,
    url: "http://100.64.0.7:5151",
    startedAt: "2026-03-04T05:06:07.000Z",
    logPath: "/tmp/ui.log",
  };

  function fakeDaemon(running: boolean, start?: UiDaemonController["start"]) {
    const calls: unknown[] = [];
    const daemonController: UiDaemonController = {
      inspect: () =>
        running
          ? { running: true, state }
          : { running: false, staleRemoved: false, logPath: state.logPath },
      stop: async () => {
        calls.push("stop");
        return { status: "stopped", state };
      },
      start:
        start ??
        (async (options) => {
          calls.push({ ...options, installed: readFileSync(options.binaryPath, "utf-8") });
        }),
    };
    return { calls, daemonController };
  }

  test("restarts a running daemon from the new binary", async () => {
    const { calls, daemonController } = fakeDaemon(true);

    const result = await pato(["upgrade"], { daemonController });

    expect(result.code).toBe(0);
    expect(calls).toEqual([
      "stop",
      { binaryPath: target, host: "100.64.0.7", port: 5151, installed: "stable 0.2.0" },
    ]);
  });

  test("leaves a stopped daemon alone", async () => {
    const { calls, daemonController } = fakeDaemon(false);

    expect((await pato(["upgrade"], { daemonController })).code).toBe(0);
    expect(calls).toEqual([]);
  });

  test("only warns when the restart fails", async () => {
    const { daemonController } = fakeDaemon(true, () => Promise.reject(new Error("port busy")));

    const result = await pato(["upgrade"], { daemonController });

    expect(result.code).toBe(0);
    expect(result.out).toBe("Upgraded pato: 0.1.0 -> 0.2.0\n");
    expect(result.err).toContain("port busy");
    expect(result.err).toContain("pato ui stop && pato ui");
    expectReplaced("stable 0.2.0");
  });

  test("uses the daemon recorded in the state directory by default", async () => {
    const record = join(tmp, "record");
    const script = `#!/bin/sh\necho "$* $PATO_STATE_DIR" > '${record}'\n`;
    publish("v0.2.0", { version: "0.2.0", channel: "stable", commit: "2222222aaa" }, script);
    const daemon = Bun.spawn(["sleep", "30"]);
    writeUiState(join(tmp, "state"), { ...state, pid: daemon.pid });

    try {
      expect((await pato(["upgrade"])).code).toBe(0);
      await daemon.exited;
      expect(daemon.signalCode).toBe("SIGTERM");
      expect(readFileSync(record, "utf-8")).toBe(
        `ui --host 100.64.0.7 --port 5151 ${join(tmp, "state")}\n`,
      );
    } finally {
      daemon.kill();
    }
  });
});

describe("CLI routing", () => {
  test.each([[["upgrade", "--help"]], [["help", "upgrade"]]])(
    "pato %j prints the help entry",
    async (args) => {
      expect(await pato(args)).toEqual({
        code: 0,
        out: formatCommandHelp(getCommandHelp("upgrade")!),
        err: "",
      });
      expect(requests).toEqual([]);
    },
  );

  test.each<[string[], string]>([
    [["upgrade", "--stable", "--unstable"], "--stable and --unstable cannot be combined"],
    [["upgrade", "--version", "v0.1.5", "--unstable"], "--unstable and --version cannot be"],
    [["upgrade", "--version=v0.1.5", "--stable"], "--stable and --version cannot be"],
    [["upgrade", "now"], 'Unexpected argument "now"'],
    [["upgrade", "--version"], "Missing value for flag --version"],
    [["upgrade", "--version", "--check"], "Missing value for flag --version"],
    [["upgrade", "--version="], "Missing value for flag --version"],
    [["--version", "upgrade"], "--version requires a tag"],
  ])("pato %j is a usage error", async (args, message) => {
    const result = await pato(args);

    expect(result.code).toBe(1);
    expect(result.err).toContain(message);
    expectUntouched();
    expect(requests).toEqual([]);
  });

  test.each([[["--version"]], [["-v"]]])("pato %j still prints the version", async (args) => {
    expect(await pato(args)).toEqual({ code: 0, out: `${formatVersionString()}\n`, err: "" });
  });
});
