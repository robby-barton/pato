import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type LoadedContextFile, truncatePromptContext } from "../prompts.ts";
import type { BuilderRoleConfig } from "../schemas.ts";
import type { AdapterRegistry, AgentRunResult } from "./adapters/index.ts";
import { type CommandResult, GitError, runGit } from "./git.ts";

export type SyncStrategy = "rebase" | "merge";

export const DEFAULT_MAX_CONFLICT_ATTEMPTS = 2;
export const DEFAULT_MAX_CONFLICT_STEPS = 20;

export const CONFLICT_RESOLVER_SYSTEM_PROMPT = `You are a focused git conflict resolution engineer. A rebase or merge in the current worktree has stopped because of merge conflicts.

Your job is to resolve ONLY the conflicted files, remove every conflict marker, stage the resolved files, and finish the in-progress git operation:
- Rebase: run \`GIT_EDITOR=true git rebase --continue\`. If that command stops because a later commit conflicts, STOP immediately and finish your session without resolving the new conflict; a fresh session will handle the next step.
- Merge: run \`git commit --no-edit\`.

Rules:
- Preserve the intent of both sides of each conflict while keeping the repository compiling and consistent with the surrounding code.
- Remove all conflict marker lines (\`<<<<<<<\`, \`=======\`, \`>>>>>>>\`) from both the working tree and staged content.
- Stage each resolved file with \`git add\`, and stage it again if you edit it afterwards.
- Do not modify unrelated files.
- Never run \`git push\` and never invoke interactive mergetools or editors.
- Verify with \`git diff --name-only --diff-filter=U\` and \`git status --short\` before finishing.`;

export interface ConflictRunContext {
  runId: string;
  repoAlias: string;
  baseBranch: string;
  featureBranch: string;
  specSummary?: string;
  taskSummaries?: Array<{ id: string; title: string }>;
}

export interface ConflictSnapshot {
  conflictedFiles: string[];
  statusOutput: string;
  diffOutput: string;
}

export interface ConflictMarkerMatch {
  file: string;
  line: number;
  marker: string;
}

export interface ResolveConflictsOptions {
  worktreePath: string;
  strategy: SyncStrategy;
  context: ConflictRunContext;
  roleConfig: Pick<
    BuilderRoleConfig,
    "harness" | "model" | "tools" | "mcp_tools" | "max_turns" | "idle_timeout_sec" | "thinking"
  >;
  adapters: AdapterRegistry;
  logsDir: string;
  maxAttempts?: number;
  maxSteps?: number;
  contextFiles?: LoadedContextFile[];
}

export interface ResolveConflictsResult {
  resolved: boolean;
  resolvedFiles: string[];
  remainingConflictedFiles: string[];
  leftoverMarkers: ConflictMarkerMatch[];
  attemptsUsed: number;
  logPaths: string[];
  error?: string;
}

const CONFLICT_MARKER_RE = /^(<{7}|={7}|>{7})(?:\s|$)/;
const DEFAULT_SNAPSHOT_MAX_DIFF_CHARS = 24_000;
const EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_PREVIOUS_ERROR_CHARS = 8_000;

async function resolveGitPath(worktreePath: string, name: string): Promise<string> {
  const res = await runGit(["rev-parse", "--git-path", name], worktreePath);
  if (res.exitCode !== 0) {
    return resolve(worktreePath, ".git", name);
  }
  const out = res.stdout.trim();
  return out.length > 0 ? resolve(worktreePath, out) : resolve(worktreePath, ".git", name);
}

async function readGitPathText(worktreePath: string, name: string): Promise<string | null> {
  const fullPath = await resolveGitPath(worktreePath, name);
  if (!existsSync(fullPath)) {
    return null;
  }
  try {
    const text = readFileSync(fullPath, "utf-8").trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

/**
 * Returns the sorted, normalized, deduplicated relative paths of all unmerged
 * (conflicted) paths in `worktreePath`.
 */
export async function getConflictedFiles(worktreePath: string): Promise<string[]> {
  // `-z` disables pathname quoting and preserves exact path bytes, so do not
  // trim or rewrite pathname characters here (filenames may contain whitespace
  // or literal backslashes on POSIX).
  const res = await runGit(["diff", "--name-only", "--diff-filter=U", "-z"], worktreePath);
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `git diff --name-only --diff-filter=U failed in "${worktreePath}"${detail ? `: ${detail}` : ""}`,
      res,
    );
  }

  const files = new Set<string>();
  for (const raw of res.stdout.split("\0")) {
    if (raw.length > 0) {
      files.add(raw);
    }
  }
  return [...files].sort();
}

/**
 * Collects the current conflicted file paths, `git status --short` output, and a
 * bounded conflict diff for prompt construction.
 */
export async function collectConflictSnapshot(
  worktreePath: string,
  maxDiffChars = DEFAULT_SNAPSHOT_MAX_DIFF_CHARS,
): Promise<ConflictSnapshot> {
  const [conflictedFiles, statusRes, diffRes] = await Promise.all([
    getConflictedFiles(worktreePath),
    runGit(["status", "--short"], worktreePath),
    runGit(["diff", "--no-color"], worktreePath),
  ]);

  const statusOutput = statusRes.stdout.trimEnd();
  const rawDiff = diffRes.stdout.trimEnd();
  const diffOutput = truncatePromptContext(rawDiff, maxDiffChars, {
    label: "conflict diff",
  }).text;

  return { conflictedFiles, statusOutput, diffOutput };
}

function scanContentForMarkers(content: string, file: string): ConflictMarkerMatch[] {
  const matches: ConflictMarkerMatch[] = [];
  const lines = content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const match = CONFLICT_MARKER_RE.exec(line);
    if (match?.[1]) {
      matches.push({ file, line: index + 1, marker: match[1] });
    }
  }
  return matches;
}

/**
 * True when `file` names a regular file inside `worktreePath` that is reachable
 * without traversing any symlink.
 */
function isRegularFileInWorktree(worktreePath: string, file: string): boolean {
  const root = resolve(worktreePath);
  const relPath = relative(root, resolve(root, file));
  if (relPath === "" || relPath === ".." || relPath.startsWith(`..${sep}`) || isAbsolute(relPath)) {
    return false;
  }

  const parts = relPath.split(sep);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    let stats: Stats;
    try {
      stats = lstatSync(current);
    } catch {
      return false;
    }
    if (index === parts.length - 1) {
      return stats.isFile();
    }
    if (!stats.isDirectory()) {
      return false;
    }
  }
  return false;
}

/**
 * Scans existing files under `worktreePath` for line-start git conflict markers.
 * Missing/deleted files and binary files (containing a NUL byte) are skipped, as
 * is anything other than a regular file: symlinks are never followed.
 * Pathnames are matched exactly as provided.
 */
export function findConflictMarkersInFiles(
  worktreePath: string,
  files: string[],
): ConflictMarkerMatch[] {
  const matches: ConflictMarkerMatch[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    if (file.length === 0 || seen.has(file)) {
      continue;
    }
    seen.add(file);

    if (!isRegularFileInWorktree(worktreePath, file)) {
      continue;
    }

    let buffer: Buffer;
    try {
      buffer = readFileSync(resolve(worktreePath, file));
    } catch {
      continue;
    }
    if (buffer.includes(0)) {
      continue;
    }

    matches.push(...scanContentForMarkers(buffer.toString("utf-8"), file));
  }

  return matches;
}

async function getIndexBlobOid(worktreePath: string, file: string): Promise<string | null> {
  const res = await runGit(["ls-files", "--stage", "-z", "--", file], worktreePath, {
    GIT_LITERAL_PATHSPECS: "1",
  });
  if (res.exitCode !== 0) {
    return null;
  }
  for (const record of res.stdout.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const tabIndex = record.indexOf("\t");
    if (tabIndex < 0) {
      continue;
    }
    const meta = record.slice(0, tabIndex).split(" ");
    const name = record.slice(tabIndex + 1);
    const stage = meta[2];
    const oid = meta[1];
    if (name === file && stage === "0" && oid) {
      return oid;
    }
  }
  return null;
}

