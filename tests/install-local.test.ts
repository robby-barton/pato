import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { getShortGitCommit } from "../scripts/build-binary.ts";
import {
  type InstallLocalOptions,
  installLocalBinary,
  isDirOnPath,
} from "../scripts/install-local.ts";
import { readUiState, writeUiState } from "../src/ui/lifecycle.ts";

let tmp: string;
let installDir: string;
let stateDir: string;
let target: string;
let out: string;
let err: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "pato-install-local-"));
  installDir = join(tmp, "nested", "bin");
  stateDir = join(tmp, "state");
  target = join(installDir, "pato");
  out = "";
  err = "";
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function install(options: InstallLocalOptions = {}): Promise<string> {
  return installLocalBinary({
    buildFn: ({ outfile }) => writeFileSync(outfile, "new binary"),
    spawnUiRestart: () => Promise.reject(new Error("unexpected UI restart")),
    env: { PATO_INSTALL_DIR: installDir, PATO_STATE_DIR: stateDir, PATH: installDir },
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
    ...options,
  });
}

function writeExistingBinary(): void {
  mkdirSync(installDir, { recursive: true });
  writeFileSync(target, "old binary");
  chmodSync(target, 0o700);
}

/** A recorded daemon that stays alive until it is signalled. */
function fakeDaemon() {
  writeUiState(stateDir, {
    pid: 987654,
    host: "100.64.0.7",
    port: 5151,
    url: "http://100.64.0.7:5151",
    startedAt: "2026-03-04T05:06:07.000Z",
    logPath: join(stateDir, "ui.log"),
  });
  const signals: Array<[number, NodeJS.Signals]> = [];
  return {
    signals,
    isPidAlive: () => signals.length === 0,
    killFn: (pid: number, signal: NodeJS.Signals) => {
      signals.push([pid, signal]);
    },
  };
}

describe("isDirOnPath", () => {
  const path = ["/usr/bin", "", "/opt/tools/bin/", "/home/me/.local/bin"].join(delimiter);

  test.each(["/usr/bin", "/opt/tools/bin", "/home/me/.local/bin/"])("finds %s", (dir) => {
    expect(isDirOnPath(dir, path)).toBe(true);
  });

  test.each(["/usr", "/usr/bin/extra", "/home/me/bin"])("does not find %s", (dir) => {
    expect(isDirOnPath(dir, path)).toBe(false);
  });

  test("ignores empty entries rather than treating them as the cwd", () => {
    expect(isDirOnPath(process.cwd(), path)).toBe(false);
  });
});

describe("installLocalBinary", () => {
  test("builds beside the target, then atomically replaces it with mode 0755", async () => {
    writeExistingBinary();
    const oldInode = statSync(target).ino;
    const builds: unknown[] = [];

    const installed = await install({
      buildFn: (options) => {
        builds.push(options);
        writeFileSync(options.outfile, "new binary", { mode: 0o600 });
        expect(readFileSync(target, "utf-8")).toBe("old binary");
      },
    });

    expect(installed).toBe(target);
    expect(builds).toEqual([
      {
        outfile: join(installDir, `.pato.tmp.${process.pid}`),
        version: pkg.version,
        channel: "local",
        commit: getShortGitCommit(),
        skipUiBuild: false,
      },
    ]);
    expect(readFileSync(target, "utf-8")).toBe("new binary");
    expect(statSync(target).mode & 0o777).toBe(0o755);
    expect(statSync(target).ino).not.toBe(oldInode);
    expect(readdirSync(installDir)).toEqual(["pato"]);
    expect(out).toContain(target);
    expect(err).toBe("");
  });

  test("creates a missing install directory", async () => {
    await install();
    expect(readFileSync(target, "utf-8")).toBe("new binary");
  });

  test("keeps the old binary and removes the temp file when the build fails", async () => {
    writeExistingBinary();

    const result = install({
      buildFn: ({ outfile }) => {
        writeFileSync(outfile, "partial");
        throw new Error("compile exploded");
      },
    });

    await expect(result).rejects.toThrow("compile exploded");
    expect(readFileSync(target, "utf-8")).toBe("old binary");
    expect(readdirSync(installDir)).toEqual(["pato"]);
  });

  test("warns when the install directory is not on PATH", async () => {
    await install({
      env: { PATO_INSTALL_DIR: installDir, PATO_STATE_DIR: stateDir, PATH: dirname(installDir) },
    });

    expect(err).toContain(`Warning: ${installDir} is not on your PATH`);
    expect(err).toContain(`export PATH="${installDir}:$PATH"`);
  });

  test("restarts a running UI daemon from the new binary on the same host and port", async () => {
    writeExistingBinary();
    const daemon = fakeDaemon();
    const restarts: string[][] = [];

    await install({
      isPidAlive: daemon.isPidAlive,
      killFn: daemon.killFn,
      spawnUiRestart: async (command) => {
        // The old daemon is gone and the new binary is in place by now.
        expect(daemon.signals).toEqual([[987654, "SIGTERM"]]);
        expect(readUiState(stateDir)).toBeNull();
        expect(readFileSync(target, "utf-8")).toBe("new binary");
        restarts.push(command);
        return 0;
      },
    });

    expect(restarts).toEqual([[target, "ui", "--host", "100.64.0.7", "--port", "5151"]]);
    expect(out).toContain("Pato UI restarted.");
    expect(err).toBe("");
  });

  test("warns, but keeps the install, when the UI restart fails", async () => {
    const daemon = fakeDaemon();

    await install({
      isPidAlive: daemon.isPidAlive,
      killFn: daemon.killFn,
      spawnUiRestart: async () => 3,
    });

    expect(readFileSync(target, "utf-8")).toBe("new binary");
    expect(err).toContain('could not restart Pato UI: "pato ui" exited with code 3');
    expect(err).toContain(`${target} ui --host 100.64.0.7 --port 5151`);
    expect(out).not.toContain("Pato UI restarted.");
  });
});
