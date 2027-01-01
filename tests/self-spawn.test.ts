import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { buildUiChildCommand } from "../src/ui/lifecycle.ts";
import { getSelfSpawnCommand, isCompiledBinary } from "../src/utils/self-spawn.ts";

const DEV = { bunMain: "/work/pato/src/cli.ts", execPath: "/opt/bun/bin/bun" };
const INSTALLED = "/home/user/.local/bin/pato";

describe("isCompiledBinary", () => {
  test.each(["/$bunfs/root/pato", "B:/~BUN/root/pato.exe", "B:\\~BUN\\root\\pato.exe"])(
    "detects the virtual entry %s, even when the executable is named bun",
    (bunMain) => {
      expect(isCompiledBinary({ bunMain, execPath: "/usr/local/bin/bun" })).toBe(true);
    },
  );

  test("detects an executable other than the bun runtime", () => {
    expect(isCompiledBinary({ bunMain: DEV.bunMain, execPath: INSTALLED })).toBe(true);
  });

  test.each(["/opt/bun/bin/bun", "/opt/bun/bin/BUN.EXE"])(
    "is false for %s running a local script",
    (execPath) => {
      expect(isCompiledBinary({ bunMain: DEV.bunMain, execPath })).toBe(false);
    },
  );

  test("is false by default under `bun test`", () => {
    expect(isCompiledBinary()).toBe(false);
  });
});

describe("getSelfSpawnCommand", () => {
  test.each([
    ["a virtual Bun.main", { bunMain: "/$bunfs/root/pato", execPath: "/srv/bin/bun" }],
    ["a non-bun executable", { bunMain: DEV.bunMain, execPath: INSTALLED }],
  ])("omits the entry script for %s", (_name, options) => {
    expect(
      getSelfSpawnCommand(["ui", "--foreground"], {
        ...options,
        entryScriptPath: "/work/pato/src/cli.ts",
      }),
    ).toEqual([options.execPath, "ui", "--foreground"]);
  });

  test("runs the entry script through bun in dev mode", () => {
    expect(
      getSelfSpawnCommand(["ui", "--port", "5151"], {
        ...DEV,
        entryScriptPath: "/elsewhere/entry.ts",
      }),
    ).toEqual([DEV.execPath, "/elsewhere/entry.ts", "ui", "--port", "5151"]);
  });

  test("defaults to this runtime running src/cli.ts", () => {
    expect(getSelfSpawnCommand(["status"])).toEqual([
      process.execPath,
      resolve(import.meta.dir, "../src/cli.ts"),
      "status",
    ]);
  });
});

describe("buildUiChildCommand in a compiled binary", () => {
  test("omits the entry path even when it exists on disk", () => {
    expect(
      buildUiChildCommand({
        cliEntryPath: import.meta.path,
        host: "100.64.0.7",
        port: 6161,
        execPath: INSTALLED,
      }),
    ).toEqual([INSTALLED, "ui", "--foreground", "--host", "100.64.0.7", "--port", "6161"]);
  });
});
