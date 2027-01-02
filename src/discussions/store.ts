/**
 * Persistence for Unified Discussions: one JSON file per discussion under the Pato state
 * directory, independent of run directories and worktrees so `pato prune` never deletes them.
 */
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";
import { z } from "zod";
import { expandTilde, resolveGlobalRepoRoots, resolveStateDir } from "../config.ts";
import { type DiscoverReposOptions, discoverUiRepos } from "../ui/repos.ts";
import { assertSafeId, UiApiError } from "../ui/runs.ts";

export const DiscussionScopeSchema = z.enum(["general", "repo", "run"]);
export type DiscussionScope = z.infer<typeof DiscussionScopeSchema>;

export const DiscussionStatusSchema = z.enum(["idle", "running", "error"]);
export type DiscussionStatus = z.infer<typeof DiscussionStatusSchema>;

export const DiscussionToolCallSchema = z.object({
  name: z.string().min(1),
  summary: z.string(),
  status: z.enum(["running", "done", "error"]),
});
export type DiscussionToolCall = z.infer<typeof DiscussionToolCallSchema>;

export const DiscussionMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  toolCalls: z.array(DiscussionToolCallSchema).optional(),
  createdAt: z.string(),
});
export type DiscussionMessage = z.infer<typeof DiscussionMessageSchema>;

export const DiscussionSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    scope: DiscussionScopeSchema,
    repoPath: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    piSessionPath: z.string().min(1),
    status: DiscussionStatusSchema,
    lastError: z.string().optional(),
    messages: z.array(DiscussionMessageSchema),
    spawnedRunIds: z.array(z.string().min(1)),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .superRefine(({ scope, repoPath, runId }, ctx) => {
    const reject = (field: "repoPath" | "runId", problem: "required" | "not allowed") =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `${field} is ${problem} when scope is '${scope}'`,
      });
    if (scope === "general") {
      if (repoPath !== undefined) reject("repoPath", "not allowed");
      if (runId !== undefined) reject("runId", "not allowed");
      return;
    }
    if (repoPath === undefined) reject("repoPath", "required");
    if (scope === "run" && runId === undefined) reject("runId", "required");
  });
export type Discussion = z.infer<typeof DiscussionSchema>;

const DEFAULT_TITLE = "New discussion";
const MAX_TITLE_LENGTH = 60;
const RESTART_ERROR = "Server restarted during turn";

export interface ResolveDiscussionsDirOptions {
  discussionsDir?: string;
  stateDir?: string;
  env?: NodeJS.ProcessEnv;
}

export function resolveDiscussionsDir(options: ResolveDiscussionsDirOptions = {}): string {
  const env = options.env ?? process.env;
  const configured = options.discussionsDir?.trim() || env.PATO_DISCUSSIONS_DIR?.trim();
  return configured
    ? resolve(expandTilde(configured))
    : join(resolveStateDir({ stateDir: options.stateDir, env }), "discussions");
}

export function assertSafeDiscussionId(id: string): string {
  return assertSafeId(id, "discussion ID");
}

/** The symlink-free absolute path, or just the absolute path when it does not exist. */
export function canonicalizePath(path: string): string {
  const expanded = expandTilde(path);
  try {
    return realpathSync(expanded);
  } catch {
    return resolve(expanded);
  }
}

/**
 * Returns the canonical path of a git repository that an existing run uses or that lives under
 * the configured `repo_roots`.
 */
export function validateDiscussionRepoPath(rawPath: string, options: DiscoverReposOptions): string {
  const path = canonicalizePath(expandTilde(rawPath.trim(), options.homeDir));
  if (rawPath.trim() === "" || !existsSync(join(path, ".git"))) {
    throw new UiApiError(400, "INVALID_REPO", `Not a git repository: ${rawPath}`);
  }
  const repoRoots = options.repoRoots ?? resolveGlobalRepoRoots(options);
  const allowed =
    discoverUiRepos({ ...options, repoRoots }).some((repo) => repo.path === path) ||
    repoRoots.some((rawRoot) => {
      const root = canonicalizePath(expandTilde(rawRoot, options.homeDir));
      return path === root || path.startsWith(join(root, sep));
    });
  if (!allowed) {
    throw new UiApiError(400, "REPO_NOT_ALLOWED", `Repository is outside repo_roots: ${rawPath}`);
  }
  return path;
}

/** The first non-blank line of `message`, shortened to fit a list entry. */
export function deriveDiscussionTitle(message?: string): string {
  const line = (message ?? "")
    .split("\n")
    .map((raw) =>
      raw
        .trim()
        .replace(/^#+\s*/, "")
        .replace(/\s+/g, " "),
    )
    .find((candidate) => candidate !== "");
  if (!line) return DEFAULT_TITLE;
  return line.length > MAX_TITLE_LENGTH
    ? `${line.slice(0, MAX_TITLE_LENGTH - 1).trimEnd()}…`
    : line;
}

function newId(): string {
  // Hex never starts with "-", which `assertSafeId` rejects.
  return randomBytes(6).toString("hex");
}

function discussionFile(dir: string, id: string, extension = "json"): string {
  return join(dir, `${assertSafeDiscussionId(id)}.${extension}`);
}

function writeDiscussion(dir: string, discussion: Discussion): Discussion {
  const validated = DiscussionSchema.parse(discussion);
  const path = discussionFile(dir, validated.id);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, "utf-8");
  renameSync(tmpPath, path);
  return validated;
}