async function getCommitBlobOid(
  worktreePath: string,
  rev: string,
  file: string,
): Promise<string | null> {
  const res = await runGit(["ls-tree", "-z", rev, "--", file], worktreePath, {
    GIT_LITERAL_PATHSPECS: "1",
  });
  if (res.exitCode !== 0) {
    return null;
  }
  for (const record of res.stdout.split("\0")) {
    if (record.length === 0) {
      continue;
    }
    const tabIndex = record.indexOf("\t");
    if (tabIndex < 0) {
      continue;
    }
    const meta = record.slice(0, tabIndex).split(" ");
    const name = record.slice(tabIndex + 1);
    const type = meta[1];
    const oid = meta[2];
    if (name === file && type === "blob" && oid) {
      return oid;
    }
  }
  return null;
}

async function scanBlobForMarkers(
  worktreePath: string,
  file: string,
  oid: string,
): Promise<ConflictMarkerMatch[]> {
  const res = await runGit(["cat-file", "blob", oid], worktreePath);
  if (res.exitCode !== 0) {
    return [];
  }
  const content = res.stdout;
  if (content.includes("\0")) {
    return [];
  }
  return scanContentForMarkers(content, file);
}

/**
 * Scans the staged (index stage-0) content of the provided files for conflict
 * markers. This catches agents that stage markers and then clean the working
 * copy without restaging.
 */
async function findConflictMarkersInStagedFiles(
  worktreePath: string,
  files: string[],
): Promise<ConflictMarkerMatch[]> {
  const matches: ConflictMarkerMatch[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (file.length === 0 || seen.has(file)) {
      continue;
    }
    seen.add(file);
    const oid = await getIndexBlobOid(worktreePath, file);
    if (!oid) {
      continue;
    }
    matches.push(...(await scanBlobForMarkers(worktreePath, file, oid)));
  }
  return matches;
}

/**
 * Scans committed blob content at `rev` for the provided files for conflict
 * markers.
 */
async function findConflictMarkersInCommittedFiles(
  worktreePath: string,
  files: string[],
  rev: string,
): Promise<ConflictMarkerMatch[]> {
  const matches: ConflictMarkerMatch[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    if (file.length === 0 || seen.has(file)) {
      continue;
    }
    seen.add(file);
    const oid = await getCommitBlobOid(worktreePath, rev, file);
    if (!oid) {
      continue;
    }
    matches.push(...(await scanBlobForMarkers(worktreePath, file, oid)));
  }
  return matches;
}

async function collectConflictMarkers(
  worktreePath: string,
  files: string[],
  options: { includeWorking?: boolean; includeStaged?: boolean; committedRev?: string } = {},
): Promise<ConflictMarkerMatch[]> {
  const uniqueFiles = [...new Set(files.filter((file) => file.length > 0))].sort();
  const matches: ConflictMarkerMatch[] = [];
  const seen = new Set<string>();
  const add = (found: ConflictMarkerMatch[]) => {
    for (const match of found) {
      const key = `${match.file}\0${match.line}\0${match.marker}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      matches.push(match);
    }
  };

  if (options.includeWorking !== false) {
    add(findConflictMarkersInFiles(worktreePath, uniqueFiles));
  }
  if (options.includeStaged) {
    add(await findConflictMarkersInStagedFiles(worktreePath, uniqueFiles));
  }
  if (options.committedRev) {
    add(await findConflictMarkersInCommittedFiles(worktreePath, uniqueFiles, options.committedRev));
  }
  return matches;
}

async function listGitPaths(
  worktreePath: string,
  args: string[],
  env?: Record<string, string>,
): Promise<string[]> {
  const res = await runGit(args, worktreePath, env);
  if (res.exitCode !== 0) {
    const detail = (res.stderr || res.stdout).trim();
    throw new GitError(
      "GIT_COMMAND_FAILED",
      `git ${args.join(" ")} failed in "${worktreePath}"${detail ? `: ${detail}` : ""}`,
      res,
    );
  }
  return res.stdout.split("\0").filter((path) => path.length > 0);
}

const DIFF_PATHS_ARGS = ["diff", "--name-only", "--no-renames", "--ignore-submodules=dirty", "-z"];

/**
 * Returns paths holding edits that committing the current index (or keeping the
 * already created commit) would silently drop:
 * - resolved files whose working copy differs from the index, or that are untracked;
 * - with `committed`, resolved files staged after the commit was created;
 * - with `baselineDirty`, other tracked files that became dirty since the baseline.
 */
async function findUnstagedChanges(
  worktreePath: string,
  resolvedFiles: string[],
  options: { committed?: boolean; baselineDirty?: Set<string> } = {},
): Promise<string[]> {
  const resolved = new Set(resolvedFiles);
  const changed = new Set<string>();

  for (const path of await listGitPaths(worktreePath, DIFF_PATHS_ARGS)) {
    const newlyDirty = options.baselineDirty !== undefined && !options.baselineDirty.has(path);
    if (resolved.has(path) || newlyDirty) {
      changed.add(path);
    }
  }

  if (options.committed) {
    const staged = await listGitPaths(worktreePath, [...DIFF_PATHS_ARGS, "--cached", "HEAD"]);
    for (const path of staged) {
      if (resolved.has(path)) {
        changed.add(path);
      }
    }
  }

  // Without a pathspec `ls-files --others` would list every untracked file.
  if (resolved.size > 0) {
    const untracked = await listGitPaths(
      worktreePath,
      ["ls-files", "--others", "-z", "--", ...resolved],
      { GIT_LITERAL_PATHSPECS: "1" },
    );
    for (const path of untracked) {
      changed.add(path);
    }
  }

  return [...changed].sort();
}

/**
 * Returns paths whose conflict has already been resolved in the index (with
 * `git add` or `git rm`), as recorded in git's resolve-undo data.
 */
async function getResolvedIndexPaths(worktreePath: string): Promise<string[]> {
  const records = await listGitPaths(worktreePath, ["ls-files", "--resolve-undo", "-z"]);
  return records.map((record) => record.slice(record.indexOf("\t") + 1));
}

/**
 * Returns true when a rebase (`rebase-merge`/`rebase-apply`) or merge
 * (`MERGE_HEAD`) is currently in progress in the worktree.
 */
export async function isGitOperationInProgress(
  worktreePath: string,
  strategy: SyncStrategy,
): Promise<boolean> {
  const markers = strategy === "rebase" ? ["rebase-merge", "rebase-apply"] : ["MERGE_HEAD"];
  for (const marker of markers) {
    const markerPath = await resolveGitPath(worktreePath, marker);
    if (existsSync(markerPath)) {
      return true;
    }
  }
  return false;
}

function createDiffFence(text: string): string {
  let maxBacktickRun = 0;
  for (const match of text.matchAll(/`+/g)) {
    maxBacktickRun = Math.max(maxBacktickRun, match[0].length);
  }
  return "`".repeat(Math.max(3, maxBacktickRun + 1));
}

function formatContextFilesSection(contextFiles: LoadedContextFile[]): string {
  if (contextFiles.length === 0) {
    return "";
  }
  const parts = contextFiles.map((file) => `### ${file.path}\n\n${file.content}`);
  return `## Repository Context Files\n\n${parts.join("\n\n")}`;
}

export interface BuildConflictResolverPromptOptions {
  strategy: SyncStrategy;
  context: ConflictRunContext;
  snapshot: ConflictSnapshot;
  attempt: number;
  previousError?: string;
  contextFiles?: LoadedContextFile[];
}

/**
 * Builds the focused user prompt for the conflict-resolution agent.
 */
