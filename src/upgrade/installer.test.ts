import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUiState, type UiState, writeUiState } from "../ui/lifecycle.ts";
import {
  createDefaultUiDaemonController,
  downloadAndReplaceBinary,
  handoffUiDaemon,
  type UiDaemonController,
} from "./installer.ts";

const OLD_BYTES = "old binary";
const NEW_BYTES = "new binary";
const NEW_SHA = createHash("sha256").update(NEW_BYTES).digest("hex");
const TMP_NAME = `.pato.upgrade.${process.pid}.tmp`;

let server: ReturnType<typeof Bun.serve>;
let tmp: string;
let binDir: string;
let target: string;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: (req) =>
      new URL(req.url).pathname === "/pato"
        ? new Response(NEW_BYTES)
        : new Response("missing", { status: 404 }),
  });
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "pato-installer-")));
  binDir = join(tmp, "bin");
  target = join(binDir, "pato");
  mkdirSync(binDir);
  writeFileSync(target, OLD_BYTES);
  chmodSync(target, 0o700);
});

afterEach(() => {
  chmodSync(binDir, 0o755);
  rmSync(tmp, { recursive: true, force: true });
});

function replace(overrides: { path?: string; sha?: string; targetPath?: string } = {}) {
  const { path = "/pato", sha = NEW_SHA, targetPath = target } = overrides;
  return downloadAndReplaceBinary({
    downloadUrl: new URL(path, server.url).href,
    expectedSha256: sha,
    targetPath,
  });
}

function expectUntouched(): void {
  expect(readFileSync(target, "utf-8")).toBe(OLD_BYTES);
  expect(statSync(target).mode & 0o777).toBe(0o700);
  expect(readdirSync(binDir)).toEqual(["pato"]);
}

describe("downloadAndReplaceBinary", () => {
  test("stages beside the real target of a symlink, then renames over it with mode 0755", async () => {
    const linkDir = join(tmp, "links");
    const link = join(linkDir, "pato");
    mkdirSync(linkDir);
    symlinkSync(target, link);
    const renames: unknown[] = [];
    const realRename = fs.renameSync;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      renames.push({
        from,
        to,
        staged: readFileSync(from, "utf-8"),
        mode: statSync(from).mode & 0o777,
        current: readFileSync(to, "utf-8"),
      });
      realRename(from, to);
    });

    try {
      expect(await replace({ targetPath: link, sha: NEW_SHA.toUpperCase() })).toBe(target);
    } finally {
      spy.mockRestore();
    }

    expect(renames).toEqual([
      {
        from: join(binDir, TMP_NAME),
        to: target,
        staged: NEW_BYTES,
        mode: 0o755,
        current: OLD_BYTES,
      },
    ]);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(link, "utf-8")).toBe(NEW_BYTES);
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(readdirSync(binDir)).toEqual(["pato"]);
    expect(readdirSync(linkDir)).toEqual(["pato"]);
  });

  test("installs to a target that does not exist yet", async () => {
    rmSync(target);

    expect(await replace()).toBe(target);
    expect(readFileSync(target, "utf-8")).toBe(NEW_BYTES);
  });

  test("rejects a checksum mismatch without touching the binary", async () => {
    const wrong = createHash("sha256").update("something else").digest("hex");

    await expect(replace({ sha: wrong })).rejects.toThrow(
      `expected ${wrong}, got ${NEW_SHA}. The existing binary was not changed.`,
    );
    expectUntouched();
  });

  test("rejects an HTTP failure without touching the binary", async () => {
    await expect(replace({ path: "/nope" })).rejects.toThrow("HTTP 404");
    expectUntouched();
  });

  // Root ignores directory permissions.
  test.skipIf(process.getuid?.() === 0)("explains a non-writable directory", async () => {
    chmodSync(binDir, 0o555);

    await expect(replace()).rejects.toThrow(
      `the directory ${binDir} is not writable (EACCES). Re-run with sudo, or reinstall pato to ~/.local/bin.`,
    );
    expectUntouched();
  });

  test("explains EPERM from the rename and removes the temp file", async () => {
    const spy = spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });

    try {
      await expect(replace()).rejects.toThrow(
        `the directory ${binDir} is not writable (EPERM). Re-run with sudo, or reinstall pato to ~/.local/bin.`,
      );
    } finally {
      spy.mockRestore();
    }
    expectUntouched();
  });
});

