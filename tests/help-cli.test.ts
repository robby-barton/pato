import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatCommandHelp, getCommandHelp, getRegisteredCommandNames } from "../src/cli/help.ts";
import { getUsageText, runCli } from "../src/cli.ts";
import type { AdapterRegistry } from "../src/engine/adapters/index.ts";

// End-to-end coverage of help routing through `runCli`.

let workDir = "";
let runsDir = "";
/** Side effects attempted by a help invocation; must stay empty. */
let sideEffects: string[] = [];

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "pato-help-cwd-"));
  runsDir = mkdtempSync(join(tmpdir(), "pato-help-runs-"));
  sideEffects = [];
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
  rmSync(runsDir, { recursive: true, force: true });
});

async function pato(args: string[]) {
  let out = "";
  let err = "";
  const forbidden = (name: string) => (): never => {
    sideEffects.push(name);
    throw new Error(`help must not use ${name}`);
  };
  const code = await runCli(args, {
    cwd: workDir,
    runsDir,
    adapters: new Proxy({} as AdapterRegistry, { get: forbidden("adapters") }),
    spawnDaemon: forbidden("spawnDaemon"),
    spawnPlanner: forbidden("spawnPlanner"),
    confirm: forbidden("confirm"),
    stdout: (text) => {
      out += text;
    },
    stderr: (text) => {
      err += text;
    },
  });
  return { code, out, err };
}

function expectNoSideEffects(): void {
  expect(sideEffects).toEqual([]);
  expect(readdirSync(runsDir)).toEqual([]);
  expect(readdirSync(workDir)).toEqual([]);
}

describe("top-level help", () => {
  test.each([
    [[]],
    [["--help"]],
    [["-h"]],
    [["help"]],
    [["help", "--help"]],
    [["help", "-h"]],
    [["help", "help"]],
  ])("pato %j prints the overview", async (args) => {
    expect(await pato(args)).toEqual({ code: 0, out: getUsageText(), err: "" });
    expectNoSideEffects();
  });

  test("lists every command compactly without subcommand option blocks", () => {
    const usage = getUsageText();

    for (const name of getRegisteredCommandNames()) {
      expect(usage).toMatch(new RegExp(`^  ${name}\\s+\\S`, "m"));
    }
    for (const flag of ["--foreground", "--squash", "--strategy", "--older-than", "--follow"]) {
      expect(usage).not.toContain(flag);
    }
    expect(usage.split("\n").length).toBeLessThan(40);
    expect(usage).toContain("Run 'pato help <command>' or 'pato <command> --help'");
  });
});

describe("per-command help", () => {
  test.each(getRegisteredCommandNames())("%s", async (name) => {
    const expected = { code: 0, out: formatCommandHelp(getCommandHelp(name)!), err: "" };

    expect(await pato(["help", name])).toEqual(expected);
    expect(await pato([name, "--help"])).toEqual(expected);
    expect(await pato([name, "-h"])).toEqual(expected);
    expectNoSideEffects();
  });

  test("ignores otherwise actionable arguments", async () => {
    const res = await pato(["plan", "Add OAuth login", "--foreground", "--help"]);

    expect(res).toEqual({ code: 0, out: formatCommandHelp(getCommandHelp("plan")!), err: "" });
    expectNoSideEffects();
  });
});

describe("unknown help topics", () => {
  test.each([
    [["help", "unknown"], "unknown"],
    [["unknown", "--help"], "unknown"],
    [["help", "_daemon"], "_daemon"],
  ])("pato %j fails with the valid commands", async (args, topic) => {
    const res = await pato(args);

    expect(res.code).toBe(1);
    expect(res.out).toBe("");
    expect(res.err).toContain(`Unknown command: "${topic}"`);
    expect(res.err).toContain(`Valid commands: ${getRegisteredCommandNames().join(", ")}`);
    expect(res.err).toContain("pato help");
    expectNoSideEffects();
  });
});
