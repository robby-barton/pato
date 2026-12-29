/**
 * Read-only HTTP API and static asset server for `pato ui`.
 * Only `GET` (plus `HEAD` for assets) is served; nothing here mutates runs or repositories.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createUiEventsResponse } from "./events.ts";
import { getUiTaskLogs, listUiRunLogs } from "./logs.ts";
import { getUiRunDetail, getUiRunDiff, listUiRuns, resolveUiRunsRoot, UiApiError } from "./runs.ts";

export interface StartUiServerOptions {
  port?: number;
  host?: string;
  staticDir?: string;
  runsDir?: string;
  globalConfigPath?: string;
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

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Pato UI</title></head>
<body>
<h1>Pato UI</h1>
<p>The Pato UI bundle (<code>dist/ui/index.html</code>) has not been built yet.</p>
<p>The read-only API is available:</p>
<ul>
<li><a href="/api/health">/api/health</a></li>
<li><a href="/api/runs">/api/runs</a></li>
</ul>
</body>
</html>
`;

function jsonError(status: number, error: string, headers?: Record<string, string>): Response {
  return Response.json({ error }, { status, headers });
}

function isTraversalSegment(segment: string): boolean {
  return segment === ".." || /[/\\\0]/.test(segment);
}

async function handleApi(
  runsRoot: string,
  segments: string[],
  url: URL,
  openEvents: (runId: string | undefined) => Response,
): Promise<Response> {
  const [, resource, id, sub, task, ...rest] = segments;
  const query = (name: string) => url.searchParams.get(name) ?? undefined;

  if (resource === "health" && id === undefined) return Response.json({ ok: true });
  if (resource === "events" && id === undefined) return openEvents(query("runId"));
  if (resource === "runs" && rest.length === 0) {
    if (id === undefined) return Response.json({ runs: listUiRuns(runsRoot) });
    if (sub === undefined) return Response.json(getUiRunDetail(runsRoot, id));
    if (sub === "logs") {
      if (task === undefined) return Response.json(listUiRunLogs(runsRoot, id));
      const filter = { role: query("role"), attempt: query("attempt") };
      return Response.json(getUiTaskLogs(runsRoot, id, task, filter));
    }
    if (sub === "diff" && task === undefined) {
      return Response.json(await getUiRunDiff(runsRoot, id, query("repo")));
    }
  }
  return jsonError(404, "Not found");
}

function isWithin(root: string, path: string): boolean {
  return path.startsWith(root + sep);
}

function serveStatic(staticDir: string, relPath: string): Response {
  if (!existsSync(join(staticDir, "index.html"))) {
    return new Response(PLACEHOLDER_HTML, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  const root = realpathSync(staticDir);
  const requested = resolve(root, relPath || "index.html");
  if (!isWithin(root, requested)) return jsonError(403, "Forbidden");
  let target: string;
  try {
    target = realpathSync(requested);
  } catch {
    return jsonError(404, "Not found");
  }
  // A symlink inside the static root may still point outside of it.
  if (!isWithin(root, target)) return jsonError(403, "Forbidden");
  if (!statSync(target).isFile()) return jsonError(404, "Not found");
  return new Response(Bun.file(target));
}

export function startUiServer(options: StartUiServerOptions = {}): UiServerHandle {
  const { host = "127.0.0.1", signal } = options;
  const staticDir =
    options.staticDir ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/ui");
  const runsRoot = resolveUiRunsRoot(options);
  const streams = new AbortController();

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
    const allowed = isApi ? ["GET"] : ["GET", "HEAD"];
    if (!allowed.includes(req.method)) {
      return jsonError(405, "Method not allowed", { Allow: allowed.join(", ") });
    }
    const openEvents = (runId: string | undefined): Response => {
      const response = createUiEventsResponse(runsRoot, runId, { signal: streams.signal });
      // Bun closes idle connections after 10s by default.
      server.timeout(req, 0);
      return response;
    };
    try {
      return isApi
        ? await handleApi(runsRoot, segments, url, openEvents)
        : serveStatic(staticDir, segments.join("/"));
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

  const { promise: closed, resolve: markClosed } = Promise.withResolvers<void>();
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    signal?.removeEventListener("abort", stop);
    streams.abort();
    server.stop(true);
    markClosed();
  };
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop);

  const urlHost = host.includes(":") ? `[${host}]` : host;
  return { server, host, port, url: `http://${urlHost}:${port}`, stop, closed };
}
