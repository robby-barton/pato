import type {
  E2eGatesState,
  PrMetadata,
  PrState,
  RepoTarget,
  StateFile,
  TasksFile,
} from "../schemas.ts";
import {
  type CommandResult,
  cleanupRunRefs,
  getTaskBranchName,
  removeWorktree,
  runGit,
} from "./git.ts";
import { writeStateAtomic } from "./runner.ts";

// ============================================================================
// Command runner (injectable for tests)
// ============================================================================

/**
 * Executes `git` and `gh` commands on behalf of the PR engine. Tests inject a mock
 * implementation; production code uses {@link defaultPrCommandRunner}.
 */
export interface PrCommandRunner {
  runGit(args: string[], cwd: string): Promise<CommandResult>;
  runGh(args: string[], cwd: string): Promise<CommandResult>;
}

/** Exit code reported when the `gh` binary is not installed / not on PATH. */
export const GH_NOT_FOUND_EXIT_CODE = 127;

const GH_NOT_FOUND_MESSAGE =
  'GitHub CLI ("gh") was not found on PATH. Install it from https://cli.github.com and run "gh auth login".';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Resolves `gh` against the live `PATH` (Bun.which otherwise caches the startup value). */
function findGhBinary(): string | null {
  return Bun.which("gh", { PATH: process.env.PATH ?? "" });
}

async function runGhCommand(args: string[], cwd: string): Promise<CommandResult> {
  if (findGhBinary() === null) {
    return { exitCode: GH_NOT_FOUND_EXIT_CODE, stdout: "", stderr: GH_NOT_FOUND_MESSAGE };
  }

  let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    // Pass env explicitly: without it Bun resolves "gh" against the PATH captured at startup,
    // not the live PATH that findGhBinary() just checked.
    proc = Bun.spawn(["gh", ...args], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
  } catch (error) {
    // Bun raises ENOENT for a missing executable (raced with PATH changes) or a missing cwd.
    const code = (error as { code?: unknown }).code;
    if (code === "ENOENT" && findGhBinary() === null) {
      return { exitCode: GH_NOT_FOUND_EXIT_CODE, stdout: "", stderr: GH_NOT_FOUND_MESSAGE };
    }
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Failed to run "gh ${args.join(" ")}" in ${cwd}: ${errorMessage(error)}`,
    };
  }

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

/**
 * Production command runner: `git` via {@link runGit} and `gh` via `Bun.spawn`.
 * Spawn failures are reported as non-zero results instead of thrown exceptions.
 */
export const defaultPrCommandRunner: PrCommandRunner = {
  async runGit(args, cwd) {
    try {
      return await runGit(args, cwd);
    } catch (error) {
      return { exitCode: 1, stdout: "", stderr: errorMessage(error) };
    }
  },
  runGh(args, cwd) {
    return runGhCommand(args, cwd);
  },
};

// ============================================================================
// Types
// ============================================================================

export class PrPreflightError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrPreflightError";
  }
}

/** A repo participating in a PR run: its alias plus the recorded repo target. */
export interface PrTarget {
  alias: string;
  repo: RepoTarget;
}

/** The tasks file shape the PR engine reads (titles, ids, and repo aliases). */
export type PrTasksFile = Pick<TasksFile, "tasks"> | null | undefined;

export interface PrPlanEntry {
  alias: string;
  path: string;
  remote: string;
  featureBranch: string;
  baseBranch: string;
  title: string;
  body: string;
  /**
   * GitHub `HOST/OWNER/REPO` (for example `github.com/acme/api`) that the selected
   * remote's push URL points at. The host is always spelled out, so `gh` never resolves
   * the repository against `GH_HOST`. Every `gh` call is bound to it with `--repo`.
   * Null when the push URL is not a recognisable GitHub remote.
   */
  githubRepo: string | null;
  /** PR URL already recorded for this repo in state.json, if any. */
  existingUrl: string | null;
}

export type RepoPrStatus = "created" | "reused" | "failed";

export interface RepoPrOutcome {
  alias: string;
  status: RepoPrStatus;
  /** PR URL for created/reused outcomes; null when the repo failed. */
  url: string | null;
  /** True when `git push -u` succeeded for this repo. */
  pushed: boolean;
  /** Failure reason for push or PR creation; null on success. */
  error: string | null;
  /** True when the PR body was updated with the related-PR links. */
  crossLinked: boolean;
  /** Failure reason for the cross-link `gh pr edit`; the PR URL is still kept. */
  crossLinkError: string | null;
}

export interface PrPreflightOptions {
  runId: string;
  state: Pick<StateFile, "status">;
  targets: PrTarget[];
  remote?: string;
  dryRun?: boolean;
  runner?: PrCommandRunner;
}

export interface BuildPrTitleOptions {
  runId: string;
  specContent?: string | null;
  tasksFile?: PrTasksFile;
  titleOverride?: string | null;
}

export interface BuildPrBodyOptions {
  runId: string;
  alias: string;
  isMultiRepo: boolean;
  goal: string;
  state: {
    tasks: StateFile["tasks"];
    e2e_gates?: E2eGatesState;
  };
  tasksFile: PrTasksFile;
}

export interface ExecutePrOptions {
  runId: string;
  state: StateFile;
  statePath: string;
  targets: PrTarget[];
  specContent?: string | null;
  tasksFile?: PrTasksFile;
  remote?: string;
  draft?: boolean;
  dryRun?: boolean;
  titleOverride?: string | null;
  runner?: PrCommandRunner;
  /** Clock used for `pr_created_at` (defaults to `new Date().toISOString()`). */
  now?: () => string;
}

export interface ExecutePrResult {
  dryRun: boolean;
  plans: PrPlanEntry[];
  outcomes: RepoPrOutcome[];
  /** Every known PR URL for the run (previously recorded merged with newly opened ones). */
  prUrls: Record<string, string>;
  /** Single-repo convenience URL (`default` alias, else the first new URL). */
  prUrl: string | null;
  prCreatedAt: string | null;
  /** Structured metadata for `prUrl`. */
  pr: PrMetadata | null;
  /** Structured metadata for every entry of `prUrls` with a parseable PR number. */
  prs: Record<string, PrMetadata>;
  /** True when any repo failed to push, open a PR, or cross-link. */
  hadFailures: boolean;
}

// ============================================================================
// Title & body generation
// ============================================================================

const RELATED_PRS_HEADING = "## Related Pull Requests";

/**
 * Derives the run goal: the first non-empty line of `spec.md` with leading markdown
 * heading markers stripped, else the single task's title, else the run ID.
 */
export function extractRunGoal(
  runId: string,
  specContent: string | null | undefined,
  tasksFile: PrTasksFile,
): string {
  const firstLine = (specContent ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine !== undefined) {
    const goal = firstLine.replace(/^#+\s*/, "").trim();
    if (goal.length > 0) {
      return goal;
    }
  }

  const tasks = tasksFile?.tasks ?? [];
  if (tasks.length === 1) {
    const title = tasks[0]?.title.trim() ?? "";
    if (title.length > 0) {
      return title;
    }
  }

  return runId;
}

/** Uses the trimmed `titleOverride` when non-empty, otherwise the run goal. */
export function buildPrTitle(options: BuildPrTitleOptions): string {
  const override = options.titleOverride?.trim();
  if (override !== undefined && override.length > 0) {
    return override;
  }
  return extractRunGoal(options.runId, options.specContent, options.tasksFile);
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/**
 * Builds the markdown PR body for one repo: run ID and goal, the tasks that target
 * that repo (with status and commit SHA), and the repo's E2E gate status.
 */
export function buildPrBody(options: BuildPrBodyOptions): string {
  const { runId, alias, isMultiRepo, goal, state, tasksFile } = options;
  const lines: string[] = [];

  lines.push(`**Run ID:** \`${runId}\``);
  if (isMultiRepo) {
    lines.push(`**Repository:** \`${alias}\``);
  }

  lines.push("", "## Goal", "", goal);

  const repoTasks = (tasksFile?.tasks ?? []).filter((task) => (task.repo ?? "default") === alias);
  lines.push("", "## Tasks", "");
  if (repoTasks.length === 0) {
    lines.push("No tasks target this repository.");
  } else {
    lines.push("| Task | Title | Status | Commit |", "| --- | --- | --- | --- |");
    for (const task of repoTasks) {
      const taskState = state.tasks[task.id];
      const status = taskState?.status ?? "pending";
      const commit = taskState?.commit_sha ? `\`${taskState.commit_sha}\`` : "n/a";
      lines.push(
        `| \`${escapeTableCell(task.id)}\` | ${escapeTableCell(task.title)} | ${status} | ${commit} |`,
      );
    }
  }

  // With a per-repo map, the top-level fields aggregate every repo: never fall back to them.
  const gate = state.e2e_gates?.repos ? state.e2e_gates.repos[alias] : state.e2e_gates;
  lines.push("", "## E2E Gates", "");
  if (gate === undefined) {
    lines.push("No E2E gate status recorded.");
  } else {
    lines.push(`**Status:** ${gate.status}`);
    if (gate.results.length > 0) {
      lines.push("");
      for (const result of gate.results) {
        lines.push(`- \`${result.command}\` (exit code ${result.exit_code})`);
      }
    }
    // Only these healing fields are safe to publish; the rest holds diagnostics and local paths.
    if (gate.healing) {
      const { phase, attempts, fix_commit } = gate.healing;
      lines.push("", `**Auto-Heal:** ${phase} (${attempts} attempt(s))`);
      if (fix_commit) {
        lines.push("", `**Fix Commit:** \`${fix_commit}\``);
      }
    }
  }

  return lines.join("\n");
}