export interface CreateDiscussionInput {
  scope: DiscussionScope;
  repoPath?: string;
  runId?: string;
  title?: string;
  /** Only used to derive the title; the turn that sends it appends the message. */
  initialMessage?: string;
}

export function createDiscussion(dir: string, input: CreateDiscussionInput): Discussion {
  const id = newId();
  const now = new Date().toISOString();
  return writeDiscussion(dir, {
    id,
    title: input.title?.trim() || deriveDiscussionTitle(input.initialMessage),
    scope: input.scope,
    ...(input.repoPath !== undefined ? { repoPath: canonicalizePath(input.repoPath) } : {}),
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    piSessionPath: discussionFile(resolve(dir), id, "pi.jsonl"),
    status: "idle",
    messages: [],
    spawnedRunIds: [],
    createdAt: now,
    updatedAt: now,
  });
}

/** Returns `null` for an unknown ID; a corrupt file throws. */
export function getDiscussion(dir: string, id: string): Discussion | null {
  let raw: string;
  try {
    raw = readFileSync(discussionFile(dir, id), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return DiscussionSchema.parse(JSON.parse(raw));
}

function requireDiscussion(dir: string, id: string): Discussion {
  const discussion = getDiscussion(dir, id);
  if (!discussion) {
    throw new UiApiError(404, "NOT_FOUND", `Discussion not found: ${id}`);
  }
  return discussion;
}

export interface ListDiscussionsFilter {
  repoPath?: string;
  runId?: string;
  scope?: DiscussionScope;
}

export function listDiscussions(dir: string, filter: ListDiscussionsFilter = {}): Discussion[] {
  const repoPath = filter.repoPath === undefined ? undefined : canonicalizePath(filter.repoPath);
  const discussions: Discussion[] = [];
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (!name.endsWith(".json")) continue;
    try {
      const discussion = getDiscussion(dir, name.slice(0, -".json".length));
      if (
        discussion &&
        (repoPath === undefined || discussion.repoPath === repoPath) &&
        (filter.runId === undefined || discussion.runId === filter.runId) &&
        (filter.scope === undefined || discussion.scope === filter.scope)
      ) {
        discussions.push(discussion);
      }
    } catch {
      // Skip corrupt and non-discussion files.
    }
  }
  return discussions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export type DiscussionPatch = Partial<
  Pick<Discussion, "title" | "status" | "lastError" | "messages" | "spawnedRunIds">
>;

/** Applies `patch` and bumps `updatedAt`. Pass `lastError: undefined` to clear the error. */
export function updateDiscussion(dir: string, id: string, patch: DiscussionPatch): Discussion {
  return writeDiscussion(dir, {
    ...requireDiscussion(dir, id),
    ...patch,
    updatedAt: new Date().toISOString(),
  });
}

export function appendMessage(
  dir: string,
  id: string,
  message: Pick<DiscussionMessage, "role" | "content" | "toolCalls">,
): Discussion {
  const { title, messages } = requireDiscussion(dir, id);
  // A discussion created without a title or message takes its title from the first user message.
  const untitled = title === DEFAULT_TITLE && !messages.some((entry) => entry.role === "user");
  return updateDiscussion(dir, id, {
    ...(untitled && message.role === "user"
      ? { title: deriveDiscussionTitle(message.content) }
      : {}),
    messages: [...messages, { ...message, id: newId(), createdAt: new Date().toISOString() }],
  });
}

export function recordSpawnedRun(dir: string, id: string, runId: string): Discussion {
  const discussion = requireDiscussion(dir, id);
  if (discussion.spawnedRunIds.includes(runId)) return discussion;
  return updateDiscussion(dir, id, { spawnedRunIds: [...discussion.spawnedRunIds, runId] });
}

/** Removes the discussion and its Pi files; returns `false` for an unknown ID. */
export function deleteDiscussion(dir: string, id: string): boolean {
  if (!existsSync(discussionFile(dir, id))) return false;
  for (const extension of ["json", "pi.jsonl", "system.md"]) {
    rmSync(discussionFile(dir, id, extension), { force: true });
  }
  return true;
}

/**
 * Marks turns that were interrupted by a server restart as idle. Call only at startup, before
 * any turn can be running. Returns the number of discussions reset.
 */
export function reconcileStaleDiscussions(dir: string): number {
  const stale = listDiscussions(dir).filter((discussion) => discussion.status === "running");
  for (const { id } of stale) {
    updateDiscussion(dir, id, { status: "idle", lastError: RESTART_ERROR });
  }
  return stale.length;
}
