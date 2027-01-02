import { describe, expect, test } from "bun:test";
import {
  COMMAND_GROUPS,
  COMMAND_HELP_ENTRIES,
  type CommandHelpEntry,
  formatCommandHelp,
  formatTopLevelHelp,
  formatUnknownHelpCommandError,
  GLOBAL_OPTIONS,
  getCommandHelp,
  getRegisteredCommandNames,
} from "../src/cli/help.ts";
import { parseCliArgs } from "../src/cli.ts";

const COMMANDS_BY_GROUP = {
  "Planning & Execution": ["plan", "replan", "approve", "resume", "retry"],
  Inspection: ["status", "list", "show", "logs", "ui"],
  Integration: ["merge", "sync", "pr"],
  Maintenance: ["abort", "prune", "upgrade", "version"],
};

const E2E_AUTO_HEAL_FLAGS = ["--e2e-auto-heal", "--no-e2e-auto-heal"];
const AUTO_PR_FLAGS = ["--auto-pr", "--no-auto-pr"];

/** The command-specific flags each handler in `src/cli.ts` reads. */
const EXPECTED_FLAGS: Record<string, string[]> = {
  plan: [
    "--spec",
    "--base",
    "--workspace",
    "--repo",
    "--foreground",
    "--auto-approve",
    "--no-auto-approve",
    ...E2E_AUTO_HEAL_FLAGS,
    ...AUTO_PR_FLAGS,
  ],
  replan: [],
  approve: ["--foreground", ...E2E_AUTO_HEAL_FLAGS, ...AUTO_PR_FLAGS],
  resume: ["--foreground", ...E2E_AUTO_HEAL_FLAGS, ...AUTO_PR_FLAGS],
  retry: ["--skip-review", "--foreground", ...E2E_AUTO_HEAL_FLAGS, ...AUTO_PR_FLAGS],
  status: ["--all", "--json"],
  list: ["--here", "--json"],
  show: [],
  logs: [
    "-r, --role",
    "--daemon",
    "-t, --task",
    "-l, --list",
    "--path",
    "-v, --verbose",
    "--raw",
    "-f, --follow",
    "-n, --tail",
  ],
  ui: ["--port", "--host", "-f, --foreground"],
  merge: ["--squash", "--resolve", "--message", "--keep-branch"],
  sync: ["--strategy", "--repo", "--no-resolve", "--no-gates", "-n, --dry-run", "--json"],
  pr: [
    "--draft",
    "--title",
    "--remote",
    "--dry-run",
    "--squash",
    "--merge",
    "--rebase",
    "--delete-branch",
    "--no-delete-branch",
    "--admin",
  ],
  abort: [],
  prune: [
    "--failed",
    "--all",
    "--older-than",
    "--keep",
    "--orphans",
    "-n, --dry-run",
    "--keep-branches",
    "-f, --force",
    "--json",
  ],
  upgrade: ["--stable", "--unstable", "--version", "--check", "--force"],
  version: ["--json"],
};

function entryFor(name: string): CommandHelpEntry {
  const entry = getCommandHelp(name);
  if (!entry) {
    throw new Error(`missing help entry for ${name}`);
  }
  return entry;
}

/** Splits an example command line into argv (without the leading `pato`), honoring quotes. */
function exampleArgv(example: string): string[] {
  const tokens = example.match(/"[^"]*"|\S+/g) ?? [];
  return tokens.slice(1).map((token) => token.replace(/^"|"$/g, ""));
}

describe("help registry", () => {
  test("registers exactly the public commands, grouped in order", () => {
    expect([...COMMAND_GROUPS]).toEqual(
      Object.keys(COMMANDS_BY_GROUP) as (typeof COMMAND_GROUPS)[number][],
    );
    expect(getRegisteredCommandNames()).toEqual(Object.values(COMMANDS_BY_GROUP).flat());
    for (const [group, names] of Object.entries(COMMANDS_BY_GROUP)) {
      for (const name of names) {
        expect(entryFor(name).group as string).toBe(group);
      }
    }
    expect(getCommandHelp("_plan")).toBeUndefined();
    expect(getCommandHelp("_daemon")).toBeUndefined();
    expect(getCommandHelp("bogus")).toBeUndefined();
  });

  test("every entry is complete", () => {
    for (const entry of COMMAND_HELP_ENTRIES) {
      expect(entry.summary.length).toBeGreaterThan(0);
      expect(entry.summary).not.toContain("\n");
      expect(entry.usage.startsWith(`pato ${entry.name}`)).toBe(true);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(entry.examples.length).toBeGreaterThanOrEqual(1);
      expect(entry.examples.length).toBeLessThanOrEqual(3);
    }
  });

  test("documents each command's real flags", () => {
    for (const entry of COMMAND_HELP_ENTRIES) {
      expect({ [entry.name]: entry.options.map((option) => option.flag) }).toEqual({
        [entry.name]: EXPECTED_FLAGS[entry.name]!,
      });
    }
  });

  test("every documented flag spelling and arity is accepted by the CLI parser", () => {
    for (const entry of COMMAND_HELP_ENTRIES) {
      for (const option of entry.options) {
        for (const spelling of option.flag.split(", ")) {
          const value = option.args === undefined ? [] : ["value"];
          const parsed = parseCliArgs([entry.name, spelling, ...value]);
          // A value flag consumes "value"; a boolean flag leaves only the command.
          expect(parsed.positionals).toEqual([entry.name]);
          const stored = parsed.flags.get(spelling) ?? parsed.multiFlags.get(spelling)?.[0];
          expect(stored).toBe(option.args === undefined ? true : "value");
        }
      }
    }
  });

  test("every example parses and targets its own command", () => {
    for (const entry of COMMAND_HELP_ENTRIES) {
      for (const example of entry.examples) {
        expect(parseCliArgs(exampleArgv(example)).positionals[0]).toBe(entry.name);
      }
    }
  });

  test("documents retry with an optional task id for E2E-only retry", () => {
    const retry = entryFor("retry");
    expect(retry.usage).toBe("pato retry <run-id> [<task-id>] [options]");
    const positionals = retry.examples.map((example) => parseCliArgs(exampleArgv(example)));
    expect(positionals.map((parsed) => parsed.positionals.length)).toEqual([3, 3, 2]);
    expect(formatCommandHelp(retry)).toContain("re-run only the failed final E2E gates");
  });

  test("records defaults", () => {
    const defaultOf = (command: string, flag: string) =>
      entryFor(command).options.find((option) => option.flag === flag)?.default;
    expect(defaultOf("sync", "--strategy")).toBe("rebase");
    expect(defaultOf("pr", "--remote")).toBe("origin");
    expect(defaultOf("ui", "--port")).toBe("4242");
    expect(defaultOf("ui", "--host")).toBe("127.0.0.1");
  });
});