export function buildConflictResolverPrompt(options: BuildConflictResolverPromptOptions): string {
  const { strategy, context, snapshot, attempt, previousError } = options;
  const sections: string[] = [
    `# Resolve Git ${strategy === "rebase" ? "Rebase" : "Merge"} Conflicts (Attempt ${attempt})`,
  ];

  const metadataLines = [
    `- \`run_id\`: "${context.runId}"`,
    `- \`repo_alias\`: "${context.repoAlias}"`,
    `- \`base_branch\`: "${context.baseBranch}"`,
    `- \`feature_branch\`: "${context.featureBranch}"`,
    `- \`strategy\`: "${strategy}"`,
  ];
  sections.push(`## Run Metadata\n\n${metadataLines.join("\n")}`);

  const specSummary = context.specSummary?.trim();
  if (specSummary) {
    sections.push(`## Specification Summary\n\n${specSummary}`);
  }

  if (context.taskSummaries && context.taskSummaries.length > 0) {
    const taskLines = context.taskSummaries.map((task) => `- \`${task.id}\`: ${task.title}`);
    sections.push(`## Task Intent\n\n${taskLines.join("\n")}`);
  }

  const conflictedList =
    snapshot.conflictedFiles.length > 0
      ? snapshot.conflictedFiles.map((file) => `- \`${file}\``).join("\n")
      : "(no unmerged paths detected)";
  sections.push(`## Conflicted Files\n\n${conflictedList}`);

  const statusOutput = snapshot.statusOutput.trim();
  sections.push(
    `## Git Status (\`git status --short\`)\n\n\`\`\`\n${statusOutput.length > 0 ? statusOutput : "(clean)"}\n\`\`\``,
  );

  const diffOutput = snapshot.diffOutput.trim();
  const diffFence = createDiffFence(diffOutput);
  sections.push(
    `## Conflict Diff\n\n${diffFence}diff\n${diffOutput.length > 0 ? diffOutput : "(no diff available)"}\n${diffFence}`,
  );

  const contextSection = formatContextFilesSection(options.contextFiles ?? []);
  if (contextSection) {
    sections.push(contextSection);
  }

  const previous = previousError?.trim();
  if (previous) {
    const renderedPrevious = truncatePromptContext(previous, MAX_PREVIOUS_ERROR_CHARS, {
      label: "previous conflict-resolution failure",
    }).text;
    sections.push(
      `## Previous Attempt Failure Feedback\n\nFix the following problem from the previous attempt:\n\n\`\`\`\n${renderedPrevious}\n\`\`\``,
    );
  }

  sections.push(
    [
      "## Instructions",
      "",
      "- Resolve only the conflicts shown above. Do not modify unrelated files.",
      "- Remove every conflict marker (`<<<<<<<`, `=======`, `>>>>>>>`) from all resolved files.",
      "- Stage each resolved file with `git add`. If you edit a file after staging it, stage it again.",
      strategy === "rebase"
        ? "- Complete the in-progress rebase with `GIT_EDITOR=true git rebase --continue`. If that command stops on a conflict in a later commit, stop immediately and report it without resolving that later conflict."
        : "- Complete the in-progress merge with `git commit --no-edit`.",
      "- Do not run `git push` or invoke interactive mergetools.",
      "- Before finishing, verify that `git diff --name-only --diff-filter=U` is empty and no conflict markers remain in either the working tree or the staged content.",
    ].join("\n"),
  );

  return sections.join("\n\n");
}

function sanitizeRepoAlias(alias: string): string {
  const sanitized = alias
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return sanitized.length > 0 ? sanitized : "repo";
}

function describeConflictMarkers(markers: ConflictMarkerMatch[]): string {
  return markers.map((match) => `${match.file}:${match.line} (${match.marker})`).join(", ");
}

function describeAgentFailure(
  result: AgentRunResult,
  conflictedFiles: string[],
  markers: ConflictMarkerMatch[],
  idleTimeoutSec: number,
): string {
  const parts: string[] = [];
  if (result.timedOut) {
    parts.push(`Agent timed out after ${idleTimeoutSec}s.`);
  } else if (result.exitCode !== 0) {
    parts.push(`Agent exited with code ${result.exitCode}.`);
  }
  if (conflictedFiles.length > 0) {
    parts.push(
      `Unmerged index entries remain in: ${conflictedFiles.join(", ")}. Resolve each conflict and stage the files with \`git add\`.`,
    );
  }
  if (markers.length > 0) {
    parts.push(
      `Conflict markers remain at: ${describeConflictMarkers(markers)} (working tree or staged content). Remove every \`<<<<<<<\`, \`=======\`, and \`>>>>>>>\` marker line and restage the files.`,
    );
  }
  const rawOutput = result.rawOutput.trim();
  if (rawOutput.length > 0) {
    const output = truncatePromptContext(rawOutput, 1_000, { label: "agent output" }).text;
    parts.push(`Agent output:\n${output}`);
  }
  return parts.join(" ");
}

function writeFallbackLog(logPath: string, payload: Record<string, unknown>): void {
  if (existsSync(logPath)) {
    return;
  }
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(
      logPath,
      `${JSON.stringify({ type: "pato_conflict_resolver", timestamp: new Date().toISOString(), ...payload })}\n`,
      "utf-8",
    );
  } catch {
    // Logging must never mask the conflict-resolution outcome.
  }
}

interface OperationState {
  inProgress: boolean;
  headSha: string;
  rebaseHeadName?: string;
  rebaseHeadSha?: string;
  /** Commit the rebase replays onto, and the tip it started from. */
  rebaseOnto?: string;
  rebaseOrigHead?: string;
  pendingCommitShas?: string[];
  branchSha?: string | null;
  remainingSteps?: number;
  mergeHeadSha?: string;
}

async function normalizeCommitShas(worktreePath: string, shas: string[]): Promise<string[]> {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const sha of shas) {
    const trimmed = sha.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const res = await runGit(
      ["rev-parse", "--verify", "--quiet", `${trimmed}^{commit}`],
      worktreePath,
    );
    if (res.exitCode !== 0) {
      continue;
    }
    const oid = res.stdout.trim();
    if (oid.length === 0 || seen.has(oid)) {
      continue;
    }
    seen.add(oid);
    normalized.push(oid);
  }
  return normalized;
}

/**
 * Returns the ordered list of original commits still pending in the current
 * rebase (the currently stopped commit first, followed by the remaining
 * commits). Handles both the merge and apply rebase backends.
 */
