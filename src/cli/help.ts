/**
 * Single source of truth for Pato's CLI help: structured metadata for every public subcommand
 * and deterministic plain-text formatters. Flags and defaults mirror the parsing in `../cli.ts`.
 */
import { FILTERABLE_LOG_ROLES } from "../engine/logs-discovery.ts";
import { ThinkingLevelSchema } from "../schemas.ts";

export const COMMAND_GROUPS = [
  "Planning & Execution",
  "Inspection",
  "Integration",
  "Maintenance",
] as const;

export type CommandGroup = (typeof COMMAND_GROUPS)[number];

export interface CommandOptionHelp {
  /** Flag spellings, short form first (e.g. `-n, --dry-run`). */
  flag: string;
  /** Value placeholder for flags that take one (e.g. `<branch>`). */
  args?: string;
  description: string;
  default?: string;
}

export type GlobalOptionHelp = CommandOptionHelp;

export interface CommandHelpEntry {
  name: string;
  group: CommandGroup;
  summary: string;
  usage: string;
  description: string;
  options: readonly CommandOptionHelp[];
  examples: readonly string[];
}

export const GLOBAL_OPTIONS: readonly GlobalOptionHelp[] = [
  { flag: "--max-agents", args: "<n>", description: "Override engine.max_concurrent_agents" },
  { flag: "--max-gates", args: "<n>", description: "Override engine.max_concurrent_gates" },
  {
    flag: "--thinking",
    args: "<level>",
    description: `Override thinking level for all roles (${ThinkingLevelSchema.options.join("|")})`,
  },
  { flag: "-h, --help", description: "Show help for pato or a command" },
  { flag: "-v, --version", description: "Show version information" },
];

const FOREGROUND_OPTION: CommandOptionHelp = {
  flag: "--foreground",
  description: "Run in this terminal and wait instead of starting a background daemon",
};

const JSON_OPTION: CommandOptionHelp = {
  flag: "--json",
  description: "Print machine-readable JSON",
};

const E2E_AUTO_HEAL_OPTIONS: readonly CommandOptionHelp[] = [
  {
    flag: "--e2e-auto-heal",
    description: "Let agents fix failing final E2E gates (overrides engine.e2e_auto_heal)",
  },
  {
    flag: "--no-e2e-auto-heal",
    description: "Only report failing final E2E gates, even if engine.e2e_auto_heal is true",
  },
];

const AUTO_PR_OPTIONS: readonly CommandOptionHelp[] = [
  {
    flag: "--auto-pr",
    description: "Open pull requests when the run completes (overrides engine.auto_pr)",
  },
  {
    flag: "--no-auto-pr",
    description: "Do not open pull requests automatically, even if engine.auto_pr is true",
  },
];

