import { execFileSync } from "node:child_process";

export const LOOM_SUBCOMMANDS = [
  "plan",
  "replan",
  "approve",
  "status",
  "list",
  "resume",
  "abort",
] as const;

export type LoomSubcommand = (typeof LOOM_SUBCOMMANDS)[number];

const ALLOWED_SUBCOMMANDS = new Set<string>(LOOM_SUBCOMMANDS);

export interface PiAutocompleteItem {
  value: string;
  label: string;
}

export interface PiCommandContext {
  cwd?: string;
  ui?: {
    notify(message: string, level?: "info" | "warning" | "error"): void;
  };
}

export interface PiExtensionAPI {
  registerCommand(
    name: string,
    options: {
      description?: string;
      getArgumentCompletions?: (prefix: string) => PiAutocompleteItem[] | null;
      handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
    },
  ): void;
  sendMessage?(
    message: {
      customType: string;
      content: string;
      display?: boolean;
      details?: Record<string, unknown>;
    },
    options?: {
      triggerTurn?: boolean;
      deliverAs?: "steer" | "followUp" | "nextTurn";
    },
  ): void;
}

/**
 * Splits a raw command argument string into argv tokens, respecting
 * single quotes, double quotes, and backslash escapes.
 */
export function splitShellArgs(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaping = false;
  let hasToken = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;

    if (escaping) {
      current += ch;
      escaping = false;
      hasToken = true;
      continue;
    }

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        const next = input[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          escaping = true;
        } else {
          current += ch;
        }
      } else if (ch === '"') {
        inDouble = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "\\") {
      escaping = true;
      hasToken = true;
    } else if (ch === "'") {
      inSingle = true;
      hasToken = true;
    } else if (ch === '"') {
      inDouble = true;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }

  if (escaping) {
    current += "\\";
  }

  if (hasToken) {
    args.push(current);
  }

  return args;
}

export interface LoomExecResult {
  ok: boolean;
  output: string;
  exitCode: number;
}

export interface ExecuteLoomOptions {
  cwd?: string;
  executable?: string;
  execSyncFn?: (
    file: string,
    args: readonly string[],
    options: { cwd: string; encoding: "utf-8"; stdio: ["ignore", "pipe", "pipe"] },
  ) => string;
}

/**
 * Invokes the `loom` CLI synchronously and returns stdout or formatted stderr.
 */
export function executeLoomCommand(
  args: string[],
  options: ExecuteLoomOptions = {},
): LoomExecResult {
  const executable = options.executable ?? "loom";
  const cwd = options.cwd ?? process.cwd();
  const runExec =
    options.execSyncFn ??
    ((file, cliArgs, opts) => execFileSync(file, cliArgs, opts));

  try {
    const stdout = runExec(executable, args, {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const trimmed = stdout.trimEnd();
    return {
      ok: true,
      output: trimmed.length > 0 ? trimmed : "(loom completed with no output)",
      exitCode: 0,
    };
  } catch (err: unknown) {
    const execErr = err as {
      status?: number | null;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      message?: string;
    };
    const exitCode = typeof execErr.status === "number" ? execErr.status : 1;
    const stderrText =
      typeof execErr.stderr === "string"
        ? execErr.stderr.trim()
        : Buffer.isBuffer(execErr.stderr)
          ? execErr.stderr.toString("utf-8").trim()
          : "";
    const stdoutText =
      typeof execErr.stdout === "string"
        ? execErr.stdout.trim()
        : Buffer.isBuffer(execErr.stdout)
          ? execErr.stdout.toString("utf-8").trim()
          : "";

    const detail = stderrText || stdoutText || execErr.message || "Unknown error";
    const subcommand = args[0] ? ` ${args[0]}` : "";
    return {
      ok: false,
      output: `loom${subcommand} failed (exit ${exitCode}):\n${detail}`,
      exitCode,
    };
  }
}

function getSlashCommandUsage(): string {
  return [
    "Usage: /loom <subcommand> [args...]",
    `Subcommands: ${LOOM_SUBCOMMANDS.join(", ")}`,
    'Examples:',
    '  /loom plan "Add OAuth login" --base main',
    '  /loom replan <run-id> "Split t1 into two tasks"',
    "  /loom approve <run-id>",
    "  /loom status [<run-id>]",
    "  /loom list",
    "  /loom resume <run-id>",
    "  /loom abort <run-id>",
  ].join("\n");
}

function emitOutput(
  pi: PiExtensionAPI,
  ctx: PiCommandContext,
  content: string,
  ok: boolean,
  details: Record<string, unknown>,
): void {
  if (typeof pi.sendMessage === "function") {
    pi.sendMessage(
      {
        customType: "loom",
        content,
        display: true,
        details,
      },
      { triggerTurn: false },
    );
    return;
  }
  ctx.ui?.notify(content, ok ? "info" : "error");
}

/**
 * Thin Pi extension registering `/loom` to forward subcommands to the `loom` CLI.
 */
export default function loomExtension(pi: PiExtensionAPI): void {
  pi.registerCommand("loom", {
    description:
      "Run Loom multi-agent orchestrator commands (plan, replan, approve, status, list, resume, abort)",
    getArgumentCompletions: (prefix: string): PiAutocompleteItem[] | null => {
      const trimmed = prefix.trimStart();
      if (trimmed.includes(" ")) {
        return null;
      }
      const matches = LOOM_SUBCOMMANDS.filter((cmd) => cmd.startsWith(trimmed)).map(
        (cmd) => ({ value: cmd, label: cmd }),
      );
      return matches.length > 0 ? matches : null;
    },
    handler: async (rawArgs: string, ctx: PiCommandContext) => {
      const parsedArgs = splitShellArgs(rawArgs);
      const subcommand = parsedArgs[0];

      if (!subcommand || subcommand === "--help" || subcommand === "-h") {
        emitOutput(pi, ctx, getSlashCommandUsage(), true, { args: parsedArgs, exitCode: 0 });
        return;
      }

      if (!ALLOWED_SUBCOMMANDS.has(subcommand)) {
        emitOutput(
          pi,
          ctx,
          `Unknown /loom subcommand "${subcommand}".\n\n${getSlashCommandUsage()}`,
          false,
          { args: parsedArgs, exitCode: 1 },
        );
        return;
      }

      const result = executeLoomCommand(parsedArgs, {
        cwd: ctx.cwd ?? process.cwd(),
      });

      emitOutput(pi, ctx, result.output, result.ok, {
        args: parsedArgs,
        exitCode: result.exitCode,
      });
    },
  });
}