async function getPendingRebaseCommits(worktreePath: string): Promise<string[]> {
  const rawCommits: string[] = [];
  const rebaseMergeDir = await resolveGitPath(worktreePath, "rebase-merge");
  const rebaseApplyDir = await resolveGitPath(worktreePath, "rebase-apply");

  if (existsSync(rebaseMergeDir)) {
    const rebaseHeadRes = await runGit(
      ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"],
      worktreePath,
    );
    if (rebaseHeadRes.exitCode === 0) {
      const sha = rebaseHeadRes.stdout.trim();
      if (sha.length > 0) {
        rawCommits.push(sha);
      }
    }

    const todoText = await readGitPathText(worktreePath, "rebase-merge/git-rebase-todo");
    if (todoText !== null) {
      for (const line of todoText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length === 0 || trimmed.startsWith("#")) {
          continue;
        }
        const match = /^(?:pick|p|reword|r|edit|e|squash|s|fixup|f)\s+([0-9a-fA-F]{4,64})\b/.exec(
          trimmed,
        );
        if (match?.[1]) {
          rawCommits.push(match[1]);
        }
      }
    }

    return normalizeCommitShas(worktreePath, rawCommits);
  }

  if (existsSync(rebaseApplyDir)) {
    const nextText = await readGitPathText(worktreePath, "rebase-apply/next");
    const lastText = await readGitPathText(worktreePath, "rebase-apply/last");
    const next = nextText !== null ? Number.parseInt(nextText, 10) : Number.NaN;
    const last = lastText !== null ? Number.parseInt(lastText, 10) : Number.NaN;
    if (Number.isFinite(next) && Number.isFinite(last) && next >= 1 && last >= next) {
      for (let index = next; index <= last; index++) {
        const patchPath = join(rebaseApplyDir, String(index).padStart(4, "0"));
        if (!existsSync(patchPath)) {
          continue;
        }
        try {
          const content = readFileSync(patchPath, "utf-8");
          const firstLine = content.split(/\r?\n/, 1)[0] ?? "";
          const match = /^From ([0-9a-fA-F]{40,64})\b/.exec(firstLine);
          if (match?.[1]) {
            rawCommits.push(match[1]);
          }
        } catch {
          // Ignore unreadable patch files; fallback below covers empty results.
        }
      }
    }

    if (rawCommits.length === 0) {
      // Apply-backend fallback: derive the remaining commits from the original
      // rebase head when patch files cannot be parsed.
      const rebaseHeadRes = await runGit(
        ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"],
        worktreePath,
      );
      const rebaseHead = rebaseHeadRes.exitCode === 0 ? rebaseHeadRes.stdout.trim() : "";
      const currentCommit =
        rebaseHead.length > 0
          ? rebaseHead
          : ((await readGitPathText(worktreePath, "rebase-apply/original-commit")) ?? "");
      const origHead = await readGitPathText(worktreePath, "rebase-apply/orig-head");
      if (currentCommit.length > 0) {
        rawCommits.push(currentCommit);
        if (origHead !== null && origHead.length > 0 && origHead !== currentCommit) {
          const res = await runGit(
            ["rev-list", "--reverse", `${currentCommit}..${origHead}`],
            worktreePath,
          );
          if (res.exitCode === 0) {
            for (const sha of res.stdout.split(/\r?\n/)) {
              const trimmed = sha.trim();
              if (trimmed.length > 0) {
                rawCommits.push(trimmed);
              }
            }
          }
        }
      }
    }

    return normalizeCommitShas(worktreePath, rawCommits);
  }

  return [];
}

async function captureOperationState(
  worktreePath: string,
  strategy: SyncStrategy,
): Promise<OperationState> {
  const inProgress = await isGitOperationInProgress(worktreePath, strategy);
  const headRes = await runGit(["rev-parse", "HEAD"], worktreePath);
  const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() : "";

  if (strategy === "merge") {
    let mergeHeadSha: string | undefined;
    if (inProgress) {
      const mergeHeadRes = await runGit(
        ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
        worktreePath,
      );
      if (mergeHeadRes.exitCode === 0) {
        mergeHeadSha = mergeHeadRes.stdout.trim();
      }
    }
    return {
      inProgress,
      headSha,
      ...(mergeHeadSha !== undefined ? { mergeHeadSha } : {}),
    };
  }

  const readRebaseState = async (name: string): Promise<string | undefined> =>
    (await readGitPathText(worktreePath, `rebase-merge/${name}`)) ??
    (await readGitPathText(worktreePath, `rebase-apply/${name}`)) ??
    undefined;

  // A rebase started from a detached HEAD records the literal "detached HEAD".
  const headName = await readRebaseState("head-name");
  const rebaseHeadName = headName?.startsWith("refs/") ? headName : undefined;
  const rebaseOnto = await readRebaseState("onto");
  const rebaseOrigHead = await readRebaseState("orig-head");
  const rebaseHeadRes = await runGit(
    ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"],
    worktreePath,
  );
  const rebaseHeadSha = rebaseHeadRes.exitCode === 0 ? rebaseHeadRes.stdout.trim() : undefined;
  const pendingCommitShas = await getPendingRebaseCommits(worktreePath);

  let branchSha: string | null = null;
  let branchFromHeadName = false;
  if (rebaseHeadName) {
    const branchRes = await runGit(
      ["rev-parse", "--verify", "--quiet", rebaseHeadName],
      worktreePath,
    );
    if (branchRes.exitCode === 0) {
      branchSha = branchRes.stdout.trim();
      branchFromHeadName = true;
    }
  }
  if (!branchFromHeadName) {
    // Outside a rebase (or for unusual detached states), fall back to HEAD.
    branchSha = headSha.length > 0 ? headSha : null;
  }

  let remainingSteps: number | undefined;
  const msgnumText = await readGitPathText(worktreePath, "rebase-merge/msgnum");
  const endText = await readGitPathText(worktreePath, "rebase-merge/end");
  if (msgnumText !== null && endText !== null) {
    const msgnum = Number.parseInt(msgnumText, 10);
    const end = Number.parseInt(endText, 10);
    if (Number.isFinite(msgnum) && Number.isFinite(end) && msgnum >= 1 && end >= msgnum) {
      remainingSteps = end - msgnum + 1;
    }
  } else {
    const nextText = await readGitPathText(worktreePath, "rebase-apply/next");
    const lastText = await readGitPathText(worktreePath, "rebase-apply/last");
    if (nextText !== null && lastText !== null) {
      const next = Number.parseInt(nextText, 10);
      const last = Number.parseInt(lastText, 10);
      if (Number.isFinite(next) && Number.isFinite(last) && next >= 1 && last >= next) {
        remainingSteps = last - next + 1;
      }
    }
  }

  return {
    inProgress,
    headSha,
    ...(rebaseHeadName !== undefined ? { rebaseHeadName } : {}),
    ...(rebaseOnto !== undefined ? { rebaseOnto } : {}),
    ...(rebaseOrigHead !== undefined ? { rebaseOrigHead } : {}),
    ...(rebaseHeadSha !== undefined && rebaseHeadSha.length > 0 ? { rebaseHeadSha } : {}),
    ...(pendingCommitShas.length > 0 ? { pendingCommitShas } : {}),
    ...(branchSha !== null ? { branchSha } : {}),
    ...(remainingSteps !== undefined ? { remainingSteps } : {}),
  };
}