/** Matches the `## Related Pull Requests` heading line. */
const RELATED_PRS_HEADING_LINE = /^## Related Pull Requests\s*$/;

/**
 * Marks the block of related-PR links this module generates. Only lines between a start
 * marker and the next end marker are ever replaced; links outside the markers are
 * hand-written and are never touched.
 */
const RELATED_PRS_START = "<!-- pato:related-prs:start -->";
const RELATED_PRS_END = "<!-- pato:related-prs:end -->";

/**
 * Project prefixes whose marker pairs are recognized when reading a PR body: the current
 * name and the pre-rename legacy name, so blocks written before the rename are replaced on
 * rerun rather than stacked beneath a new block. Markers from any other project are ignored.
 * Writing always uses {@link RELATED_PRS_START} / {@link RELATED_PRS_END}.
 */
const LEGACY_RELATED_PRS_PREFIX = ["lo", "om"].join("");
const RELATED_PRS_MARKER_PREFIXES = ["pato", LEGACY_RELATED_PRS_PREFIX] as const;

/**
 * Returns the project prefix when `line` is a recognized start (or end) marker, else null.
 */
function relatedPrsMarkerPrefix(line: string, kind: "start" | "end"): string | null {
  for (const prefix of RELATED_PRS_MARKER_PREFIXES) {
    if (line === `<!-- ${prefix}:related-prs:${kind} -->`) {
      return prefix;
    }
  }
  return null;
}

/**
 * Finds the first valid marker pair: a recognized start line followed by an end line with the
 * same project prefix and no other start line in between (a stray earlier start is
 * superseded). A start and end with different prefixes never pair. Returns line indices, or
 * null when there is no valid pair. Lines are compared trimmed, so CRLF endings match.
 */
function findRelatedPrsMarkers(lines: readonly string[]): { start: number; end: number } | null {
  let open: { index: number; prefix: string } | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    const startPrefix = relatedPrsMarkerPrefix(line, "start");
    if (startPrefix !== null) {
      open = { index, prefix: startPrefix };
      continue;
    }
    const endPrefix = relatedPrsMarkerPrefix(line, "end");
    if (endPrefix !== null && open !== null && open.prefix === endPrefix) {
      return { start: open.index, end: index };
    }
  }
  return null;
}

/**
 * Writes the `## Related Pull Requests` section linking every other repo alias in `prUrls`
 * (excluding `currentAlias`), inside {@link RELATED_PRS_START} / {@link RELATED_PRS_END}
 * markers. Returns `body` unchanged when there is nothing to link.
 *
 * - With a valid marker pair, only the lines from the start marker through the end marker
 *   are replaced. Everything outside the markers is kept as written.
 * - Without one, no existing line is ever deleted. If a heading already exists, the marked
 *   block is inserted directly beneath it (no duplicate heading). Otherwise the heading and
 *   the marked block are appended to `body`.
 *
 * Repeated calls are idempotent: the second call finds the markers and rewrites the same block.
 */
export function appendRelatedPrsSection(
  body: string,
  currentAlias: string,
  prUrls: Record<string, string>,
): string {
  const related = Object.entries(prUrls).filter(
    ([alias, url]) => alias !== currentAlias && url.trim().length > 0,
  );
  if (related.length === 0) {
    return body;
  }

  const block = [
    RELATED_PRS_START,
    ...related.map(([alias, url]) => `- **${alias}**: ${url}`),
    RELATED_PRS_END,
  ];

  const lines = body.split("\n");

  const markers = findRelatedPrsMarkers(lines);
  if (markers !== null) {
    return [...lines.slice(0, markers.start), ...block, ...lines.slice(markers.end + 1)].join("\n");
  }

  const heading = lines.findIndex((line) => RELATED_PRS_HEADING_LINE.test(line));
  if (heading === -1) {
    const base = body.trimEnd();
    const section = [RELATED_PRS_HEADING, "", ...block].join("\n");
    return base.length > 0 ? `${base}\n\n${section}` : section;
  }

  // Insert beneath the existing heading. Blank lines that followed it are dropped, and
  // one blank line separates the block from the content below. Nothing else is removed.
  const rest = lines.slice(heading + 1);
  const firstContent = rest.findIndex((line) => line.trim() !== "");
  const after = firstContent === -1 ? [] : rest.slice(firstContent);
  const gap = after.length > 0 ? [""] : [];
  return [...lines.slice(0, heading + 1), "", ...block, ...gap, ...after].join("\n");
}

function cleanUrlCandidate(raw: string): string {
  return raw.replace(/[)\].,;:]+$/, "");
}

/**
 * Extracts the PR URL from `gh` stdout/stderr, preferring a GitHub `/pull/<n>` URL.
 * Returns `null` when no `http(s)://` URL is present.
 */
