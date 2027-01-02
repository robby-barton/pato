/**
 * Discussion endpoints of the `pato ui` HTTP API: request validation around the discussion
 * store, turn runner, and synthesis helper.
 */
import { z } from "zod";
import type { DiscussionRunner } from "../discussions/runner.ts";
import {
  canonicalizePath,
  createDiscussion,
  type Discussion,
  DiscussionScopeSchema,
  deleteDiscussion,
  getDiscussion,
  listDiscussions,
  updateDiscussion,
  validateDiscussionRepoPath,
} from "../discussions/store.ts";
import {
  synthesizeFromDiscussion,
  validateDiscussionForSynthesis,
} from "../discussions/synthesize.ts";
import type { AgentAdapter } from "../engine/adapters/types.ts";
import { parseBody } from "./actions.ts";
import type { UiEventHub } from "./events.ts";
import { type ResolvedUiRun, resolveUiRun, UiApiError } from "./runs.ts";

const nonEmpty = z.string().trim().min(1);

export const CreateDiscussionBodySchema = z
  .object({
    scope: DiscussionScopeSchema,
    repoPath: nonEmpty.optional(),
    runId: nonEmpty.optional(),
    title: nonEmpty.optional(),
    initialMessage: nonEmpty.optional(),
  })
  .strict()
  .superRefine(({ scope, repoPath, runId }, ctx) => {
    const reject = (field: "repoPath" | "runId", rule: "Required" | "Not allowed") =>
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [field],
        message: `${rule} when scope is "${scope}"`,
      });
    if (scope === "general") {
      if (repoPath !== undefined) reject("repoPath", "Not allowed");
      if (runId !== undefined) reject("runId", "Not allowed");
    } else if (scope === "repo" && repoPath === undefined) {
      reject("repoPath", "Required");
    } else if (scope === "run" && runId === undefined) {
      reject("runId", "Required");
    }
  });

export const PatchDiscussionBodySchema = z.object({ title: nonEmpty }).strict();

export const SendMessageBodySchema = z.object({ content: nonEmpty }).strict();

export const SynthesizeBodySchema = z.object({ target: z.enum(["plan", "revise"]) }).strict();

export interface UiDiscussionsControllerOptions {
  discussionsDir: string;
  runsRoot: string;
  runner: DiscussionRunner;
  hub: UiEventHub;
  globalConfigPath?: string;
  /** Replaces the configured `repo_roots`, for tests. */
  repoRoots?: string[];
  /** Replaces the synthesis agent, for tests. */
  adapter?: AgentAdapter;
}

export interface UiDiscussionResponse {
  status: 200 | 201 | 202;
  body: object;
}

export interface SynthesizeRequestOptions {
  /** Aborting terminates the synthesis agent. */
  signal?: AbortSignal;
}

export interface ListDiscussionsQuery {
  repoPath?: string;
  runId?: string;
  scope?: string;
}

/** The requested repository of a run, or its primary one when none is requested. */
function resolveRunRepoPath({ runId, state, tasksFile }: ResolvedUiRun, requested?: string) {
  const repos = tasksFile?.repos ?? state.repos ?? {};
  const paths = [
    repos.default?.path,
    ...Object.values(repos).map((repo) => repo.path),
    state.repo_root,
    tasksFile?.repo_root,
  ]
    .filter((path): path is string => Boolean(path))
    .map(canonicalizePath);
  const path = requested === undefined ? paths[0] : canonicalizePath(requested);
  if (path === undefined || !paths.includes(path)) {
    const reason =
      requested === undefined
        ? `Run "${runId}" has no recorded repository`
        : `Repository is not part of run "${runId}": ${requested}`;
    throw new UiApiError(400, "INVALID_REPO", reason);
  }
  return path;
}