export const COMMAND_HELP_ENTRIES: readonly CommandHelpEntry[] = [
  {
    name: "plan",
    group: "Planning & Execution",
    summary: "Generate a task DAG and plan.md for review",
    usage: 'pato plan ["<prompt>"] [options]',
    description:
      "Plan a new run from a prompt, a spec file, or both (at least one is required).\n" +
      "Targets the current git repository unless --workspace or --repo is given.",
    options: [
      { flag: "--spec", args: "<file>", description: "Read the spec from a file" },
      {
        flag: "--base",
        args: "<branch>",
        description: "Base branch in each repository",
        default: "current branch, else main",
      },
      {
        flag: "--workspace",
        args: "<name>",
        description: "Plan across the repositories of a configured workspace",
      },
      { flag: "--repo", args: "<alias=path>", description: "Add a target repository (repeatable)" },
      { flag: "--foreground", description: "Wait for planning to finish and print the plan" },
      {
        flag: "--auto-approve",
        description: "Execute after successful planning, without `pato approve`",
      },
      {
        flag: "--no-auto-approve",
        description: "Wait for approval even if engine.auto_approve is true",
      },
      ...E2E_AUTO_HEAL_OPTIONS,
      ...AUTO_PR_OPTIONS,
    ],
    examples: [
      'pato plan "Add OAuth login with GitHub"',
      "pato plan --spec docs/feature.md --base develop --foreground",
      'pato plan "Add audit logging" --repo api=../api --repo web=../web',
    ],
  },
  {
    name: "replan",
    group: "Planning & Execution",
    summary: "Revise a plan with feedback before approval",
    usage: 'pato replan <run-id> "<feedback>"',
    description: "Regenerate the plan of an awaiting_approval run using your feedback.",
    options: [],
    examples: ['pato replan 7ee25a7 "Split the API work into two tasks"'],
  },
  {
    name: "approve",
    group: "Planning & Execution",
    summary: "Approve a plan and start execution",
    usage: "pato approve <run-id> [options]",
    description: "Validate tasks.json of an awaiting_approval run and start executing its tasks.",
    options: [FOREGROUND_OPTION, ...E2E_AUTO_HEAL_OPTIONS, ...AUTO_PR_OPTIONS],
    examples: ["pato approve 7ee25a7", "pato approve 7ee25a7 --foreground"],
  },
  {
    name: "resume",
    group: "Planning & Execution",
    summary: "Reset stale tasks and restart execution",
    usage: "pato resume <run-id> [options]",
    description: "Continue an interrupted run: reset its stale tasks and restart the daemon.",
    options: [FOREGROUND_OPTION, ...E2E_AUTO_HEAL_OPTIONS, ...AUTO_PR_OPTIONS],
    examples: ["pato resume 7ee25a7", "pato resume 7ee25a7 --foreground"],
  },
  {
    name: "retry",
    group: "Planning & Execution",
    summary: "Retry a blocked task or failed E2E gates",
    usage: "pato retry <run-id> [<task-id>] [options]",
    description:
      "With <task-id>, reset that blocked task, unblock its dependents, and restart execution.\n" +
      "Without it, re-run only the failed final E2E gates of a partial_failure run whose tasks\n" +
      "are all merged; no task is reset.",
    options: [
      {
        flag: "--skip-review",
        description: "Skip the reviewer for the retried task, or for E2E fixes without <task-id>",
      },
      FOREGROUND_OPTION,
      ...E2E_AUTO_HEAL_OPTIONS,
      ...AUTO_PR_OPTIONS,
    ],
    examples: [
      "pato retry 7ee25a7 t2",
      "pato retry 7ee25a7 t2 --skip-review --foreground",
      "pato retry 7ee25a7 --foreground",
    ],
  },
  {
    name: "status",
    group: "Inspection",
    summary: "Show run and task statuses",
    usage: "pato status [<run-id>] [options]",
    description:
      "Show one run. Without <run-id>, show the active run in this repository, a dashboard\n" +
      "when several are active, or else the most recent run.",
    options: [
      { flag: "--all", description: "Without <run-id>, include runs from every repository" },
      JSON_OPTION,
    ],
    examples: ["pato status", "pato status 7ee25a7 --json", "pato status --all"],
  },
  {
    name: "list",
    group: "Inspection",
    summary: "List all runs, newest first",
    usage: "pato list [options]",
    description: "List stored runs from every repository, newest first.",
    options: [
      { flag: "--here", description: "Only runs targeting the current git repository" },
      JSON_OPTION,
    ],
    examples: ["pato list", "pato list --here --json"],
  },
  {
    name: "show",
    group: "Inspection",
    summary: "Print the generated plan for a run",
    usage: "pato show <run-id>",
    description: "Print the run's status header and its generated plan.md.",
    options: [],
    examples: ["pato show 7ee25a7"],
  },
  {
    name: "logs",
    group: "Inspection",
    summary: "Show agent and daemon logs for a run",
    usage: "pato logs [<run-id>] [options]",
    description:
      "Print or stream the logs of a run. Without <run-id>, use the newest active run,\n" +
      "or else the most recent run.",
    options: [
      {
        flag: "-r, --role",
        args: "<role>",
        description: `Only one stage: ${FILTERABLE_LOG_ROLES.join(", ")}`,
      },
      { flag: "--daemon", description: "Shorthand for --role daemon" },
      { flag: "-t, --task", args: "<task-id>", description: "Only this task's logs" },
      { flag: "-l, --list", description: "List log files instead of printing them" },
      { flag: "--path", description: "Print only the matching log file paths" },
      { flag: "-v, --verbose", description: "Include full tool arguments, outputs, and metadata" },
      { flag: "--raw", description: "Print unmodified file contents (no headers or colors)" },
      { flag: "-f, --follow", description: "Stream new output until the run or task finishes" },
      {
        flag: "-n, --tail",
        args: "<lines>",
        description: "Show only the last N entries (or lines) of each log",
      },
    ],
    examples: ["pato logs -f", "pato logs 7ee25a7 -r builder -t t2", "pato logs --daemon -n 50"],
  },
  {
    name: "ui",
    group: "Inspection",
    summary: "Start and manage the local web UI and API server",
    usage: "pato ui [status|stop|logs] [options]",
    description:
      "Serve an HTTP API (runs, logs, diffs) and the web UI, if built, from a background\n" +
      "server. There is no authentication or TLS. Manage it with status, stop, and logs\n" +
      "(logs prints the last 50 lines, or the number given by -n, --tail <lines>).",
    options: [
      { flag: "--port", args: "<number>", description: "Port to listen on", default: "4242" },
      { flag: "--host", args: "<addr>", description: "Address to bind to", default: "127.0.0.1" },
      {
        flag: "-f, --foreground",
        description: "Run attached to this terminal until interrupted with Ctrl-C",
      },
    ],
    examples: ["pato ui --host 0.0.0.0 --port 8080", "pato ui --foreground", "pato ui logs -n 100"],
  },
  {
    name: "merge",
    group: "Integration",
    summary: "Merge a completed run into its base branch",
    usage: "pato merge <run-id> [options]",
    description: "Merge the feature branch of a completed run into the base branch and clean up.",
    options: [
      { flag: "--squash", description: "Squash the feature branch into a single commit" },
      { flag: "--resolve", description: "Resolve conflicts with AI and re-run gates first" },
      {
        flag: "--message",
        args: "<msg>",
        description: "Merge commit message",
        default: "Merge <feature-branch>: <goal>",
      },
      { flag: "--keep-branch", description: "Keep the feature branch after merging" },
    ],
    examples: ["pato merge 7ee25a7", "pato merge 7ee25a7 --resolve --squash"],
  },
  {
    name: "sync",
    group: "Integration",
    summary: "Update feature branches with their base branches",
    usage: "pato sync <run-id> [options]",
    description:
      "Bring a run's feature branches up to date with their base branches in isolated\n" +
      "worktrees. Base branches are first fast-forwarded from their remote when one is\n" +
      "configured (skipped with --dry-run). Nothing is merged into the base branch or pushed.",
    options: [
      {
        flag: "--strategy",
        args: "<rebase|merge>",
        description: "How to bring in the base branch",
        default: "rebase",
      },
      { flag: "--repo", args: "<alias>", description: "Sync only one repo of a multi-repo run" },
      { flag: "--no-resolve", description: "Report conflicts instead of running the AI resolver" },
      { flag: "--no-gates", description: "Skip re-running .pato/gates.yaml after syncing" },
      { flag: "-n, --dry-run", description: "Report behind/conflict state without changes" },
      JSON_OPTION,
    ],
    examples: ["pato sync 7ee25a7 --dry-run", "pato sync 7ee25a7 --strategy merge --repo api"],
  },
  {
    name: "pr",
    group: "Integration",
    summary: "Push feature branches and open or merge GitHub pull requests",
    usage: "pato pr <run-id> [options]\n       pato pr merge <run-id> [options]",
    description:
      "Push the feature branches of a completed run and open pull requests via gh.\n" +
      '"pato pr merge" merges them once their required checks have completed and passed\n' +
      "(or reconciles ones already merged on GitHub), cleans up the run's worktrees, and\n" +
      "marks the run merged.",
    options: [
      { flag: "--draft", description: "Open draft pull requests (not for pr merge)" },
      { flag: "--title", args: "<title>", description: "Override the PR title (not for pr merge)" },
      { flag: "--remote", args: "<name>", description: "GitHub git remote", default: "origin" },
      { flag: "--dry-run", description: "Print planned pushes and PRs only (not for pr merge)" },
      { flag: "--squash", description: "pr merge: squash and merge (the default method)" },
      { flag: "--merge", description: "pr merge: create a merge commit" },
      { flag: "--rebase", description: "pr merge: rebase and merge" },
      { flag: "--delete-branch", description: "pr merge: delete the feature branch (default)" },
      { flag: "--no-delete-branch", description: "pr merge: keep the feature branch" },
      {
        flag: "--admin",
        description: "pr merge: bypass review rulesets once required checks pass",
      },
    ],
    examples: [
      "pato pr 7ee25a7 --dry-run",
      'pato pr 7ee25a7 --draft --title "Add OAuth login"',
      "pato pr merge 7ee25a7 --rebase --no-delete-branch",
    ],
  },
  {
    name: "abort",
    group: "Maintenance",
    summary: "Stop a run and clean up its worktrees",
    usage: "pato abort <run-id>",
    description: "Stop the run's daemon or planner, remove its worktrees, and mark it aborted.",
    options: [],
    examples: ["pato abort 7ee25a7"],
  },
  {
    name: "prune",
    group: "Maintenance",
    summary: "Remove finished runs, worktrees, and pato branches",
    usage: "pato prune [options]",
    description:
      "Remove finished runs with their logs, worktrees, and pato branches, across every\n" +
      "repository. Only merged and aborted runs are pruned by default.",
    options: [
      { flag: "--failed", description: "Also prune failed runs" },
      { flag: "--all", description: "Prune all terminal runs (merged, aborted, failed)" },
      {
        flag: "--older-than",
        args: "<duration>",
        description: "Only runs older than e.g. 30m, 24h, 7d, 4w",
      },
      { flag: "--keep", args: "<N>", description: "Keep the N most recent matching runs" },
      { flag: "--orphans", description: "Also clean up orphaned state, worktrees, and branches" },
      { flag: "-n, --dry-run", description: "Show what would be removed without deleting" },
      { flag: "--keep-branches", description: "Leave local git branches intact" },
      {
        flag: "-f, --force",
        description: "Delete unmerged branches of failed runs and orphans; skip confirmation",
      },
      JSON_OPTION,
    ],
    examples: ["pato prune --dry-run", "pato prune --older-than 7d --keep 5"],
  },
  {
    name: "upgrade",
    group: "Maintenance",
    summary: "Update the pato binary from GitHub Releases",
    usage: "pato upgrade [options]",
    description:
      "Download a release binary, verify its SHA-256 checksum, replace this one, and restart\n" +
      "a running pato ui. Stays on the unstable channel if installed from it, else uses stable.\n" +
      "Homebrew installs are updated with brew; source checkouts only support --check.",
    options: [
      { flag: "--stable", description: "Target the latest stable release" },
      { flag: "--unstable", description: "Target the rolling unstable prerelease" },
      { flag: "--version", args: "<tag>", description: "Target a release tag, e.g. v0.1.0" },
      { flag: "--check", description: "Report whether an update is available without installing" },
      { flag: "--force", description: "Reinstall even if already up to date" },
    ],
    examples: [
      "pato upgrade",
      "pato upgrade --unstable --check",
      "pato upgrade --version v0.1.0 --force",
    ],
  },
  {
    name: "version",
    group: "Maintenance",
    summary: "Show version information",
    usage: "pato version [options]",
    description: "Print the pato version, release channel, and build commit.",
    options: [JSON_OPTION],
    examples: ["pato version", "pato version --json"],
  },
];