export function extractPrUrlFromOutput(output: string): string | null {
  const urls = (output.match(/https?:\/\/[^\s"'<>]+/g) ?? []).map(cleanUrlCandidate);
  return urls.find((url) => /\/pull\/\d+/.test(url)) ?? urls[0] ?? null;
}

/**
 * Like {@link extractPrUrlFromOutput} but only accepts a real pull request URL
 * (`.../pull/<n>`). Documentation, release, or issue links never match, so callers
 * fall back to a `gh pr view` lookup instead of persisting an unrelated link.
 */
export function extractPullRequestUrl(output: string): string | null {
  const urls = (output.match(/https?:\/\/[^\s"'<>]+/g) ?? []).map(cleanUrlCandidate);
  return urls.find((url) => /\/pull\/\d+(?:[/?#]|$)/.test(url)) ?? null;
}

/** The `<n>` of a `.../pull/<n>` URL, or null. */
export function extractPrNumberFromUrl(url: string): number | null {
  const number = Number(/\/pull\/(\d+)(?:[/?#]|$)/.exec(url.trim())?.[1]);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function derivePrMetadata(url: string, state: PrState): PrMetadata | null {
  const number = extractPrNumberFromUrl(url);
  return number === null ? null : { url, number, state };
}

/**
 * Reads the run's PR metadata from state alone (never calls `gh`), deriving entries for
 * legacy `pr_url` / `pr_urls` values, which are assumed to be open.
 */
export function resolveStoredPrMetadata(
  state: Pick<StateFile, "pr" | "prs" | "pr_url" | "pr_urls">,
): { pr: PrMetadata | null; prs: Record<string, PrMetadata> } {
  const prs: Record<string, PrMetadata> = {};
  for (const [alias, url] of Object.entries(state.pr_urls ?? {})) {
    const derived = state.pr?.url === url ? state.pr : derivePrMetadata(url, "open");
    if (derived !== null) {
      prs[alias] = derived;
    }
  }
  Object.assign(prs, state.prs);
  const legacy = state.pr_url ? derivePrMetadata(state.pr_url, "open") : null;
  return { pr: state.pr ?? prs.default ?? legacy, prs };
}

/**
 * Hosts that all name github.com. `ssh.github.com:443` is GitHub's SSH-over-443 endpoint,
 * so `gh` must still be bound to plain `github.com`.
 */
const GITHUB_DOTCOM_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);

/**
 * Parses a git remote URL into the GitHub repository it points at, always as
 * `HOST/OWNER/REPO` (for example `github.com/acme/api` or `ghe.example.com/acme/api`).
 * Host aliases such as `ssh.github.com` or `www.github.com` resolve to `github.com`.
 * Returns `null` for local paths and anything else that is not
 * `scheme://[user@]host/owner/repo` or `[user@]host:owner/repo`.
 */
export function parseGitHubRepoSlug(remoteUrl: string): string | null {
  const url = remoteUrl.trim();
  if (url.length === 0) {
    return null;
  }

  let host: string | null = null;
  let path: string | null = null;

  const schemeMatch = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(url);
  if (schemeMatch) {
    host = schemeMatch[1] ?? null;
    path = schemeMatch[2] ?? null;
  } else {
    // scp-like syntax: [user@]host:owner/repo(.git)
    const scpMatch = /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/.exec(url);
    if (scpMatch) {
      host = scpMatch[1] ?? null;
      path = scpMatch[2] ?? null;
    }
  }

  if (host === null || path === null) {
    return null;
  }

  const segments = path
    .replace(/\/+$/, "")
    .replace(/\.git$/, "")
    .split("/");
  if (segments.length !== 2 || segments.some((segment) => segment.length === 0)) {
    return null;
  }

  const [owner, repo] = segments as [string, string];
  const normalizedHost = host.toLowerCase().replace(/\.$/, "");
  if (GITHUB_DOTCOM_HOSTS.has(normalizedHost)) {
    return `github.com/${owner}/${repo}`;
  }
  // GitHub Enterprise Cloud data-residency SSH-over-443 host: ssh.<sub>.ghe.com -> <sub>.ghe.com
  const gheSshMatch = /^ssh\.([^.]+\.ghe\.com)$/.exec(normalizedHost);
  const resolvedHost = gheSshMatch?.[1] ?? normalizedHost;
  return `${resolvedHost}/${owner}/${repo}`;
}

// ============================================================================
// Pre-flight checks
// ============================================================================

/**
 * Replaces `user:secret@` credentials in URLs embedded in `text` with `***@`, so tokens
 * that git or gh echo back are not written to terminal or CI logs.
 */
function redactCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
}

/** The GitHub host of a `HOST/OWNER/REPO` slug. */
function ghHostOfSlug(slug: string): string {
  return slug.split("/")[0]!;
}

/**
 * Verifies `gh` is installed and logged in to `host`. Authentication is per host: a login to
 * github.com does not cover a GitHub Enterprise host, so every host a run pushes to is checked.
 */
async function assertGhAuthenticated(
  runner: PrCommandRunner,
  host: string,
  cwd: string,
): Promise<void> {
  const res = await runner.runGh(["auth", "status", "--hostname", host], cwd);
  if (res.exitCode !== 0) {
    const detail = redactCredentials((res.stderr || res.stdout).trim());
    throw new PrPreflightError(
      `GitHub CLI is not installed or not authenticated for "${host}" ("gh auth status --hostname ${host}" exited ${res.exitCode}). ` +
        `Install gh and run "gh auth login --hostname ${host}"; no branches were pushed.` +
        (detail ? `\n${detail}` : ""),
    );
  }
}

/**
 * Resolves the URL `git push <remote>` sends to. `remote.<name>.pushurl` overrides the
 * fetch URL, so PR commands must target the repository behind this URL. Returns null
 * when the remote cannot be resolved.
 */
async function resolvePushUrl(
  runner: PrCommandRunner,
  remote: string,
  cwd: string,
): Promise<string | null> {
  const res = await runner.runGit(["remote", "get-url", "--push", remote], cwd);
  return res.exitCode === 0 ? res.stdout.trim() : null;
}

/**
 * Validates that a run can open pull requests. Throws {@link PrPreflightError} when:
 * the run is not `completed`, there are no targets, any target lacks a local feature
 * branch, the remote, or a GitHub push URL that `gh` can bind to (the last check is skipped
 * for dry runs), or `gh` is missing or not logged in to a GitHub host the run pushes to
 * (the auth check is skipped for dry runs; it runs once per host, against the host of each
 * target's push URL). Every target is checked before the function returns, so nothing is
 * pushed on failure.
 */
export async function runPrPreflight(options: PrPreflightOptions): Promise<void> {
  const {
    runId,
    state,
    targets,
    remote = "origin",
    dryRun = false,
    runner = defaultPrCommandRunner,
  } = options;

  if (state.status !== "completed") {
    throw new PrPreflightError(
      `Cannot open pull requests for run "${runId}": status is "${state.status}" (must be "completed")`,
    );
  }

  if (targets.length === 0) {
    throw new PrPreflightError(
      `Cannot open pull requests for run "${runId}": no target repositories were found`,
    );
  }

  const issues: string[] = [];
  // GitHub host -> a repo path to run `gh auth status` from, for each host the run pushes to.
  const ghHosts = new Map<string, string>();
  for (const { alias, repo } of targets) {
    const branchRes = await runner.runGit(
      ["show-ref", "--verify", "--quiet", `refs/heads/${repo.feature_branch}`],
      repo.path,
    );
    if (branchRes.exitCode !== 0) {
      issues.push(
        `repository "${alias}": feature branch "${repo.feature_branch}" does not exist locally in ${repo.path}`,
      );
    }

    const remoteRes = await runner.runGit(["remote", "get-url", remote], repo.path);
    if (remoteRes.exitCode !== 0) {
      issues.push(
        `repository "${alias}": git remote "${remote}" is not configured in ${repo.path}`,
      );
    } else if (!dryRun) {
      // The PR must live in the repository `git push` actually writes to (pushurl).
      const pushUrl = await resolvePushUrl(runner, remote, repo.path);
      const slug = pushUrl === null ? null : parseGitHubRepoSlug(pushUrl);
      if (slug === null) {
        // The push URL is deliberately not echoed: it may embed a username and token.
        issues.push(
          `repository "${alias}": git remote "${remote}" is not a GitHub remote, so gh cannot open a pull request for it (inspect it with "git -C ${repo.path} remote get-url --push ${remote}")`,
        );
      } else if (!ghHosts.has(ghHostOfSlug(slug))) {
        ghHosts.set(ghHostOfSlug(slug), repo.path);
      }
    }
  }

  if (issues.length > 0) {
    throw new PrPreflightError(
      `Cannot open pull requests for run "${runId}": pre-flight checks failed; no branches were pushed:\n` +
        issues.map((issue) => `  - ${issue}`).join("\n"),
    );
  }

  // Every host is checked before returning, so no push runs unless all of them are logged in.
  for (const [host, cwd] of ghHosts) {
    await assertGhAuthenticated(runner, host, cwd);
  }
}

// ============================================================================
// Execution
// ============================================================================

function describeFailure(res: CommandResult): string {
  const detail = redactCredentials((res.stderr || res.stdout).trim());
  return `exit ${res.exitCode}${detail ? `: ${detail}` : ""}`;
}

/** Arguments that bind a `gh pr` command to the repo the selected remote points at. */
function repoArgs(plan: PrPlanEntry): string[] {
  return plan.githubRepo === null ? [] : ["--repo", plan.githubRepo];
}

/** Returns the URL of the open PR for `featureBranch` in the bound repo, or null. */
async function lookupPrUrl(runner: PrCommandRunner, plan: PrPlanEntry): Promise<string | null> {
  const res = await runner.runGh(
    ["pr", "view", plan.featureBranch, ...repoArgs(plan), "--json", "url"],
    plan.path,
  );
  if (res.exitCode !== 0) {
    return null;
  }
  try {
    const parsed = JSON.parse(res.stdout) as { url?: unknown };
    if (typeof parsed.url === "string" && parsed.url.trim().length > 0) {
      return parsed.url.trim();
    }
  } catch {
    // Non-JSON output: treat as no PR found.
  }
  return null;
}

/** Reads the current body of an existing PR so cross-linking can preserve it. */
async function readPrBody(
  runner: PrCommandRunner,
  url: string,
  cwd: string,
): Promise<{ body: string; error: null } | { body: null; error: string }> {
  const res = await runner.runGh(["pr", "view", url, "--json", "body"], cwd);
  if (res.exitCode !== 0) {
    return {
      body: null,
      error: `could not read the existing PR body before cross-linking (${describeFailure(res)})`,
    };
  }
  try {
    const parsed = JSON.parse(res.stdout) as { body?: unknown };
    return { body: typeof parsed.body === "string" ? parsed.body : "", error: null };
  } catch {
    return {
      body: null,
      error: `could not parse the existing PR body before cross-linking: ${res.stdout.trim()}`,
    };
  }
}

function emptyOutcome(alias: string): RepoPrOutcome {
  return {
    alias,
    status: "failed",
    url: null,
    pushed: false,
    error: null,
    crossLinked: false,
    crossLinkError: null,
  };
}

/** Pushes one repo's branch and opens (or reuses) its PR. Never throws for command failures. */
async function openPrForRepo(
  plan: PrPlanEntry,
  draft: boolean,
  runner: PrCommandRunner,
): Promise<RepoPrOutcome> {
  const outcome = emptyOutcome(plan.alias);

  if (plan.githubRepo === null) {
    return {
      ...outcome,
      error: `cannot open a pull request: remote "${plan.remote}" is not a GitHub remote`,
    };
  }

  const pushRes = await runner.runGit(["push", "-u", plan.remote, plan.featureBranch], plan.path);
  if (pushRes.exitCode !== 0) {
    return {
      ...outcome,
      error: `git push -u ${plan.remote} ${plan.featureBranch} failed (${describeFailure(pushRes)})`,
    };
  }
  outcome.pushed = true;

  const reuse = (url: string): RepoPrOutcome => ({ ...outcome, status: "reused", url });

  if (plan.existingUrl !== null) {
    return reuse(plan.existingUrl);
  }

  const existing = await lookupPrUrl(runner, plan);
  if (existing !== null) {
    return reuse(existing);
  }

  const createArgs = [
    "pr",
    "create",
    ...repoArgs(plan),
    "--base",
    plan.baseBranch,
    "--head",
    plan.featureBranch,
    "--title",
    plan.title,
    "--body",
    plan.body,
  ];
  if (draft) {
    createArgs.push("--draft");
  }

  const createRes = await runner.runGh(createArgs, plan.path);
  if (createRes.exitCode === 0) {
    const url = extractPullRequestUrl(createRes.stdout) ?? (await lookupPrUrl(runner, plan));
    if (url !== null) {
      return { ...outcome, status: "created", url };
    }
    return {
      ...outcome,
      error: `gh pr create succeeded but reported no PR URL for "${plan.featureBranch}"`,
    };
  }

  const combined = `${createRes.stdout}\n${createRes.stderr}`;
  if (/already exists/i.test(combined)) {
    const url = extractPullRequestUrl(combined) ?? (await lookupPrUrl(runner, plan));
    if (url !== null) {
      return reuse(url);
    }
  }

  return {
    ...outcome,
    error: `gh pr create failed (${describeFailure(createRes)})`,
  };
}

/**
 * Pushes each target repo's feature branch and opens (or reuses) its pull request, then
 * cross-links PRs for multi-repo runs and persists the PR URLs to `statePath`.
 *
 * Runs {@link runPrPreflight} first. With `dryRun`, returns the planned entries without
 * pushing, calling `gh`, or writing state. Per-repo push/PR failures are recorded as
 * `failed` outcomes and do not stop other repos; URLs that succeeded are still persisted.
 */
export async function executePr(options: ExecutePrOptions): Promise<ExecutePrResult> {
  const {
    runId,
    state,
    statePath,
    targets,
    specContent,
    tasksFile = null,
    remote = "origin",
    draft = false,
    dryRun = false,
    titleOverride,
    runner = defaultPrCommandRunner,
    now = () => new Date().toISOString(),
  } = options;

  await runPrPreflight({ runId, state, targets, remote, dryRun, runner });

  const isMultiRepo = Object.keys(state.repos ?? {}).length > 1 || targets.length > 1;
  const goal = extractRunGoal(runId, specContent, tasksFile);
  const title = buildPrTitle({ runId, specContent, tasksFile, titleOverride });
  const recordedUrls: Record<string, string> = { ...(state.pr_urls ?? {}) };
  const stored = resolveStoredPrMetadata(state);

  const plans: PrPlanEntry[] = [];
  for (const { alias, repo } of targets) {
    // Bind gh to the push destination, which is where the branch (and so the PR head) lives.
    const pushUrl = await resolvePushUrl(runner, remote, repo.path);
    plans.push({
      alias,
      path: repo.path,
      remote,
      featureBranch: repo.feature_branch,
      baseBranch: repo.base_branch,
      title,
      body: buildPrBody({ runId, alias, isMultiRepo, goal, state, tasksFile }),
      githubRepo: pushUrl === null ? null : parseGitHubRepoSlug(pushUrl),
      // The legacy single-repo `pr_url` only describes the run's one PR; never reuse it
      // for a multi-repo run, where it could belong to a different repository.
      existingUrl: recordedUrls[alias] ?? (isMultiRepo ? null : (state.pr_url ?? null)),
    });
  }

  if (dryRun) {
    return {
      dryRun: true,
      plans,
      outcomes: [],
      prUrls: recordedUrls,
      prUrl: state.pr_url ?? null,
      prCreatedAt: state.pr_created_at ?? null,
      ...stored,
      hadFailures: false,
    };
  }

  const outcomes: RepoPrOutcome[] = [];
  for (const plan of plans) {
    outcomes.push(await openPrForRepo(plan, draft, runner));
  }

  const newUrls: Record<string, string> = {};
  for (const outcome of outcomes) {
    if (outcome.url !== null) {
      newUrls[outcome.alias] = outcome.url;
    }
  }
  const succeeded = outcomes.filter((outcome) => outcome.url !== null);

  const prUrls = { ...recordedUrls, ...newUrls };
  const prUrl = prUrls.default ?? succeeded[0]?.url ?? state.pr_url ?? null;
  let prCreatedAt = state.pr_created_at ?? null;

  const prs = { ...stored.prs };
  for (const [alias, url] of Object.entries(newUrls)) {
    // A PR already on record keeps its state; `--draft` only describes newly recorded ones.
    const prior = [stored.prs[alias], stored.pr].find((entry) => entry?.url === url);
    const metadata = prior ?? derivePrMetadata(url, draft ? "draft" : "open");
    if (metadata !== null) {
      prs[alias] = metadata;
    }
  }
  const pr = Object.values(prs).find((entry) => entry.url === prUrl) ?? stored.pr;

  if (succeeded.length > 0) {
    prCreatedAt = state.pr_created_at ?? now();
    try {
      writeStateAtomic(statePath, {
        ...state,
        pr_url: prUrl,
        pr_urls: prUrls,
        pr_created_at: prCreatedAt,
        pr,
        prs,
      });
    } catch (error) {
      const recorded = succeeded.map((outcome) => `${outcome.alias} (${outcome.url})`).join(", ");
      throw new Error(
        `Pull requests were opened for run "${runId}": ${recorded}, but state.json could not be updated at ${statePath}: ${errorMessage(error)}. Record these URLs manually.`,
      );
    }
  }

  // Cross-link only once every PR is known: this run's successes plus earlier recorded URLs.
  if (Object.keys(prUrls).length >= 2) {
    for (const outcome of succeeded) {
      const plan = plans.find((entry) => entry.alias === outcome.alias);
      const url = outcome.url;
      if (plan === undefined || url === null) {
        continue;
      }

      // A freshly created PR carries the generated body. A reused PR may hold manual
      // edits, so its current body is read and only the related-PR section is changed.
      let currentBody: string;
      if (outcome.status === "created") {
        currentBody = plan.body;
      } else {
        const existing = await readPrBody(runner, url, plan.path);
        if (existing.body === null) {
          outcome.crossLinkError = existing.error;
          continue;
        }
        currentBody = existing.body;
      }

      const body = appendRelatedPrsSection(currentBody, outcome.alias, prUrls);
      const editRes = await runner.runGh(["pr", "edit", url, "--body", body], plan.path);
      if (editRes.exitCode === 0) {
        outcome.crossLinked = true;
      } else {
        outcome.crossLinkError = `gh pr edit failed (${describeFailure(editRes)})`;
      }
    }
  }

  return {
    dryRun: false,
    plans,
    outcomes,
    prUrls,
    prUrl,
    prCreatedAt,
    pr,
    prs,
    hadFailures: outcomes.some(
      (outcome) => outcome.status === "failed" || outcome.crossLinkError !== null,
    ),
  };
}

// ============================================================================
// Auto-PR
// ============================================================================

export interface SkippedAutoPrRepo {
  alias: string;
  reason: string;
}

export type ExecuteAutoPrOptions = Omit<ExecutePrOptions, "draft" | "dryRun" | "titleOverride">;

export interface ExecuteAutoPrResult {
  skipped: SkippedAutoPrRepo[];
  /** Null when no target was eligible, so {@link executePr} never ran. */
  result: ExecutePrResult | null;
}

/** Why a repo cannot get an automatic PR, or null when it can. Never includes remote URLs. */
async function autoPrSkipReason(
  runner: PrCommandRunner,
  remote: string,
  repo: RepoTarget,
): Promise<string | null> {
  const branchRes = await runner.runGit(
    ["show-ref", "--verify", "--quiet", `refs/heads/${repo.feature_branch}`],
    repo.path,
  );
  if (branchRes.exitCode !== 0) {
    return `feature branch "${repo.feature_branch}" does not exist locally`;
  }
  const remoteRes = await runner.runGit(["remote", "get-url", remote], repo.path);
  if (remoteRes.exitCode !== 0) {
    return `git remote "${remote}" is not configured`;
  }
  const pushUrl = await resolvePushUrl(runner, remote, repo.path);
  if (pushUrl === null || parseGitHubRepoSlug(pushUrl) === null) {
    return `git remote "${remote}" is not a GitHub remote`;
  }
  return null;
}

/**
 * Runs {@link executePr} for only the targets that have a local feature branch and a GitHub
 * push remote, reporting the rest as skipped. Failures of eligible targets (such as `gh` not
 * being logged in) are reported the same way {@link executePr} reports them.
 */
export async function executeAutoPr(options: ExecuteAutoPrOptions): Promise<ExecuteAutoPrResult> {
  const { targets, remote = "origin", runner = defaultPrCommandRunner } = options;
  const eligible: PrTarget[] = [];
  const skipped: SkippedAutoPrRepo[] = [];
  for (const target of targets) {
    const reason = await autoPrSkipReason(runner, remote, target.repo);
    if (reason === null) {
      eligible.push(target);
    } else {
      skipped.push({ alias: target.alias, reason });
    }
  }

  if (eligible.length === 0) {
    return { skipped, result: null };
  }
  const result = await executePr({ ...options, targets: eligible, remote, runner });
  return { skipped, result };
}

// ============================================================================
// Required checks
// ============================================================================

export type PrCheckBucket = "pass" | "fail" | "pending" | "skipping" | "cancel" | "unknown";

export interface PrRequiredCheck {
  name: string;
  state: string;
  bucket: PrCheckBucket;
}

export type PrChecksStatus = "passed" | "pending" | "failing" | "merged" | "closed" | "unavailable";

export interface PrRequiredChecksEvaluation {
  mergeable: boolean;
  status: "passed" | "pending" | "failing";
  checks: PrRequiredCheck[];
  pendingChecks: PrRequiredCheck[];
  failingChecks: PrRequiredCheck[];
}

export interface RepoPrChecksOutcome {
  alias: string;
  /** True when the required checks passed, or the PR is already merged (and reconcilable). */
  mergeable: boolean;
  status: PrChecksStatus;
  /** Null when no PR could be read. */
  url: string | null;
  number: number | null;
  checks: PrRequiredCheck[];
  pendingChecks: PrRequiredCheck[];
  failingChecks: PrRequiredCheck[];
  /** Why the PR cannot be merged; null when it can. */
  reason: string | null;
}

export interface CheckRunPrsOptions {
  runId: string;
  state: Pick<StateFile, "repos" | "pr" | "prs" | "pr_url" | "pr_urls">;
  targets: PrTarget[];
  remote?: string;
  runner?: PrCommandRunner;
}

export interface CheckRunPrsResult {
  runId: string;
  mergeable: boolean;
  status: PrChecksStatus;
  repos: RepoPrChecksOutcome[];
  checks: PrRequiredCheck[];
  pendingChecks: PrRequiredCheck[];
  failingChecks: PrRequiredCheck[];
  reason: string | null;
}

/** Check states used when `gh` reports no recognised bucket. */
const PENDING_CHECK_STATES = new Set([
  "PENDING",
  "QUEUED",
  "IN_PROGRESS",
  "WAITING",
  "REQUESTED",
  "EXPECTED",
]);
const PASSED_CHECK_STATES = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);

function classifyCheck({ state, bucket }: PrRequiredCheck): PrRequiredChecksEvaluation["status"] {
  switch (bucket) {
    case "pending":
      return "pending";
    case "pass":
    case "skipping":
      return "passed";
    case "fail":
    case "cancel":
      return "failing";
    default:
      if (PENDING_CHECK_STATES.has(state)) {
        return "pending";
      }
      return PASSED_CHECK_STATES.has(state) ? "passed" : "failing";
  }
}

/**
 * Decides whether a PR's required checks allow a merge: every one must have completed and
 * passed (or been skipped). An unfinished check outranks a failed one. No checks means passed.
 */
export function evaluateRequiredPrChecks(
  checks: readonly PrRequiredCheck[],
): PrRequiredChecksEvaluation {
  const pendingChecks = checks.filter((check) => classifyCheck(check) === "pending");
  const failingChecks = checks.filter((check) => classifyCheck(check) === "failing");
  const status =
    pendingChecks.length > 0 ? "pending" : failingChecks.length > 0 ? "failing" : "passed";
  return {
    mergeable: status === "passed",
    status,
    checks: [...checks],
    pendingChecks,
    failingChecks,
  };
}

/** Describes the checks blocking `url` from being merged, or null when none do. */
export function formatRequiredChecksReason(
  url: string,
  evaluation: PrRequiredChecksEvaluation,
): string | null {
  const list = (checks: PrRequiredCheck[]) =>
    checks.map((check) => `${check.name} (${check.state || check.bucket})`).join(", ");
  const problems: string[] = [];
  if (evaluation.pendingChecks.length > 0) {
    problems.push(`required checks have not completed: ${list(evaluation.pendingChecks)}`);
  }
  if (evaluation.failingChecks.length > 0) {
    problems.push(`required checks failed or were cancelled: ${list(evaluation.failingChecks)}`);
  }
  return problems.length === 0
    ? null
    : `pull request ${url} is not mergeable: ${problems.join("; ")}`;
}

const NO_CHECKS_REPORTED = /no (?:required )?checks reported/i;
const GH_CHECK_BUCKETS: ReadonlySet<string> = new Set([
  "pass",
  "fail",
  "pending",
  "skipping",
  "cancel",
]);

/**
 * Parses the `<name>\t<bucket>\t...` rows `gh pr checks` prints without `--json`. Returns null
 * when there are no rows or any row is not a check, so unreadable output never counts as passed.
 */
function parsePrChecksTabOutput(stdout: string): PrRequiredCheck[] | null {
  const checks: PrRequiredCheck[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    const [rawName = "", bucket = ""] = line.split("\t");
    const name = rawName.trim();
    if (name === "" || !GH_CHECK_BUCKETS.has(bucket)) {
      return null;
    }
    checks.push({ name, state: "", bucket: bucket as PrCheckBucket });
  }
  return checks.length > 0 ? checks : null;
}

/**
 * Reads the required checks `gh pr checks` reports for a PR; a string result describes why they
 * could not be verified. `gh pr checks` exits non-zero for failed or pending checks, so readable output is
 * trusted whatever the exit code. Older `gh` releases lack `--json`, so their tab-separated
 * output is read instead.
 */
async function fetchReportedPrChecks(
  runner: PrCommandRunner,
  selector: string,
  slug: string,
  cwd: string,
): Promise<PrRequiredCheck[] | string> {
  const args = ["pr", "checks", selector, "--repo", slug, "--required"];
  const res = await runner.runGh([...args, "--json", "name,state,bucket"], cwd);
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    if (Array.isArray(parsed)) {
      return parsed as PrRequiredCheck[];
    }
  } catch {
    // Not JSON: handled below.
  }
  if (res.exitCode === 0) {
    return `unexpected output: ${redactCredentials(res.stdout.trim())}`;
  }
  const output = `${res.stderr}\n${res.stdout}`;
  if (NO_CHECKS_REPORTED.test(output)) {
    return [];
  }
  if (!/unknown flag:\s*--json/i.test(output)) {
    return describeFailure(res);
  }

  const fallback = await runner.runGh(args, cwd);
  const checks = parsePrChecksTabOutput(fallback.stdout);
  if (checks !== null) {
    return checks;
  }
  if (NO_CHECKS_REPORTED.test(`${fallback.stderr}\n${fallback.stdout}`)) {
    return [];
  }
  if (fallback.exitCode === 0) {
    return `unexpected output: ${redactCredentials(fallback.stdout.trim()) || "(empty)"}`;
  }
  return describeFailure(fallback);
}

/**
 * The status check contexts the repository rulesets of `baseRefName` require. Returns an empty
 * list when they cannot be read (for example, a GitHub Enterprise release without rulesets).
 */
async function fetchRulesetRequiredCheckContexts(
  runner: PrCommandRunner,
  slug: string,
  baseRefName: string,
  cwd: string,
): Promise<string[]> {
  const host = ghHostOfSlug(slug);
  const ownerRepo = slug.slice(host.length + 1);
  const endpoint = `repos/${ownerRepo}/rules/branches/${encodeURIComponent(baseRefName)}`;
  const res = await runner.runGh(["api", "--hostname", host, endpoint], cwd);
  if (res.exitCode !== 0) {
    return [];
  }
  const contexts = new Set<string>();
  try {
    for (const rule of JSON.parse(res.stdout)) {
      if (rule.type !== "required_status_checks") {
        continue;
      }
      for (const { context } of rule.parameters.required_status_checks) {
        if (typeof context === "string" && context !== "") {
          contexts.add(context);
        }
      }
    }
  } catch {
    // Not JSON, or not the documented shape.
    return [];
  }
  return [...contexts];
}

/**
 * Reads and evaluates a PR's required checks; a string result describes why they could not be
 * verified. A check required by a ruleset is not reported until its run is created, so each one
 * missing from `gh pr checks` counts as pending.
 */
async function fetchRequiredPrChecks(
  runner: PrCommandRunner,
  selector: string,
  slug: string,
  baseRefName: string | null,
  cwd: string,
): Promise<PrRequiredChecksEvaluation | string> {
  const reported = await fetchReportedPrChecks(runner, selector, slug, cwd);
  if (typeof reported === "string") {
    return reported;
  }
  const required =
    baseRefName === null
      ? []
      : await fetchRulesetRequiredCheckContexts(runner, slug, baseRefName, cwd);
  const reportedNames = new Set(reported.map((check) => check.name));
  const missing = required
    .filter((name) => !reportedNames.has(name))
    .map((name): PrRequiredCheck => ({ name, state: "EXPECTED", bucket: "pending" }));
  return evaluateRequiredPrChecks([...reported, ...missing]);
}

// ============================================================================
// Merging
// ============================================================================

export type PrMergeMethod = "squash" | "merge" | "rebase";

/** Removes a repo's task worktrees and runner refs for a run. */
export type CleanupPrWorktrees = (
  repoRoot: string,
  runId: string,
  tasks: Array<{ taskId: string; worktreePath: string }>,
) => Promise<void>;

export interface ExecutePrMergeOptions {
  runId: string;
  state: StateFile;
  statePath: string;
  targets: PrTarget[];
  /** Merge strategy (default `squash`). */
  method?: PrMergeMethod;
  /** Delete the remote and local feature branches (default true). */
  deleteBranch?: boolean;
  /** Pass `--admin` to `gh pr merge`; required checks must still pass (default false). */
  admin?: boolean;
  remote?: string;
  runner?: PrCommandRunner;
  cleanupWorktrees?: CleanupPrWorktrees;
  /** Clock used for `merged_at`. */
  now?: () => string;
}

export interface RepoPrMergeOutcome {
  alias: string;
  pr: PrMetadata;
  mergeCommit: string;
  /** Null when the merge commit could not be fetched. */
  mergeBase: string | null;
  /** True when the PR was already merged on GitHub. */
  reconciled: boolean;
}

export interface ExecutePrMergeResult {
  runId: string;
  method: PrMergeMethod;
  mergedAt: string;
  mergeCommit: string;
  mergeBase: string | null;
  mergeCommits: Record<string, string>;
  mergeBases: Record<string, string>;
  pr: PrMetadata;
  prs: Record<string, PrMetadata>;
  outcomes: RepoPrMergeOutcome[];
  /** True when every PR was already merged, so `gh pr merge` never ran. */
  reconciled: boolean;
  /** Non-fatal cleanup and fetch problems. */
  warnings: string[];
}

interface PrView {
  number: number;
  url: string;
  state: string;
  mergeCommit: string | null;
  /** The branch the PR merges into; null when `gh` does not report it. */
  baseRefName: string | null;
}

/** Reads a PR by number or branch name; a string result describes why none could be read. */
async function viewPr(
  runner: PrCommandRunner,
  selector: string,
  slug: string,
  cwd: string,
): Promise<PrView | string> {
  const fields = "number,url,state,mergeCommit,baseRefName";
  const args = ["pr", "view", selector, "--repo", slug, "--json", fields];
  const res = await runner.runGh(args, cwd);
  if (res.exitCode !== 0) {
    return describeFailure(res);
  }
  try {
    const { number, url, state, mergeCommit, baseRefName } = JSON.parse(res.stdout);
    if (typeof number === "number" && typeof url === "string" && typeof state === "string") {
      return {
        number,
        url,
        state,
        mergeCommit: mergeCommit?.oid ?? null,
        baseRefName: typeof baseRefName === "string" && baseRefName !== "" ? baseRefName : null,
      };
    }
  } catch {
    // Reported below with the other unusable responses.
  }
  return `unexpected output: ${redactCredentials(res.stdout.trim())}`;
}

/**
 * Finds a target's PR in the repository `remote` pushes to; a string result describes why it
 * could not. Throws {@link PrPreflightError} when `gh` is not logged in to that host.
 */
async function locatePr(
  { alias, repo }: PrTarget,
  context: {
    runner: PrCommandRunner;
    remote: string;
    stored: ReturnType<typeof resolveStoredPrMetadata>;
    isMultiRepo: boolean;
    authenticatedHosts: Set<string>;
  },
): Promise<{ slug: string; view: PrView } | string> {
  const { runner, remote, stored, isMultiRepo, authenticatedHosts } = context;
  const pushUrl = await resolvePushUrl(runner, remote, repo.path);
  const slug = pushUrl === null ? null : parseGitHubRepoSlug(pushUrl);
  if (slug === null) {
    return `repository "${alias}": git remote "${remote}" is not a GitHub remote`;
  }
  const host = ghHostOfSlug(slug);
  if (!authenticatedHosts.has(host)) {
    await assertGhAuthenticated(runner, host, repo.path);
    authenticatedHosts.add(host);
  }
  // The run-wide `pr` cannot be attributed to a repo in a multi-repo run.
  const recorded = stored.prs[alias] ?? (isMultiRepo ? null : stored.pr);
  const selector = recorded ? String(recorded.number) : repo.feature_branch;
  const view = await viewPr(runner, selector, slug, repo.path);
  if (typeof view === "string") {
    return `no pull request found for repository "${alias}" (gh pr view ${selector}: ${view}). Open one with "pato pr" first.`;
  }
  return { slug, view };
}

async function resolveCommit(
  runner: PrCommandRunner,
  rev: string,
  cwd: string,
): Promise<string | null> {
  const res = await runner.runGit(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], cwd);
  return res.exitCode === 0 ? res.stdout.trim() || null : null;
}

const removeRunWorktrees: CleanupPrWorktrees = async (repoRoot, runId, tasks) => {
  for (const { taskId, worktreePath } of tasks) {
    await removeWorktree({ repoRoot, worktreePath, branch: getTaskBranchName(runId, taskId) });
  }
  await cleanupRunRefs(repoRoot, runId);
};

/**
 * Merges each target repo's pull request on GitHub (or records one already merged there),
 * fetches the result, cleans up the run's worktrees, and records the merge in `statePath`
 * the way `pato merge` does. Every PR is located and checked before any is merged, and each
 * open one must have all of its required checks passed; a rerun after a partial failure
 * reconciles the PRs that already landed.
 */
export async function executePrMerge(
  options: ExecutePrMergeOptions,
): Promise<ExecutePrMergeResult> {
  const {
    runId,
    state,
    statePath,
    targets,
    method = "squash",
    deleteBranch = true,
    admin = false,
    remote = "origin",
    runner = defaultPrCommandRunner,
    cleanupWorktrees = removeRunWorktrees,
    now = () => new Date().toISOString(),
  } = options;
  const reject = (reason: string) =>
    new PrPreflightError(`Cannot merge pull requests for run "${runId}": ${reason}`);

  if (state.status !== "completed") {
    throw reject(`status is "${state.status}" (must be "completed")`);
  }
  const mergedRepos = Object.keys(state.merge_commits ?? {}).length;
  if (state.merged_at !== null || state.merge_commit !== null || mergedRepos > 0) {
    throw reject("run is already merged");
  }
  if (targets.length === 0) {
    throw reject("no target repositories were found");
  }

  const isMultiRepo = Object.keys(state.repos ?? {}).length > 1 || targets.length > 1;
  const stored = resolveStoredPrMetadata(state);
  const context = { runner, remote, stored, isMultiRepo, authenticatedHosts: new Set<string>() };
  const plans: Array<PrTarget & { slug: string; view: PrView }> = [];

  for (const { alias, repo } of targets) {
    const located = await locatePr({ alias, repo }, context);
    if (typeof located === "string") {
      throw reject(located);
    }
    const { slug, view } = located;
    if (view.state === "CLOSED") {
      throw reject(`pull request ${view.url} is closed without being merged`);
    }
    if (view.state !== "MERGED") {
      const checks = await fetchRequiredPrChecks(
        runner,
        String(view.number),
        slug,
        view.baseRefName,
        repo.path,
      );
      if (typeof checks === "string") {
        throw reject(`could not verify required checks of ${view.url} (gh pr checks: ${checks})`);
      }
      if (!checks.mergeable) {
        throw reject(formatRequiredChecksReason(view.url, checks)!);
      }
    }
    plans.push({ alias, repo, slug, view });
  }

  const warnings: string[] = [];
  const outcomes: RepoPrMergeOutcome[] = [];
  for (const { alias, repo, slug, view } of plans) {
    const { path, base_branch } = repo;
    const reconciled = view.state === "MERGED";
    let merged = view;
    let preMergeBase: string | null = null;

    if (!reconciled) {
      // A rebase merge lands several commits, so its diff starts at the old base head.
      if (method === "rebase") {
        const fetched = await runner.runGit(["fetch", remote, base_branch], path);
        preMergeBase =
          fetched.exitCode === 0 ? await resolveCommit(runner, "FETCH_HEAD", path) : null;
      }
      const args = ["pr", "merge", String(view.number), "--repo", slug, `--${method}`];
      if (deleteBranch) {
        args.push("--delete-branch");
      }
      if (admin) {
        args.push("--admin");
      }
      const res = await runner.runGh(args, path);
      const after = await viewPr(runner, String(view.number), slug, path);
      // A non-zero exit can follow a landed merge (for example, branch deletion failed).
      if (typeof after === "string" || after.state !== "MERGED") {
        const landed = outcomes.map((outcome) => outcome.pr.url).join(", ") || "(none)";
        const reason =
          res.exitCode !== 0
            ? `gh pr merge failed (${describeFailure(res)})`
            : "gh pr merge succeeded but the pull request is not reported as merged yet";
        throw new Error(
          `Failed to merge ${view.url} for run "${runId}": ${reason}. Already merged: ${landed}`,
        );
      }
      if (res.exitCode !== 0) {
        warnings.push(`gh pr merge for ${view.url} reported ${describeFailure(res)}`);
      }
      merged = after;
    }

    const mergeCommit = merged.mergeCommit;
    if (mergeCommit === null) {
      throw new Error(`GitHub reports no merge commit for ${merged.url}; retry shortly`);
    }
    await runner.runGit(["fetch", remote, base_branch], path);
    if ((await resolveCommit(runner, mergeCommit, path)) === null) {
      await runner.runGit(["fetch", remote, mergeCommit], path);
    }
    const parent = await resolveCommit(runner, `${mergeCommit}^1`, path);
    if (parent === null) {
      warnings.push(`Could not fetch merge commit ${mergeCommit} into ${path}`);
    }
    outcomes.push({
      alias,
      pr: { url: merged.url, number: merged.number, state: "merged" },
      mergeCommit,
      mergeBase: preMergeBase ?? parent,
      reconciled,
    });
  }

  const tasks = { ...state.tasks };
  const repoPathOf = (alias: string) =>
    (targets.find((t) => t.alias === alias) ?? (targets.length === 1 ? targets[0] : undefined))
      ?.repo.path;
  for (const repoPath of new Set(targets.map((target) => target.repo.path))) {
    const owned = Object.entries(state.tasks).flatMap(([taskId, task]) =>
      task.worktree !== null && repoPathOf(task.repo ?? "default") === repoPath
        ? [{ taskId, worktreePath: task.worktree }]
        : [],
    );
    try {
      await cleanupWorktrees(repoPath, runId, owned);
      for (const { taskId } of owned) {
        tasks[taskId] = { ...state.tasks[taskId]!, worktree: null };
      }
    } catch (error) {
      warnings.push(`Failed to clean up worktrees in ${repoPath}: ${errorMessage(error)}`);
    }
  }

  if (deleteBranch) {
    for (const { repo } of targets) {
      const { path, base_branch, feature_branch } = repo;
      const ref = `refs/heads/${feature_branch}`;
      const exists = await runner.runGit(["show-ref", "--verify", "--quiet", ref], path);
      if (feature_branch === base_branch || exists.exitCode !== 0) {
        continue;
      }
      // Forced: squash and rebase merges leave the branch unmerged as far as git can tell.
      const res = await runner.runGit(["branch", "-D", feature_branch], path);
      if (res.exitCode !== 0) {
        warnings.push(
          `Failed to delete feature branch "${feature_branch}": ${describeFailure(res)}`,
        );
      }
    }
  }

  const primary = outcomes.find((outcome) => outcome.alias === "default") ?? outcomes[0]!;
  const { mergeCommit, mergeBase, pr } = primary;
  const mergeCommits: Record<string, string> = {};
  const mergeBases: Record<string, string> = {};
  const prs = { ...stored.prs };
  const prUrls = { ...state.pr_urls };
  for (const outcome of outcomes) {
    prUrls[outcome.alias] = outcome.pr.url;
    mergeCommits[outcome.alias] = outcome.mergeCommit;
    if (outcome.mergeBase !== null) {
      mergeBases[outcome.alias] = outcome.mergeBase;
    }
    prs[outcome.alias] = outcome.pr;
  }
  const mergedAt = now();
  writeStateAtomic(statePath, {
    ...state,
    tasks,
    merged_at: mergedAt,
    merge_commit: mergeCommit,
    merge_base: mergeBase,
    ...(state.repos !== undefined || isMultiRepo
      ? { merge_commits: mergeCommits, merge_bases: mergeBases }
      : {}),
    pr,
    prs,
    pr_url: pr.url,
    pr_urls: prUrls,
  });

  return {
    runId,
    method,
    mergedAt,
    mergeCommit,
    mergeBase,
    mergeCommits,
    mergeBases,
    pr,
    prs,
    outcomes,
    reconciled: outcomes.every((outcome) => outcome.reconciled),
    warnings,
  };
}

// ============================================================================
// Mergeability
// ============================================================================

/** The run reports the first of these that any of its repos has. */
const CHECKS_STATUS_PRECEDENCE: readonly PrChecksStatus[] = [
  "pending",
  "failing",
  "closed",
  "unavailable",
  "merged",
  "passed",
];

async function checkRepoPr(
  target: PrTarget,
  context: Parameters<typeof locatePr>[1],
): Promise<RepoPrChecksOutcome> {
  const outcome: RepoPrChecksOutcome = {
    alias: target.alias,
    mergeable: false,
    status: "unavailable",
    url: null,
    number: null,
    checks: [],
    pendingChecks: [],
    failingChecks: [],
    reason: null,
  };
  let located: Awaited<ReturnType<typeof locatePr>>;
  try {
    located = await locatePr(target, context);
  } catch (error) {
    located = errorMessage(error);
  }
  if (typeof located === "string") {
    return { ...outcome, reason: located };
  }

  const { slug, view } = located;
  const found = { ...outcome, url: view.url, number: view.number };
  if (view.state === "MERGED") {
    return { ...found, mergeable: true, status: "merged" };
  }
  if (view.state === "CLOSED") {
    const reason = `pull request ${view.url} is closed without being merged`;
    return { ...found, status: "closed", reason };
  }
  const { runner } = context;
  const checks = await fetchRequiredPrChecks(
    runner,
    String(view.number),
    slug,
    view.baseRefName,
    target.repo.path,
  );
  if (typeof checks === "string") {
    const reason = `could not verify required checks of ${view.url} (gh pr checks: ${checks})`;
    return { ...found, reason };
  }
  return { ...found, ...checks, reason: formatRequiredChecksReason(view.url, checks) };
}

/**
 * Reports whether each target's pull request can be merged, without merging anything or
 * writing state. PR and GitHub problems are reported in the result rather than thrown.
 */
export async function checkRunPrs(options: CheckRunPrsOptions): Promise<CheckRunPrsResult> {
  const { runId, state, targets, remote = "origin", runner = defaultPrCommandRunner } = options;
  const context = {
    runner,
    remote,
    stored: resolveStoredPrMetadata(state),
    isMultiRepo: Object.keys(state.repos ?? {}).length > 1 || targets.length > 1,
    authenticatedHosts: new Set<string>(),
  };
  const repos: RepoPrChecksOutcome[] = [];
  for (const target of targets) {
    repos.push(await checkRepoPr(target, context));
  }
  const reasons = repos.flatMap((repo) => (repo.reason === null ? [] : [repo.reason]));
  if (repos.length === 0) {
    reasons.push("no target repositories were found");
  }
  return {
    runId,
    mergeable: repos.length > 0 && repos.every((repo) => repo.mergeable),
    status:
      CHECKS_STATUS_PRECEDENCE.find((status) => repos.some((repo) => repo.status === status)) ??
      "unavailable",
    repos,
    checks: repos.flatMap((repo) => repo.checks),
    pendingChecks: repos.flatMap((repo) => repo.pendingChecks),
    failingChecks: repos.flatMap((repo) => repo.failingChecks),
    reason: reasons.length > 0 ? reasons.join("\n") : null,
  };
}

// ============================================================================
// Capabilities
// ============================================================================

export interface PrCapabilities {
  canAdmin: boolean;
}

export interface CheckRepoAdminOptions {
  runner?: PrCommandRunner;
  timeoutMs?: number;
}

export interface CheckRunPrCapabilitiesOptions extends CheckRepoAdminOptions {
  targets: PrTarget[];
}

/**
 * Reports whether the authenticated GitHub user is an admin of the repository at `cwd`.
 * Never throws: any `gh` failure, timeout, or unexpected output means `canAdmin: false`.
 */
export async function checkRepoAdminCapability(
  cwd: string,
  options: CheckRepoAdminOptions = {},
): Promise<PrCapabilities> {
  const { runner = defaultPrCommandRunner, timeoutMs = 10_000 } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("gh repo view timed out")), timeoutMs);
    });
    const args = ["repo", "view", "--json", "viewerPermission"];
    const res = await Promise.race([runner.runGh(args, cwd), timeout]);
    return {
      canAdmin: res.exitCode === 0 && JSON.parse(res.stdout).viewerPermission === "ADMIN",
    };
  } catch {
    return { canAdmin: false };
  } finally {
    clearTimeout(timer);
  }
}

/** True only when there is at least one target and the user is an admin of every target repo. */
export async function checkRunPrCapabilities(
  options: CheckRunPrCapabilitiesOptions,
): Promise<PrCapabilities> {
  const { targets, ...checkOptions } = options;
  const paths = [...new Set(targets.map((target) => target.repo.path))];
  const results = await Promise.all(
    paths.map((path) => checkRepoAdminCapability(path, checkOptions)),
  );
  return { canAdmin: results.length > 0 && results.every((result) => result.canAdmin) };
}