const STATE: UiState = {
  pid: 987654,
  host: "100.64.0.7",
  port: 5151,
  url: "http://100.64.0.7:5151",
  startedAt: "2026-03-04T05:06:07.000Z",
  logPath: "/tmp/ui.log",
};

describe("handoffUiDaemon", () => {
  async function handoff(overrides: Partial<UiDaemonController> = {}) {
    const calls: unknown[] = [];
    let out = "";
    let err = "";
    await handoffUiDaemon({
      controller: {
        inspect: () => ({ running: true, state: STATE }),
        stop: async () => {
          calls.push("stop");
          return { status: "stopped", state: STATE };
        },
        start: async (options) => {
          calls.push(options);
        },
        ...overrides,
      },
      binaryPath: "/opt/new/pato",
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
    });
    return { calls, out, err };
  }

  test("does nothing when no daemon is running", async () => {
    const result = await handoff({
      inspect: () => ({ running: false, staleRemoved: false, logPath: STATE.logPath }),
    });

    expect(result).toEqual({ calls: [], out: "", err: "" });
  });

  test("stops, then starts the new binary on the previous host and port", async () => {
    const { calls, out, err } = await handoff();

    expect(calls).toEqual([
      "stop",
      { binaryPath: "/opt/new/pato", host: "100.64.0.7", port: 5151 },
    ]);
    expect(out).toBe("Restarted Pato UI with the new binary at http://100.64.0.7:5151.\n");
    expect(err).toBe("");
  });

  test.each<[string, Partial<UiDaemonController>]>([
    ["the stop throws", { stop: () => Promise.reject(new Error("kill denied")) }],
    ["the stop times out", { stop: async () => ({ status: "timeout", state: STATE }) }],
    ["the start throws", { start: () => Promise.reject(new Error("port busy")) }],
  ])("warns without throwing when %s", async (_name, overrides) => {
    const { out, err } = await handoff(overrides);

    expect(out).toBe("");
    expect(err).toContain("Warning: could not restart Pato UI");
    expect(err).toContain("pato ui stop && pato ui");
  });
});

describe("createDefaultUiDaemonController", () => {
  test("inspects and stops the daemon recorded in the state directory", async () => {
    const stateDir = join(tmp, "state");
    const daemon = Bun.spawn(["sleep", "30"]);
    const state = { ...STATE, pid: daemon.pid };
    writeUiState(stateDir, state);
    const controller = createDefaultUiDaemonController({ env: { PATO_STATE_DIR: stateDir } });

    try {
      expect(controller.inspect()).toEqual({ running: true, state });
      expect(await controller.stop()).toEqual({ status: "stopped", state });
      await daemon.exited;
      expect(daemon.signalCode).toBe("SIGTERM");
      expect(readUiState(stateDir)).toBeNull();
    } finally {
      daemon.kill();
    }
  });

  test("starts the given binary with the configured paths in its environment", async () => {
    const record = join(tmp, "record");
    writeFileSync(
      target,
      '#!/bin/sh\nprintf "%s\\n" "$*" "$PATO_STATE_DIR" "$PATO_RUNS_DIR" ' +
        '"$PATO_GLOBAL_CONFIG" "$PATO_UI_STATIC_DIR" > "$RECORD"\n',
    );
    chmodSync(target, 0o755);
    const controller = createDefaultUiDaemonController({
      stateDir: join(tmp, "state"),
      runsDir: join(tmp, "runs"),
      globalConfigPath: join(tmp, "config.yaml"),
      uiStaticDir: join(tmp, "static"),
      env: { RECORD: record },
    });

    await controller.start({ binaryPath: target, host: "100.64.0.7", port: 5151 });

    expect(readFileSync(record, "utf-8").split("\n")).toEqual([
      "ui --host 100.64.0.7 --port 5151",
      join(tmp, "state"),
      join(tmp, "runs"),
      join(tmp, "config.yaml"),
      join(tmp, "static"),
      "",
    ]);
  });

  test("throws when the start command exits non-zero", async () => {
    const controller = createDefaultUiDaemonController({
      stateDir: join(tmp, "state"),
      spawnCommand: async () => 3,
    });

    await expect(
      controller.start({ binaryPath: target, host: "127.0.0.1", port: 4242 }),
    ).rejects.toThrow('"pato ui" exited with code 3');
  });
});