describe("formatTopLevelHelp", () => {
  const help = formatTopLevelHelp();
  const lines = help.split("\n");

  test("has the usage line, group headings, run-id note, and footer", () => {
    expect(lines[0]).toBe("usage: pato <command> [options]");
    for (const group of COMMAND_GROUPS) {
      expect(lines).toContain(`${group}:`);
    }
    expect(help).toContain(
      "Note: <run-id> accepts a full run ID or a short hash prefix (minimum 4 hex characters).",
    );
    expect(
      help.endsWith(
        "\nRun 'pato help <command>' or 'pato <command> --help' for more information on a command.\n",
      ),
    ).toBe(true);
  });

  test("lists every command with its summary in one aligned column", () => {
    const columns = COMMAND_HELP_ENTRIES.map((entry) => {
      const line = lines.find((candidate) => candidate.startsWith(`  ${entry.name} `));
      expect(line?.endsWith(`  ${entry.summary}`)).toBe(true);
      return line!.indexOf(entry.summary);
    });
    expect(new Set(columns).size).toBe(1);
  });

  test("lists global options but no command option blocks or ANSI codes", () => {
    const globals = help.slice(help.indexOf("Global Options:"));
    expect(GLOBAL_OPTIONS.map((option) => option.flag)).toEqual([
      "--max-agents",
      "--max-gates",
      "--thinking",
      "-h, --help",
      "-v, --version",
    ]);
    expect(globals).toContain("--thinking <level>");
    expect(globals).toContain("(off|minimal|low|medium|high|xhigh|max)");
    for (const flag of ["--strategy", "--foreground", "--tail", "--older-than", "--squash"]) {
      expect(help).not.toContain(flag);
    }
    expect(help).not.toContain("\x1b");
  });
});

describe("formatCommandHelp", () => {
  test("renders usage, description, aligned options with defaults, and examples", () => {
    const entry: CommandHelpEntry = {
      name: "demo",
      group: "Inspection",
      summary: "Demo",
      usage: "pato demo [options]",
      description: "Does a demo.",
      options: [
        { flag: "-q, --quiet", description: "Say less" },
        { flag: "--color", args: "<name>", description: "Pick a color", default: "teal" },
      ],
      examples: ["pato demo -q", "pato demo --color red"],
    };
    expect(formatCommandHelp(entry)).toBe(
      [
        "usage: pato demo [options]",
        "",
        "Does a demo.",
        "",
        "Options:",
        "  -q, --quiet     Say less",
        "  --color <name>  Pick a color (default: teal)",
        "",
        "Examples:",
        "  pato demo -q",
        "  pato demo --color red",
        "",
      ].join("\n"),
    );
  });

  test("omits the Options heading for commands without options", () => {
    for (const name of ["show", "abort"]) {
      const entry = entryFor(name);
      const help = formatCommandHelp(entry);
      expect(help).not.toContain("Options:");
      expect(help).toBe(
        `usage: ${entry.usage}\n\n${entry.description}\n\nExamples:\n  ${entry.examples[0]}\n`,
      );
    }
  });
});

describe("formatUnknownHelpCommandError", () => {
  test("names the unknown command, lists valid ones, and points to pato help", () => {
    const message = formatUnknownHelpCommandError("bogus");
    expect(message).toContain('Unknown command: "bogus"');
    expect(message).toContain(`Valid commands: ${getRegisteredCommandNames().join(", ")}\n`);
    expect(message).toContain("Run 'pato help' for usage.");
    expect(message.endsWith("\n")).toBe(true);
  });
});
