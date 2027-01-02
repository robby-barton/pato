/**
 * HTTP API and static asset server for `pato ui`. Reads are `GET` (plus `HEAD` for assets); the
 * mutations are the `POST` run actions and push routes, and the `POST`, `PATCH` and `DELETE`
 * discussion routes. Every `POST` and `PATCH` requires a JSON `Content-Type`.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfigPath } from "../cli.ts";
import { resolveGlobalAutoApprove, resolveGlobalAutoPr } from "../config.ts";
import {
  createDiscussionRunner,
  type SpawnPi as DiscussionPiSpawner,
} from "../discussions/runner.ts";
import { reconcileStaleDiscussions, resolveDiscussionsDir } from "../discussions/store.ts";
import type { AgentAdapter } from "../engine/adapters/types.ts";
import {
  createUiActionDispatcher,
  parseBody,
  reconcileStaleSyncs,
  type UiActionDispatcher,
  type UiActionHandlers,
  type UiActionResponse,
} from "./actions.ts";
import {
  createUiDiscussionsController,
  type UiDiscussionResponse,
  type UiDiscussionsController,
} from "./discussions.ts";
import { getEmbeddedUiAssets } from "./embedded-assets.ts";
import {
  createUiEventHub,
  createUiEventsResponse,
  startUiRunNotificationWatcher,
} from "./events.ts";
import { formatUiUrl } from "./lifecycle.ts";
import { getUiE2eLog, getUiTaskLogs, listUiRunLogs } from "./logs.ts";
import {
  createUiPushService,
  type PushNotificationPayload,
  PushSubscribeBodySchema,
  PushTestBodySchema,
  PushUnsubscribeBodySchema,
  type UiPushService,
  type UiPushServiceOptions,
} from "./push.ts";
import { type DiscoveredRepo, discoverUiRepos } from "./repos.ts";
import { getUiRunDetail, getUiRunDiff, listUiRuns, resolveUiRunsRoot, UiApiError } from "./runs.ts";

export interface StartUiServerOptions {
  port?: number;
  host?: string;
  staticDir?: string;
  runsDir?: string;
  globalConfigPath?: string;
  /** Working directory for engine actions. */
  cwd?: string;
  /** Replaces engine action handlers, for tests. */
  actions?: Partial<UiActionHandlers>;
  /** Replaces local repository discovery, for tests. */
  discoverRepos?: () => DiscoveredRepo[];
  /** Web Push file locations and sender, for tests. */
  push?: UiPushServiceOptions;
  discussionsDir?: string;
  /** Replaces the discussion agents and `repo_roots`, for tests. */
  discussions?: {
    spawnPi?: DiscussionPiSpawner;
    synthesizeAdapter?: AgentAdapter;
    hardKillGraceMs?: number;
    repoRoots?: string[];
  };
  signal?: AbortSignal;
}

export interface UiServerHandle {
  server: ReturnType<typeof Bun.serve>;
  host: string;
  port: number;
  url: string;
  stop: () => void;
  closed: Promise<void>;
}

const MAX_ROUTE_SEGMENTS = 16;

type RunAction = (
  dispatcher: UiActionDispatcher,
  runId: string,
  body: string,
) => Promise<UiActionResponse>;

/** Handlers for `POST /api/runs/:id/<action>`. */
const RUN_ACTIONS: Record<string, RunAction> = {
  approve: (dispatcher, runId) => dispatcher.approve(runId),
  sync: (dispatcher, runId, body) => dispatcher.sync(runId, body),
  merge: (dispatcher, runId, body) => dispatcher.merge(runId, body),
  abort: (dispatcher, runId) => dispatcher.abort(runId),
  pr: (dispatcher, runId, body) => dispatcher.createPr(runId, body),
  "pr/merge": (dispatcher, runId, body) => dispatcher.mergePr(runId, body),
};

/** Handlers for `POST /api/runs/<action>`. */
const COLLECTION_ACTIONS: Record<
  string,
  (dispatcher: UiActionDispatcher, body: string) => Promise<UiActionResponse>
> = {
  plan: (dispatcher, body) => dispatcher.plan(body),
  prune: (dispatcher, body) => dispatcher.prune(body),
};

interface UiPushContext {
  service: UiPushService;
  /** Starts or stops the notification watcher to match the stored subscriptions. */
  syncWatcher: () => void;
}

const TEST_NOTIFICATION: PushNotificationPayload = {
  title: "Pato notifications enabled",
  body: "Test notification from pato ui",
  url: "/#/",
  tag: "pato-test",
};