async function getCommitShasInRange(
  worktreePath: string,
  fromSha: string,
  toSha: string,
  options: { firstParent?: boolean } = {},
): Promise<string[]> {
  if (!fromSha || !toSha || fromSha === toSha) {
    return [];
  }
  const res = await runGit(
    [
      "rev-list",
      "--reverse",
      ...(options.firstParent ? ["--first-parent"] : []),
      `${fromSha}..${toSha}`,
    ],
    worktreePath,
  );
  if (res.exitCode !== 0) {
    return [];
  }
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

async function getCommitChangedFiles(worktreePath: string, commitSha: string): Promise<string[]> {
  const res = await runGit(
    ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", commitSha],
    worktreePath,
  );
  if (res.exitCode !== 0) {
    return [];
  }
  return res.stdout.split("\0").filter((file) => file.length > 0);
}

async function getTreeDiffChangedFiles(
  worktreePath: string,
  fromTree: string,
  toTree: string,
): Promise<string[]> {
  const res = await runGit(
    ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", fromTree, toTree],
    worktreePath,
  );
  if (res.exitCode !== 0) {
    return [];
  }
  return res.stdout.split("\0").filter((file) => file.length > 0);
}

async function getCommitTreeOid(worktreePath: string, commitSha: string): Promise<string> {
  const res = await runGit(
    ["rev-parse", "--verify", "--quiet", `${commitSha}^{tree}`],
    worktreePath,
  );
  return res.exitCode === 0 ? res.stdout.trim() : "";
}

/** Identity that a rebase preserves even when it rewrites a commit's content. */
async function getCommitIdentity(worktreePath: string, commitSha: string): Promise<string> {
  const res = await runGit(
    ["log", "-1", "--date=raw", "--format=%an%x00%ae%x00%ad%x00%B", commitSha],
    worktreePath,
  );
  return res.exitCode === 0 ? res.stdout.trim() : "";
}

/** An original pending commit, the commit the rebase produced for it, or both. */
interface ProcessedCommit {
  /** Absent for commits that do not correspond to any original commit. */
  origSha?: string;
  /** Absent for commits dropped by the rebase (e.g. resolved to empty). */
  newSha?: string;
}

/**
 * Aligns the commits produced by a rebase with the original pending commits.
 * Any original commit may have been dropped, so produced commits are matched by
 * preserved identity (falling back to touched files) rather than by position.
 */
async function alignProcessedCommits(
  worktreePath: string,
  pending: string[],
  newCommits: string[],
): Promise<ProcessedCommit[]> {
  const identities = await Promise.all(pending.map((sha) => getCommitIdentity(worktreePath, sha)));
  const entries: ProcessedCommit[] = [];
  let cursor = 0;

  for (const newSha of newCommits) {
    const identity = await getCommitIdentity(worktreePath, newSha);
    const changed = new Set(await getCommitChangedFiles(worktreePath, newSha));
    const touchesSameFiles = async (index: number): Promise<boolean> =>
      (await getCommitChangedFiles(worktreePath, pending[index]!)).some((file) =>
        changed.has(file),
      );

    const remaining = pending.map((_, index) => index).slice(cursor);
    const sameIdentity = remaining.filter((index) => identities[index] === identity);
    let match: number | undefined;
    for (const index of sameIdentity.length > 0 ? sameIdentity : remaining) {
      if (await touchesSameFiles(index)) {
        match = index;
        break;
      }
    }
    // Renames can leave no file in common with an identical commit.
    match ??= sameIdentity[0];

    if (match === undefined) {
      entries.push({ newSha });
      continue;
    }
    for (const origSha of pending.slice(cursor, match)) {
      entries.push({ origSha });
    }
    entries.push({ origSha: pending[match]!, newSha });
    cursor = match + 1;
  }

  for (const origSha of pending.slice(cursor)) {
    entries.push({ origSha });
  }
  return entries;
}

type ReplayResult =
  | { status: "clean"; tree: string }
  | { status: "conflict"; conflictedFiles: string[] }
  | { status: "error"; message: string };

function describeGitResult(res: CommandResult): string {
  return `exit ${res.exitCode}: ${(res.stderr || res.stdout).trim()}`;
}

/** Creates a dangling commit used only to give `merge-tree` a chosen merge base. */
async function createReplayCommit(
  worktreePath: string,
  tree: string,
  parent?: string,
): Promise<CommandResult> {
  return await runGit(
    ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "pato replay"],
    worktreePath,
    {
      GIT_AUTHOR_NAME: "pato",
      GIT_AUTHOR_EMAIL: "pato@localhost",
      GIT_COMMITTER_NAME: "pato",
      GIT_COMMITTER_EMAIL: "pato@localhost",
    },
  );
}

/**
 * 3-way merge of trees with `git merge-tree --write-tree` (Git 2.38+). The base
 * is imposed through synthetic commits because `--merge-base` needs Git 2.40.
 */
async function replayWithMergeTree(
  worktreePath: string,
  baseTree: string,
  oursTree: string,
  theirsTree: string,
): Promise<ReplayResult> {
  const base = await createReplayCommit(worktreePath, baseTree);
  if (base.exitCode !== 0) {
    return { status: "error", message: describeGitResult(base) };
  }
  const sides: string[] = [];
  for (const tree of [oursTree, theirsTree]) {
    const side = await createReplayCommit(worktreePath, tree, base.stdout.trim());
    if (side.exitCode !== 0) {
      return { status: "error", message: describeGitResult(side) };
    }
    sides.push(side.stdout.trim());
  }

  const res = await runGit(
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ...sides],
    worktreePath,
  );
  const [tree = "", ...rest] = res.stdout.split("\0");
  if (res.exitCode === 0 && tree.trim().length > 0) {
    return { status: "clean", tree: tree.trim() };
  }
  if (res.exitCode === 1 && tree.trim().length > 0) {
    return { status: "conflict", conflictedFiles: rest.filter((file) => file.length > 0) };
  }
  return { status: "error", message: describeGitResult(res) };
}

async function writeBlobToFile(worktreePath: string, oid: string, path: string): Promise<boolean> {
  const proc = Bun.spawn(["git", "cat-file", "blob", oid], {
    cwd: worktreePath,
    stdout: "pipe",
    stderr: "ignore",
  });
  const [content, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    proc.exited,
  ]);
  writeFileSync(path, new Uint8Array(content));
  return exitCode === 0;
}

/**
 * Fallback for Git without `merge-tree --write-tree`: a 3-way merge in a
 * temporary index plus `git merge-file`. It does not detect renames, so it may
 * report a conflict that a full merge would not.
 */