export function createUiDiscussionsController(options: UiDiscussionsControllerOptions) {
  const { discussionsDir: dir, runsRoot, runner, hub, globalConfigPath, repoRoots } = options;

  const notFound = (id: string) => new UiApiError(404, "NOT_FOUND", `Discussion not found: ${id}`);

  const requireDiscussion = (id: string): Discussion => {
    const discussion = getDiscussion(dir, id);
    if (!discussion) throw notFound(id);
    return discussion;
  };

  const synthesisOptions = {
    discussionsDir: dir,
    runsRoot,
    globalConfigPath,
    adapter: options.adapter,
  };

  return {
    list({ repoPath, runId, scope }: ListDiscussionsQuery = {}): UiDiscussionResponse {
      const parsedScope = DiscussionScopeSchema.optional().safeParse(scope);
      if (!parsedScope.success) {
        throw new UiApiError(400, "INVALID_QUERY", 'scope must be "general", "repo", or "run"');
      }
      const discussions = listDiscussions(dir, { repoPath, runId, scope: parsedScope.data });
      return { status: 200, body: { discussions } };
    },

    create(rawBody: string): UiDiscussionResponse {
      const { scope, repoPath, runId, title, initialMessage } = parseBody(
        CreateDiscussionBodySchema,
        rawBody,
      );
      // A general discussion has neither a repository nor a run.
      let target: { repoPath?: string; runId?: string } = {};
      if (scope === "run") {
        const run = resolveUiRun(runsRoot, runId!);
        target = { repoPath: resolveRunRepoPath(run, repoPath), runId: run.runId };
      } else if (scope === "repo") {
        target = {
          repoPath: validateDiscussionRepoPath(repoPath!, {
            runsRoot,
            globalConfigPath,
            repoRoots,
          }),
        };
      }
      const created = createDiscussion(dir, { scope, ...target, title, initialMessage });
      const discussion =
        initialMessage === undefined
          ? created
          : runner.startTurn(created.id, initialMessage).discussion;
      return { status: 201, body: discussion };
    },

    get(id: string): UiDiscussionResponse {
      return { status: 200, body: requireDiscussion(id) };
    },

    patch(id: string, rawBody: string): UiDiscussionResponse {
      const { title } = parseBody(PatchDiscussionBodySchema, rawBody);
      const discussion = updateDiscussion(dir, id, { title });
      hub.emit("discussion.updated", { discussionId: id, runId: discussion.runId, discussion });
      return { status: 200, body: discussion };
    },

    async remove(id: string): Promise<UiDiscussionResponse> {
      // A no-op without a running turn; waiting keeps it from writing after the delete.
      await runner.abortTurn(id);
      if (!deleteDiscussion(dir, id)) throw notFound(id);
      return { status: 200, body: { ok: true } };
    },

    sendMessage(id: string, rawBody: string): UiDiscussionResponse {
      const { content } = parseBody(SendMessageBodySchema, rawBody);
      const { discussion, message } = runner.startTurn(id, content);
      return {
        status: 202,
        body: { ok: true, discussion_id: id, status: discussion.status, message },
      };
    },

    async abort(id: string): Promise<UiDiscussionResponse> {
      requireDiscussion(id);
      const aborted = await runner.abortTurn(id);
      return { status: 200, body: { ok: true, aborted } };
    },

    async synthesize(
      id: string,
      rawBody: string,
      { signal }: SynthesizeRequestOptions = {},
    ): Promise<UiDiscussionResponse> {
      const { target } = parseBody(SynthesizeBodySchema, rawBody);
      const result = await synthesizeFromDiscussion(id, target, { ...synthesisOptions, signal });
      return { status: 200, body: result };
    },

    /** `synthesize` as Server-Sent Events; invalid requests throw before the stream starts. */
    synthesizeStream(
      id: string,
      rawBody: string,
      { signal }: SynthesizeRequestOptions = {},
    ): Response {
      const { target } = parseBody(SynthesizeBodySchema, rawBody);
      validateDiscussionForSynthesis(dir, id);

      const abortController = new AbortController();
      const abort = () => abortController.abort();
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort);

      const encoder = new TextEncoder();
      let closed = false;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (event: string, data: unknown) => {
            if (closed) return;
            const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
            controller.enqueue(encoder.encode(frame));
          };
          try {
            const result = await synthesizeFromDiscussion(id, target, {
              ...synthesisOptions,
              signal: abortController.signal,
              onStatus: (phase) => send("status", { phase }),
              onDelta: (delta) => send("delta", { delta }),
            });
            send("done", result);
          } catch (err) {
            if (!abortController.signal.aborted) {
              const error = err instanceof UiApiError ? err.message : "Internal server error";
              send("error", { error });
            }
          } finally {
            signal?.removeEventListener("abort", abort);
            if (!closed) controller.close();
            closed = true;
          }
        },
        cancel() {
          closed = true;
          abort();
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    },
  };
}

export type UiDiscussionsController = ReturnType<typeof createUiDiscussionsController>;