/** Handlers for `POST /api/push/<action>`. */
const PUSH_ACTIONS: Record<
  string,
  (push: UiPushContext, body: string, req: Request) => Response | Promise<Response>
> = {
  subscribe: ({ service, syncWatcher }, body, req) => {
    const input = parseBody(PushSubscribeBodySchema, body);
    const { created } = service.subscribe(input, req.headers.get("user-agent") ?? undefined);
    syncWatcher();
    return Response.json({ ok: true, subscribed: true }, { status: created ? 201 : 200 });
  },
  unsubscribe: ({ service, syncWatcher }, body) => {
    const removed = service.unsubscribe(parseBody(PushUnsubscribeBodySchema, body).endpoint);
    syncWatcher();
    return Response.json({ ok: true, removed });
  },
  test: async ({ service, syncWatcher }, body) => {
    const { endpoint } = parseBody(PushTestBodySchema, body);
    const result = await service.sendNotification(TEST_NOTIFICATION, endpoint);
    syncWatcher();
    return Response.json(result);
  },
};

const STATIC_HEADERS = new Map<string, Record<string, string>>([
  ["index.html", { "Cache-Control": "no-cache" }],
  [
    "sw.js",
    { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache" },
  ],
  ["manifest.webmanifest", { "Content-Type": "application/manifest+json; charset=utf-8" }],
]);

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Pato UI</title></head>
<body>
<h1>Pato UI</h1>
<p>The Pato UI bundle (<code>dist/ui/index.html</code>) has not been built yet.</p>
<p>Run <code>bun run ui:build</code> to build it.</p>
<p>The read-only API is available:</p>
<ul>
<li><a href="/api/health">/api/health</a></li>
<li><a href="/api/runs">/api/runs</a></li>
</ul>
</body>
</html>
`;

/** Directory the web UI is served from: `staticDir`, or the bundle built into `dist/ui`. */
export function resolveUiStaticDir(staticDir?: string): string {
  return staticDir ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/ui");
}

/** The embedded UI files, unless an explicit `staticDir` overrides them. */
function embeddedAssetsFor(staticDir?: string): Record<string, string> | null {
  return staticDir === undefined ? getEmbeddedUiAssets() : null;
}

export function hasUiBundle(staticDir?: string): boolean {
  if (embeddedAssetsFor(staticDir)) return true;
  return existsSync(join(resolveUiStaticDir(staticDir), "index.html"));
}

/** The warning to print when the web UI has not been built, or `null` when it has. */
export function getMissingUiBundleWarning(staticDir?: string): string | null {
  if (hasUiBundle(staticDir)) return null;
  const resolved = resolveUiStaticDir(staticDir);
  return `Warning: UI bundle not found in ${resolved}; run "bun run ui:build".\n`;
}

function jsonError(status: number, error: string, headers?: Record<string, string>): Response {
  return Response.json({ error }, { status, headers });
}

function isTraversalSegment(segment: string): boolean {
  return segment === ".." || /[/\\\0]/.test(segment);
}

/** The one method an API route answers to; `undefined` for unknown routes. */
function apiRouteMethod(segments: string[]): "GET" | "POST" | undefined {
  const [, resource, id, sub, task, ...rest] = segments;
  if (["health", "events", "config", "repos"].includes(resource ?? "")) {
    return id === undefined ? "GET" : undefined;
  }
  if (resource === "push") {
    if (sub !== undefined) return undefined;
    if (id === "public-key") return "GET";
    return Object.hasOwn(PUSH_ACTIONS, id ?? "") ? "POST" : undefined;
  }
  if (resource !== "runs" || rest.length > 0) return undefined;
  if (sub === undefined) return Object.hasOwn(COLLECTION_ACTIONS, id ?? "") ? "POST" : "GET";
  if (sub === "logs") return "GET";
  if (sub === "diff") return task === undefined ? "GET" : undefined;
  if (sub === "pr" && (task === "checks" || task === "capabilities")) return "GET";
  return Object.hasOwn(RUN_ACTIONS, segments.slice(3).join("/")) ? "POST" : undefined;
}

function isJsonContentType(header: string | null): boolean {
  return header?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

/** The raw body, checked to be a JSON object; an empty body counts as `{}`. */
async function readJsonObjectBody(req: Request): Promise<string> {
  const text = (await req.text()) || "{}";
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // `value` stays undefined and is rejected below.
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UiApiError(400, "INVALID_BODY", "Invalid JSON body");
  }
  return text;
}

/** The methods a discussion route answers to; `undefined` for unknown routes. */
function discussionRouteMethods(segments: string[]): string[] | undefined {
  const [api, resource, id, sub, ...rest] = segments;
  if (api !== "api" || resource !== "discussions" || rest.length > 0) return undefined;
  if (sub === undefined) return id === undefined ? ["GET", "POST"] : ["GET", "PATCH", "DELETE"];
  return ["messages", "abort", "synthesize"].includes(sub) ? ["POST"] : undefined;
}

/** The body of a mutation, which must be declared and parse as a JSON object. */
async function readJsonRequest(req: Request): Promise<string> {
  if (!isJsonContentType(req.headers.get("content-type"))) {
    throw new UiApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json");
  }
  return await readJsonObjectBody(req);
}

/** Serves a request whose route and method `discussionRouteMethods` accepted. */
async function handleDiscussionRequest(
  discussions: UiDiscussionsController,
  segments: string[],
  url: URL,
  req: Request,
  shutdown: AbortSignal,
): Promise<Response> {
  const [, , id, sub] = segments;
  const query = (name: string) => url.searchParams.get(name) ?? undefined;
  let result: UiDiscussionResponse;
  if (req.method === "GET") {
    result =
      id === undefined
        ? discussions.list({
            repoPath: query("repoPath"),
            runId: query("runId"),
            scope: query("scope"),
          })
        : discussions.get(id);
  } else if (req.method === "DELETE") {
    result = await discussions.remove(id!);
  } else {
    const body = await readJsonRequest(req);
    if (id === undefined) result = discussions.create(body);
    else if (req.method === "PATCH") result = discussions.patch(id, body);
    else if (sub === "messages") result = discussions.sendMessage(id, body);
    else if (sub === "abort") result = await discussions.abort(id);
    else {
      const signal = AbortSignal.any([req.signal, shutdown]);
      if (req.headers.get("accept")?.toLowerCase().includes("text/event-stream")) {
        return discussions.synthesizeStream(id, body, { signal });
      }
      result = await discussions.synthesize(id, body, { signal });
    }
  }
  return Response.json(result.body, { status: result.status });
}

async function handleApiPost(
  dispatcher: UiActionDispatcher,
  push: UiPushContext,
  segments: string[],
  req: Request,
): Promise<Response> {
  const body = await readJsonRequest(req);
  if (apiRouteMethod(segments) !== "POST") return jsonError(404, "Not found");
  const [, resource, id = ""] = segments;
  if (resource === "push") return await PUSH_ACTIONS[id]!(push, body, req);
  const action = segments.slice(3).join("/");
  // `POST` routes without an action are the collection actions.
  const result =
    action === ""
      ? await COLLECTION_ACTIONS[id]!(dispatcher, body)
      : await RUN_ACTIONS[action]!(dispatcher, id, body);
  return Response.json(result.body, { status: result.status });
}

async function handleApiGet(
  { globalConfigPath, cwd = process.cwd(), discoverRepos }: StartUiServerOptions,
  runsRoot: string,
  dispatcher: UiActionDispatcher,
  push: UiPushService,
  segments: string[],
  url: URL,
  openEvents: (runId: string | undefined, discussionId: string | undefined) => Response,
): Promise<Response> {
  const [, resource, id, sub, task, ...rest] = segments;
  const query = (name: string) => url.searchParams.get(name) ?? undefined;
  const configPath = () =>
    resolveConfigPath(globalConfigPath ?? process.env.PATO_GLOBAL_CONFIG, cwd);

  if (resource === "health" && id === undefined) return Response.json({ ok: true });
  if (resource === "events" && id === undefined) {
    return openEvents(query("runId"), query("discussionId"));
  }
  if (resource === "config" && id === undefined) {
    const globalConfigPath = configPath();
    const autoApprove = resolveGlobalAutoApprove({ globalConfigPath });
    const autoPr = resolveGlobalAutoPr({ globalConfigPath });
    return Response.json({ auto_approve: autoApprove, auto_pr: autoPr });
  }
  if (resource === "repos" && id === undefined) {
    const repos = discoverRepos
      ? discoverRepos()
      : discoverUiRepos({ runsRoot, globalConfigPath: configPath() });
    return Response.json({ repos });
  }
  if (resource === "push" && id === "public-key" && sub === undefined) {
    return Response.json({ enabled: true, publicKey: push.getPublicKey() });
  }
  if (resource === "runs" && rest.length === 0) {
    if (id === undefined) return Response.json({ runs: listUiRuns(runsRoot) });
    if (sub === undefined) return Response.json(getUiRunDetail(runsRoot, id));
    if (sub === "logs") {
      if (task === undefined) {
        const file = query("file");
        return Response.json(
          file === undefined ? listUiRunLogs(runsRoot, id) : getUiE2eLog(runsRoot, id, file),
        );
      }
      const filter = { role: query("role"), attempt: query("attempt") };
      return Response.json(getUiTaskLogs(runsRoot, id, task, filter));
    }
    if (sub === "diff" && task === undefined) {
      return Response.json(await getUiRunDiff(runsRoot, id, query("repo")));
    }
    if (sub === "pr" && task === "checks") {
      const result = await dispatcher.prChecks(id, query("remote"));
      return Response.json(result.body, { status: result.status });
    }
    if (sub === "pr" && task === "capabilities") {
      const result = await dispatcher.prCapabilities(id);
      return Response.json(result.body, { status: result.status });
    }
  }
  return jsonError(404, "Not found");
}

function isWithin(root: string, path: string): boolean {
  return path.startsWith(root + sep);
}

/** Whether a missing static path is a client-side route rather than a missing file. */
function shouldFallbackToIndex(relPath: string): boolean {
  return extname(relPath) === "" && !/^(assets|icons)(\/|$)/.test(relPath);
}

function staticHeaders(relPath: string): Record<string, string> {
  const headers = { ...STATIC_HEADERS.get(relPath) };
  if (relPath.endsWith(".png")) headers["Content-Type"] = "image/png";
  // Bundled asset names are content-hashed.
  if (relPath.startsWith("assets/")) {
    headers["Cache-Control"] = "public, max-age=31536000, immutable";
  }
  return headers;
}

function serveEmbedded(assets: Record<string, string>, relPath: string): Response {
  let name = relPath || "index.html";
  if (!assets[`/${name}`] && shouldFallbackToIndex(name)) name = "index.html";
  const path = assets[`/${name}`];
  if (!path) return jsonError(404, "Not found");
  return new Response(Bun.file(path), { headers: staticHeaders(name) });
}

function serveStatic(staticDir: string | undefined, relPath: string): Response {
  const embedded = embeddedAssetsFor(staticDir);
  if (embedded) return serveEmbedded(embedded, relPath);
  const dir = resolveUiStaticDir(staticDir);
  if (!hasUiBundle(dir)) {
    return new Response(PLACEHOLDER_HTML, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  const root = realpathSync(dir);
  let name = relPath || "index.html";
  let requested = resolve(root, name);
  if (!isWithin(root, requested)) return jsonError(403, "Forbidden");
  if (!existsSync(requested) && shouldFallbackToIndex(name)) {
    name = "index.html";
    requested = join(root, name);
  }
  let target: string;
  try {
    target = realpathSync(requested);
  } catch {
    return jsonError(404, "Not found");
  }
  // A symlink inside the static root may still point outside of it.
  if (!isWithin(root, target)) return jsonError(403, "Forbidden");
  if (!statSync(target).isFile()) return jsonError(404, "Not found");
  return new Response(Bun.file(target), { headers: staticHeaders(name) });
}

export function startUiServer(options: StartUiServerOptions = {}): UiServerHandle {
  const { host = "127.0.0.1", signal } = options;
  const runsRoot = resolveUiRunsRoot(options);
  const streams = new AbortController();
  const discussionsDir = resolveDiscussionsDir({ discussionsDir: options.discussionsDir });
  reconcileStaleDiscussions(discussionsDir);
  reconcileStaleSyncs(runsRoot);
  const eventHub = createUiEventHub();
  const dispatcher = createUiActionDispatcher({
    runsRoot,
    globalConfigPath: options.globalConfigPath,
    cwd: options.cwd,
    actions: options.actions,
    discussionsDir,
    onDiscussionUpdated: (discussion) => {
      const { id: discussionId, runId } = discussion;
      eventHub.emit("discussion.updated", { discussionId, runId, discussion });
    },
  });

  const pushService = createUiPushService(options.push);
  let stopPushWatcher: (() => void) | undefined;
  const notify = async (payload: PushNotificationPayload): Promise<void> => {
    await pushService.sendNotification(payload);
    // Delivery may have pruned the last subscription.
    syncPushWatcher();
  };
  /** Runs are only watched while someone is subscribed. */
  const syncPushWatcher = (): void => {
    if (streams.signal.aborted) return;
    try {
      if (pushService.hasSubscriptions()) {
        stopPushWatcher ??= startUiRunNotificationWatcher(runsRoot, notify, {
          signal: streams.signal,
        });
      } else {
        stopPushWatcher?.();
        stopPushWatcher = undefined;
      }
    } catch (err) {
      // A corrupt subscription store must not take the server down.
      console.error(`Push notifications unavailable: ${err}`);
    }
  };
  const push: UiPushContext = { service: pushService, syncWatcher: syncPushWatcher };

  const discussionsConfigPath = resolveConfigPath(
    options.globalConfigPath ?? process.env.PATO_GLOBAL_CONFIG,
    options.cwd ?? process.cwd(),
  );
  const discussionRunner = createDiscussionRunner({
    discussionsDir,
    runsRoot,
    hub: eventHub,
    globalConfigPath: discussionsConfigPath,
    onNotify: (payload) => (pushService.hasSubscriptions() ? notify(payload) : undefined),
    spawnPi: options.discussions?.spawnPi,
    hardKillGraceMs: options.discussions?.hardKillGraceMs,
  });
  const discussions = createUiDiscussionsController({
    discussionsDir,
    runsRoot,
    runner: discussionRunner,
    hub: eventHub,
    globalConfigPath: discussionsConfigPath,
    adapter: options.discussions?.synthesizeAdapter,
    repoRoots: options.discussions?.repoRoots,
  });

  const handle = async (req: Request & { params?: Record<string, string> }): Promise<Response> => {
    const url = new URL(req.url);
    let segments: string[];
    try {
      segments = url.pathname.slice(1).split("/").map(decodeURIComponent);
    } catch {
      return jsonError(400, "Invalid path");
    }
    // Bun collapses `..` and `%2e%2e` in `req.url`; only route params still carry them.
    if ([...Object.values(req.params ?? {}), ...segments].some(isTraversalSegment)) {
      return jsonError(400, "Invalid path");
    }

    const isApi = segments[0] === "api";
    const routeMethod = isApi ? apiRouteMethod(segments) : undefined;
    const discussionMethods = discussionRouteMethods(segments);
    let allowed = discussionMethods ?? (isApi ? ["GET", "POST"] : ["GET", "HEAD"]);
    if (routeMethod && allowed.includes(req.method)) allowed = [routeMethod];
    if (!allowed.includes(req.method)) {
      return jsonError(405, "Method not allowed", { Allow: allowed.join(", ") });
    }
    const openEvents = (runId: string | undefined, discussionId: string | undefined): Response => {
      const response = createUiEventsResponse(runsRoot, runId, {
        signal: streams.signal,
        hub: eventHub,
        discussionId,
      });
      // Bun closes idle connections after 10s by default.
      server.timeout(req, 0);
      return response;
    };
    try {
      if (!isApi) return serveStatic(options.staticDir, segments.join("/"));
      if (discussionMethods) {
        // Synthesis and aborting a turn can outlast Bun's 10s idle timeout.
        if (req.method !== "GET") server.timeout(req, 0);
        return await handleDiscussionRequest(discussions, segments, url, req, streams.signal);
      }
      if (req.method === "GET") {
        // PR checks and capabilities call GitHub, which can outlast Bun's 10s idle timeout.
        if (segments[3] === "pr") server.timeout(req, 0);
        return await handleApiGet(
          options,
          runsRoot,
          dispatcher,
          pushService,
          segments,
          url,
          openEvents,
        );
      }
      // Merge and sync can outlast Bun's 10s idle timeout.
      server.timeout(req, 0);
      return await handleApiPost(dispatcher, push, segments, req);
    } catch (err) {
      if (err instanceof UiApiError) return jsonError(err.status, err.message);
      return jsonError(500, "Internal server error");
    }
  };

  // One `/:s0/:s1/...` route per depth, so that `handle` receives the raw path segments.
  const routes = Object.fromEntries(
    Array.from({ length: MAX_ROUTE_SEGMENTS }, (_, depth) => [
      Array.from({ length: depth + 1 }, (_, i) => `/:s${i}`).join(""),
      handle,
    ]),
  );
  const server = Bun.serve({
    port: options.port ?? 4242,
    hostname: host,
    routes,
    fetch: handle,
  });
  const port = server.port!;
  syncPushWatcher();

  const { promise: closed, resolve: markClosed } = Promise.withResolvers<void>();
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener("abort", stop);
    streams.abort();
    void discussionRunner.abortAll();
    server.stop(true);
    markClosed();
  };
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop);

  return { server, host, port, url: formatUiUrl(host, port), stop, closed };
}