async function replayWithTemporaryIndex(
  worktreePath: string,
  baseTree: string,
  oursTree: string,
  theirsTree: string,
): Promise<ReplayResult> {
  const tempDir = mkdtempSync(join(tmpdir(), "pato-replay-"));
  const env = { GIT_INDEX_FILE: join(tempDir, "index") };
  try {
    const read = await runGit(
      ["read-tree", "-i", "-m", "--aggressive", baseTree, oursTree, theirsTree],
      worktreePath,
      env,
    );
    if (read.exitCode !== 0) {
      return { status: "error", message: describeGitResult(read) };
    }

    const unmerged = new Map<string, Array<{ mode: string; oid: string } | undefined>>();
    for (const record of await listGitPaths(worktreePath, ["ls-files", "-u", "-z"], env)) {
      const tabIndex = record.indexOf("\t");
      const [mode = "", oid = "", stage = ""] = record.slice(0, tabIndex).split(" ");
      const path = record.slice(tabIndex + 1);
      const stages = unmerged.get(path) ?? [];
      stages[Number(stage) - 1] = { mode, oid };
      unmerged.set(path, stages);
    }

    const conflictedFiles: string[] = [];
    for (const [path, [base, ours, theirs]] of unmerged) {
      const stages = [base, ours, theirs];
      if (!base || !ours || !theirs || !stages.every((entry) => entry?.mode.startsWith("100"))) {
        conflictedFiles.push(path);
        continue;
      }
      const [baseFile, oursFile, theirsFile] = ["base", "ours", "theirs"].map((name) =>
        join(tempDir, name),
      ) as [string, string, string];
      const written = [
        await writeBlobToFile(worktreePath, base.oid, baseFile),
        await writeBlobToFile(worktreePath, ours.oid, oursFile),
        await writeBlobToFile(worktreePath, theirs.oid, theirsFile),
      ];
      if (written.includes(false)) {
        return { status: "error", message: `unable to read the blobs of "${path}"` };
      }
      // Non-zero means overlapping hunks, or binary content changed on both sides.
      const merged = await runGit(
        ["merge-file", "-q", oursFile, baseFile, theirsFile],
        worktreePath,
      );
      if (merged.exitCode !== 0) {
        conflictedFiles.push(path);
        continue;
      }
      const hashed = await runGit(["hash-object", "-w", "--no-filters", oursFile], worktreePath);
      const mode = ours.mode === base.mode ? theirs.mode : ours.mode;
      const updated = await runGit(
        ["update-index", "--add", "--cacheinfo", `${mode},${hashed.stdout.trim()},${path}`],
        worktreePath,
        env,
      );
      if (hashed.exitCode !== 0 || updated.exitCode !== 0) {
        return { status: "error", message: describeGitResult(updated) };
      }
    }
    if (conflictedFiles.length > 0) {
      return { status: "conflict", conflictedFiles };
    }

    const written = await runGit(["write-tree"], worktreePath, env);
    return written.exitCode === 0
      ? { status: "clean", tree: written.stdout.trim() }
      : { status: "error", message: describeGitResult(written) };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Replays `origSha` (relative to its original parent) onto `currentParent`,
 * keeping failures to replay distinct from detected conflicts.
 */
async function replayCommit(
  worktreePath: string,
  origSha: string,
  currentParent: string,
): Promise<ReplayResult> {
  const baseTree = (await getCommitTreeOid(worktreePath, `${origSha}^`)) || EMPTY_TREE_OID;
  const oursTree = await getCommitTreeOid(worktreePath, currentParent);
  const theirsTree = await getCommitTreeOid(worktreePath, origSha);
  if (!oursTree || !theirsTree) {
    return { status: "error", message: "unable to resolve the commits to replay" };
  }

  const primary = await replayWithMergeTree(worktreePath, baseTree, oursTree, theirsTree);
  if (primary.status !== "error") {
    return primary;
  }
  const fallback = await replayWithTemporaryIndex(worktreePath, baseTree, oursTree, theirsTree);
  if (fallback.status !== "error") {
    return fallback;
  }
  return {
    status: "error",
    message: `merge-tree failed (${primary.message}); fallback failed (${fallback.message})`,
  };
}

interface RebaseProgressAnalysis {
  /** Number of conflicted stops consumed by the rebase progress. */
  consumedSteps: number;
  /** Files whose content was rewritten by a resolved conflict in a hidden commit. */
  resolvedFiles: string[];
  /** Set when a commit could not be replayed, so the progress is unverified. */
  error?: string;
}

/**
 * Determines how many conflicted stops the rebase went through since
 * `preState`. The currently stopped commit is always one. Every other processed
 * commit is replayed against its rebase parent; a conflict (or a produced tree
 * that differs from the clean merge result) means it was also a stop, whether or
 * not the rebase ultimately kept a commit for it.
 */
async function analyzeRebaseProgress(
  worktreePath: string,
  preState: OperationState,
  postState: OperationState,
): Promise<RebaseProgressAnalysis> {
  const newCommits = await getCommitShasInRange(worktreePath, preState.headSha, postState.headSha);
  const prePending = preState.pendingCommitShas ?? [];
  let processedPending = prePending;
  const nextPending = postState.inProgress ? postState.pendingCommitShas?.[0] : undefined;
  if (nextPending) {
    const nextIndex = prePending.indexOf(nextPending);
    if (nextIndex >= 0) {
      processedPending = prePending.slice(0, nextIndex);
    }
  }

  const stoppedSha = preState.rebaseHeadSha ?? prePending[0];
  const resolvedFiles = new Set<string>();
  let consumedSteps = 1;
  let currentParent = preState.headSha;

  for (const { origSha, newSha } of await alignProcessedCommits(
    worktreePath,
    processedPending,
    newCommits,
  )) {
    let files: string[] | null = null;
    if (!origSha) {
      files = newSha ? await getCommitChangedFiles(worktreePath, newSha) : null;
    } else if (origSha !== stoppedSha) {
      const replay = await replayCommit(worktreePath, origSha, currentParent);
      if (replay.status === "error") {
        return {
          consumedSteps,
          resolvedFiles: [...resolvedFiles].sort(),
          error: `Unable to verify how commit ${origSha} was replayed: ${replay.message}`,
        };
      }
      if (replay.status === "conflict") {
        files =
          replay.conflictedFiles.length > 0
            ? replay.conflictedFiles
            : await getCommitChangedFiles(worktreePath, origSha);
      } else if (newSha) {
        const newTree = await getCommitTreeOid(worktreePath, newSha);
        if (replay.tree !== newTree) {
          files = await getTreeDiffChangedFiles(worktreePath, replay.tree, newTree);
        }
      }
    }

    if (files) {
      consumedSteps += 1;
      for (const file of files) {
        resolvedFiles.add(file);
      }
    }
    currentParent = newSha ?? currentParent;
  }

  return { consumedSteps, resolvedFiles: [...resolvedFiles].sort() };
}

function dedupeConflictMarkers(markers: ConflictMarkerMatch[]): ConflictMarkerMatch[] {
  const seen = new Set<string>();
  const result: ConflictMarkerMatch[] = [];
  for (const marker of markers) {
    const key = `${marker.file}\0${marker.line}\0${marker.marker}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(marker);
  }
  return result;
}

/**
 * Scans every commit produced in `fromSha..toSha` (inclusive of `toSha`) for
 * conflict markers in `files`. This catches markers committed during an earlier
 * rebase step that a later commit later overwrote with clean content. Merges
 * pass `firstParent` so the incoming branch's own history is not scanned.
 */
async function findConflictMarkersInCommitRange(
  worktreePath: string,
  files: string[],
  fromSha: string,
  toSha: string,
  options: { firstParent?: boolean } = {},
): Promise<ConflictMarkerMatch[]> {
  if (!fromSha || !toSha || fromSha === toSha) {
    return [];
  }
  const commits = await getCommitShasInRange(worktreePath, fromSha, toSha, options);
  const matches: ConflictMarkerMatch[] = [];
  for (const commit of commits) {
    matches.push(...(await findConflictMarkersInCommittedFiles(worktreePath, files, commit)));
  }
  return dedupeConflictMarkers(matches);
}

/**
 * True when an in-progress rebase moved on to a later stop. A commit created
 * without `rebase --continue` changes HEAD but not the rebase position.
 */
function hasAdvancedToLaterStop(pre: OperationState, post: OperationState): boolean {
  return pre.inProgress && post.inProgress && post.remainingSteps !== pre.remainingSteps;
}

interface CompletionCheck {
  completed: boolean;
  error?: string;
}

/**
 * Verifies that the intended git operation actually completed and was not
 * silently aborted.
 */
async function verifyOperationCompleted(
  worktreePath: string,
  strategy: SyncStrategy,
  pre: OperationState,
): Promise<CompletionCheck> {
  if (await isGitOperationInProgress(worktreePath, strategy)) {
    return {
      completed: false,
      error: `The git ${strategy} operation is still in progress.`,
    };
  }

  const headRes = await runGit(["rev-parse", "HEAD"], worktreePath);
  const postHead = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
  if (!postHead) {
    return {
      completed: false,
      error: `Unable to resolve HEAD after the git ${strategy} operation; it may have been aborted.`,
    };
  }

  if (strategy === "merge") {
    if (pre.headSha && postHead === pre.headSha) {
      return {
        completed: false,
        error:
          "The git merge operation is no longer in progress but HEAD did not advance; it may have been aborted.",
      };
    }
    if (pre.mergeHeadSha) {
      const secondParentRes = await runGit(
        ["rev-parse", "--verify", "--quiet", `${postHead}^2`],
        worktreePath,
      );
      if (secondParentRes.exitCode !== 0 || secondParentRes.stdout.trim() !== pre.mergeHeadSha) {
        return {
          completed: false,
          error:
            "The git merge operation is no longer in progress but the resulting commit is not a merge of the expected branch; it may have been aborted.",
        };
      }
    }
    return { completed: true };
  }

  let postBranchSha: string | null = null;
  if (pre.rebaseHeadName) {
    const branchRes = await runGit(
      ["rev-parse", "--verify", "--quiet", pre.rebaseHeadName],
      worktreePath,
    );
    if (branchRes.exitCode !== 0) {
      return {
        completed: false,
        error: `The git rebase operation is no longer in progress but \`${pre.rebaseHeadName}\` could not be resolved; it may have been aborted.`,
      };
    }
    postBranchSha = branchRes.stdout.trim();
    if (pre.branchSha && postBranchSha === pre.branchSha) {
      return {
        completed: false,
        error: `The git rebase operation is no longer in progress but \`${pre.rebaseHeadName}\` was not updated; it may have been aborted.`,
      };
    }
    if (postHead !== postBranchSha) {
      return {
        completed: false,
        error: `The git rebase operation is no longer in progress but HEAD does not match \`${pre.rebaseHeadName}\`; it may have been aborted.`,
      };
    }
  }

  if (pre.rebaseOnto && pre.rebaseOrigHead) {
    // HEAD may legitimately not move (a resolution can leave the commit empty),
    // so require it to sit on the new base rather than back on the original tip.
    const ontoRes = await runGit(
      ["merge-base", "--is-ancestor", pre.rebaseOnto, postHead],
      worktreePath,
    );
    if (postHead === pre.rebaseOrigHead || ontoRes.exitCode !== 0) {
      return {
        completed: false,
        error:
          "The git rebase operation is no longer in progress but HEAD was not rebased onto the target; it may have been aborted.",
      };
    }
  } else if (pre.headSha && postHead === pre.headSha) {
    return {
      completed: false,
      error:
        "The git rebase operation is no longer in progress but HEAD did not advance; it may have been aborted.",
    };
  }

  return { completed: true };
}