export function getCommandHelp(name: string): CommandHelpEntry | undefined {
  return COMMAND_HELP_ENTRIES.find((entry) => entry.name === name);
}

export function getRegisteredCommandNames(): string[] {
  return COMMAND_HELP_ENTRIES.map((entry) => entry.name);
}

/** Indented two-column rows with the right column aligned to the widest left cell. */
function formatColumns(
  rows: ReadonlyArray<readonly [string, string]>,
  width = Math.max(...rows.map(([left]) => left.length)),
): string[] {
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}

function formatOptions(options: readonly CommandOptionHelp[]): string[] {
  return formatColumns(
    options.map((option) => [
      option.args === undefined ? option.flag : `${option.flag} ${option.args}`,
      option.default === undefined
        ? option.description
        : `${option.description} (default: ${option.default})`,
    ]),
  );
}

export function formatTopLevelHelp(): string {
  const nameWidth = Math.max(...getRegisteredCommandNames().map((name) => name.length));
  const groups = COMMAND_GROUPS.flatMap((group) => [
    `${group}:`,
    ...formatColumns(
      COMMAND_HELP_ENTRIES.filter((entry) => entry.group === group).map((entry) => [
        entry.name,
        entry.summary,
      ]),
      nameWidth,
    ),
    "",
  ]);
  return [
    "usage: pato <command> [options]",
    "",
    ...groups,
    "Global Options:",
    ...formatOptions(GLOBAL_OPTIONS),
    "",
    "Note: <run-id> accepts a full run ID or a short hash prefix (minimum 4 hex characters).",
    "",
    "Run 'pato help <command>' or 'pato <command> --help' for more information on a command.",
    "",
  ].join("\n");
}

export function formatCommandHelp(entry: CommandHelpEntry): string {
  return [
    `usage: ${entry.usage}`,
    "",
    entry.description,
    "",
    ...(entry.options.length > 0 ? ["Options:", ...formatOptions(entry.options), ""] : []),
    "Examples:",
    ...entry.examples.map((example) => `  ${example}`),
    "",
  ].join("\n");
}

export function formatUnknownHelpCommandError(unknown: string): string {
  return [
    `Unknown command: "${unknown}"`,
    "",
    `Valid commands: ${getRegisteredCommandNames().join(", ")}`,
    "Run 'pato help' for usage.",
    "",
  ].join("\n");
}