/**
 * Resolves in-progress rebase/merge conflicts using a bounded Pi agent session.
 * Never aborts git state on failure: rollback/abort ownership belongs to the caller.
 */
export async function resolveConflictsWithAgent(
  options: ResolveConflictsOptions,
): Promise<ResolveConflictsResult> {
  const { worktreePath, strategy, context, roleConfig, adapters, logsDir, contextFiles } = options;

  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_CONFLICT_ATTEMPTS;
  const maxSteps = options.maxSteps ?? DEFAULT_MAX_CONFLICT_STEPS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be an integer >= 1, received ${maxAttempts}`);
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error(`maxSteps must be an integer >= 1, received ${maxSteps}`);
  }

  mkdirSync(logsDir, { recursive: true });
  const adapter = adapters.get(roleConfig.harness);
  const alias = sanitizeRepoAlias(context.repoAlias);

  const allConflictedFiles = new Set<string>();
  const clearedFiles = new Set<string>();
  const logPaths: string[] = [];
  let attemptsUsed = 0;
  let lastConflictedFiles: string[] = [];
  let lastMarkers: ConflictMarkerMatch[] = [];

  const rangeStartHeadRes = await runGit(
    ["rev-parse", "--verify", "--quiet", "HEAD"],
    worktreePath,
  );
  const rangeStartHead = rangeStartHeadRes.exitCode === 0 ? rangeStartHeadRes.stdout.trim() : "";

  const scanState = async (): Promise<{
    conflictedFiles: string[];
    markers: ConflictMarkerMatch[];
  }> => {
    const conflictedFiles = await getConflictedFiles(worktreePath);
    // A later stop may already be staged (or removed) by the time it is first
    // seen, so also track paths recorded as resolved in the index.
    const resolvedPaths = (await isGitOperationInProgress(worktreePath, strategy))
      ? await getResolvedIndexPaths(worktreePath)
      : [];
    for (const file of [...conflictedFiles, ...resolvedPaths]) {
      allConflictedFiles.add(file);
    }
    const markers = await collectConflictMarkers(worktreePath, [...allConflictedFiles], {
      includeWorking: true,
      includeStaged: true,
    });
    lastConflictedFiles = conflictedFiles;
    lastMarkers = markers;
    return { conflictedFiles, markers };
  };

  const recordClearedFiles = (
    conflictedFiles: string[],
    markers: ConflictMarkerMatch[],
    unstagedFiles: string[] = [],
  ): void => {
    const unresolved = new Set<string>([...conflictedFiles, ...unstagedFiles]);
    for (const marker of markers) {
      unresolved.add(marker.file);
    }
    for (const file of allConflictedFiles) {
      if (unresolved.has(file)) {
        clearedFiles.delete(file);
      } else {
        clearedFiles.add(file);
      }
    }
  };

  const successResult = (): ResolveConflictsResult => ({
    resolved: true,
    resolvedFiles: [...allConflictedFiles].sort(),
    remainingConflictedFiles: [],
    leftoverMarkers: [],
    attemptsUsed,
    logPaths,
  });

  const failureResult = (error: string): ResolveConflictsResult => ({
    resolved: false,
    resolvedFiles: [...clearedFiles].sort(),
    remainingConflictedFiles: [...lastConflictedFiles],
    leftoverMarkers: [...lastMarkers],
    attemptsUsed,
    logPaths,
    error,
  });

  const committedMarkersFor = async (toSha: string): Promise<ConflictMarkerMatch[]> => {
    if (!rangeStartHead || !toSha || rangeStartHead === toSha) {
      return [];
    }
    return await findConflictMarkersInCommitRange(
      worktreePath,
      [...allConflictedFiles],
      rangeStartHead,
      toSha,
      { firstParent: strategy === "merge" },
    );
  };

  const failOnCommittedMarkers = (
    committedMarkers: ConflictMarkerMatch[],
    conflictedFiles: string[],
  ): ResolveConflictsResult => {
    lastConflictedFiles = conflictedFiles;
    lastMarkers = dedupeConflictMarkers([...lastMarkers, ...committedMarkers]);
    recordClearedFiles(conflictedFiles, lastMarkers);
    return failureResult(
      `Conflict resolution left conflict markers in committed content at: ${describeConflictMarkers(committedMarkers)}.`,
    );
  };

  let step = 1;

  // Adds the files of every conflicted stop passed since `from` to the tracked
  // set and returns how many stops were consumed.
  const trackProgress = async (
    from: OperationState,
    to: OperationState,
  ): Promise<{ consumedSteps: number; error?: string }> => {
    if (strategy !== "rebase") {
      return { consumedSteps: 1 };
    }
    const progress = await analyzeRebaseProgress(worktreePath, from, to);
    for (const file of progress.resolvedFiles) {
      allConflictedFiles.add(file);
    }
    return progress;
  };

  // Final verification once no git operation is in progress, whether the agent
  // or the engine completed it.
  const verifyCompletion = async (
    from: OperationState,
    to: OperationState,
    agentNote = "",
  ): Promise<ResolveConflictsResult> => {
    // A missing operation marker does not prove completion: the agent may have
    // run `git rebase --abort` / `git merge --abort`.
    const completion = await verifyOperationCompleted(worktreePath, strategy, from);
    if (!completion.completed) {
      return failureResult(
        `${agentNote}${completion.error ?? `The git ${strategy} operation may have been aborted.`}`,
      );
    }

    const progress = await trackProgress(from, to);
    if (progress.error) {
      return failureResult(progress.error);
    }
    const totalSteps = step - 1 + progress.consumedSteps;
    if (totalSteps > maxSteps) {
      recordClearedFiles([], []);
      return failureResult(
        `Conflict resolution exceeded the maximum of ${maxSteps} step(s): the ${strategy} advanced through ${totalSteps} conflicted step(s); each attempt must stop at the next conflicted step.`,
      );
    }

    const completionMarkers = dedupeConflictMarkers([
      ...findConflictMarkersInFiles(worktreePath, [...allConflictedFiles]),
      ...(await committedMarkersFor(to.headSha)),
    ]);
    lastConflictedFiles = [];
    lastMarkers = completionMarkers;
    if (completionMarkers.length > 0) {
      recordClearedFiles([], completionMarkers);
      return failureResult(
        `Conflict resolution left conflict markers in committed content at: ${describeConflictMarkers(completionMarkers)}.`,
      );
    }
    const uncommitted = await findUnstagedChanges(worktreePath, [...allConflictedFiles], {
      committed: true,
    });
    if (uncommitted.length > 0) {
      recordClearedFiles([], [], uncommitted);
      return failureResult(
        `The git ${strategy} operation completed, but later changes to resolved files were not committed: ${uncommitted.join(", ")}.`,
      );
    }
    recordClearedFiles([], []);
    return successResult();
  };

  // Nothing to resolve and no git operation in progress: succeed without invoking the agent.
  const initial = await scanState();
  if (
    initial.conflictedFiles.length === 0 &&
    initial.markers.length === 0 &&
    !(await isGitOperationInProgress(worktreePath, strategy))
  ) {
    return successResult();
  }

  // Tracked files already dirty before the agent ran (e.g. by worktree setup).
  const baselineDirty = new Set(await listGitPaths(worktreePath, DIFF_PATHS_ARGS));
  for (const file of initial.conflictedFiles) {
    baselineDirty.delete(file);
  }

  let attempt = 1;
  let previousError: string | undefined;

  while (true) {
    if (step > maxSteps) {
      return failureResult(
        `Conflict resolution exceeded the maximum of ${maxSteps} step(s); ${lastConflictedFiles.length > 0 ? `unmerged files remain: ${lastConflictedFiles.join(", ")}` : "conflicts remain"}.`,
      );
    }

    await scanState();
    const preState = await captureOperationState(worktreePath, strategy);
    const snapshot = await collectConflictSnapshot(worktreePath);

    const prompt = buildConflictResolverPrompt({
      strategy,
      context,
      snapshot,
      attempt,
      ...(previousError !== undefined ? { previousError } : {}),
      ...(contextFiles !== undefined ? { contextFiles } : {}),
    });

    const logPath = join(logsDir, `sync-${alias}-step${step}-attempt${attempt}.jsonl`);
    logPaths.push(logPath);
    attemptsUsed += 1;

    let result: AgentRunResult;
    try {
      result = await adapter.run({
        cwd: worktreePath,
        model: roleConfig.model,
        tools: roleConfig.tools,
        mcpTools: roleConfig.mcp_tools,
        systemPrompt: CONFLICT_RESOLVER_SYSTEM_PROMPT,
        prompt,
        maxTurns: roleConfig.max_turns,
        idleTimeoutSec: roleConfig.idle_timeout_sec,
        ...(roleConfig.thinking !== undefined ? { thinking: roleConfig.thinking } : {}),
        logPath,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      writeFallbackLog(logPath, { error: message, step, attempt });
      // The agent may have changed git state before failing: verify as usual so
      // any conflicted steps it passed are still counted.
      result = {
        exitCode: 1,
        timedOut: false,
        rawOutput: `Conflict resolver agent failed to run: ${message}`,
      };
    }

    writeFallbackLog(logPath, {
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      step,
      attempt,
    });

    const post = await scanState();
    const postState = await captureOperationState(worktreePath, strategy);

    // The agent ran `rebase --continue` (or `--skip`) itself and the rebase
    // stopped again: count the steps it passed before doing anything else, so
    // that neither a retry nor the engine's own continue can lose them.
    if (strategy === "rebase" && hasAdvancedToLaterStop(preState, postState)) {
      const progress = await trackProgress(preState, postState);
      if (progress.error) {
        return failureResult(progress.error);
      }
      recordClearedFiles(post.conflictedFiles, post.markers);

      const committedMarkers = await committedMarkersFor(postState.headSha);
      if (committedMarkers.length > 0) {
        return failOnCommittedMarkers(committedMarkers, post.conflictedFiles);
      }

      step += progress.consumedSteps;
      if (step > maxSteps) {
        return failureResult(
          `Conflict resolution exceeded the maximum of ${maxSteps} step(s); ${post.conflictedFiles.length > 0 ? `unmerged files remain: ${post.conflictedFiles.join(", ")}` : "the rebase stopped at a further step"}.`,
        );
      }
      attempt = 1;
      previousError = undefined;
      // A new conflict gets a fresh session; an already staged one is finished below.
      if (post.conflictedFiles.length > 0 || post.markers.length > 0) {
        continue;
      }
    }

    if (post.conflictedFiles.length > 0 || post.markers.length > 0) {
      previousError = describeAgentFailure(
        result,
        post.conflictedFiles,
        post.markers,
        roleConfig.idle_timeout_sec,
      );
      if (attempt >= maxAttempts) {
        return failureResult(
          `Conflict resolution failed after ${maxAttempts} attempt(s) on step ${step}: ${previousError}`,
        );
      }
      attempt += 1;
      continue;
    }

    if (!postState.inProgress) {
      // A timeout or failure after the operation completed is not itself an error.
      let agentNote = "";
      if (result.timedOut) {
        agentNote = `Conflict resolver agent timed out after ${roleConfig.idle_timeout_sec}s. `;
      } else if (result.exitCode !== 0) {
        agentNote = `Conflict resolver agent exited with code ${result.exitCode}. `;
      }
      return await verifyCompletion(preState, postState, agentNote);
    }

    // No conflicts or markers remain. Committing now would still drop any edit
    // made after staging, so have the agent restage first.
    const unstaged = await findUnstagedChanges(worktreePath, [...allConflictedFiles], {
      baselineDirty,
    });
    if (unstaged.length > 0) {
      recordClearedFiles([], [], unstaged);
      previousError = `Unstaged changes remain in: ${unstaged.join(", ")}. They would be lost when the ${strategy} is committed. Stage the intended content again with \`git add\`, or discard unintended edits with \`git restore\`.`;
      if (attempt >= maxAttempts) {
        return failureResult(
          `Conflict resolution failed after ${maxAttempts} attempt(s) on step ${step}: ${previousError}`,
        );
      }
      attempt += 1;
      continue;
    }

    // Conflicts are resolved and staged cleanly (working tree + index verified):
    // finish the in-progress git operation.
    recordClearedFiles([], []);
    let continueRes: CommandResult;
    if (strategy === "rebase") {
      continueRes = await runGit(["rebase", "--continue"], worktreePath, { GIT_EDITOR: "true" });
    } else {
      continueRes = await runGit(["commit", "--no-edit"], worktreePath);
    }

    const after = await scanState();
    const afterState = await captureOperationState(worktreePath, strategy);

    if (
      continueRes.exitCode === 0 &&
      !afterState.inProgress &&
      after.conflictedFiles.length === 0
    ) {
      return await verifyCompletion(postState, afterState);
    }

    const progress = await trackProgress(postState, afterState);
    if (progress.error) {
      return failureResult(progress.error);
    }

    const afterCommittedMarkers =
      strategy === "rebase" ? await committedMarkersFor(afterState.headSha) : [];
    if (afterCommittedMarkers.length > 0) {
      return failOnCommittedMarkers(afterCommittedMarkers, after.conflictedFiles);
    }

    if (after.conflictedFiles.length > 0) {
      recordClearedFiles(after.conflictedFiles, after.markers);
      step += progress.consumedSteps;
      if (step > maxSteps) {
        return failureResult(
          `Conflict resolution exceeded the maximum of ${maxSteps} step(s); unmerged files remain: ${after.conflictedFiles.join(", ")}.`,
        );
      }
      attempt = 1;
      previousError = undefined;
      continue;
    }

    const detail = (continueRes.stderr || continueRes.stdout).trim();
    const failureParts = [
      `Failed to complete git ${strategy} operation (exit ${continueRes.exitCode})${detail ? `: ${truncatePromptContext(detail, 1_000, { label: "git output" }).text}` : ""}.`,
    ];
    if (after.markers.length > 0) {
      failureParts.push(`Conflict markers remain at: ${describeConflictMarkers(after.markers)}.`);
    }
    if (afterState.inProgress) {
      failureParts.push(`The git ${strategy} operation is still in progress.`);
    }
    previousError = failureParts.join(" ");
    recordClearedFiles([], after.markers);

    if (strategy === "rebase" && hasAdvancedToLaterStop(postState, afterState)) {
      step += progress.consumedSteps;
      attempt = 1;
      continue;
    }
    if (attempt >= maxAttempts) {
      return failureResult(
        `Conflict resolution failed after ${maxAttempts} attempt(s) on step ${step}: ${previousError}`,
      );
    }
    attempt += 1;
  }
}
