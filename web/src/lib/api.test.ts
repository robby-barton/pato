import { afterEach, describe, expect, test } from "bun:test";
import {
  ApiError,
  abortDiscussion,
  abortRun,
  approveRun,
  createDiscussion,
  createRunPr,
  deleteDiscussion,
  extractApiErrorMessage,
  fetchDiscussion,
  fetchDiscussions,
  fetchHealth,
  fetchRepos,
  fetchRunDetail,
  fetchRunDiff,
  fetchRunLogs,
  fetchRunPrCapabilities,
  fetchRunPrChecks,
  fetchRuns,
  fetchTaskLogs,
  fetchUiConfig,
  getPushPublicKey,
  mergeRun,
  mergeRunPr,
  planRun,
  pruneRuns,
  renameDiscussion,
  sendDiscussionMessage,
  sendTestPush,
  streamSynthesizeDiscussion,
  subscribePush,
  syncRunAction,
  synthesizeDiscussion,
  unsubscribePush,
} from "./api.ts";
import { formatBytes, formatRelativeTime, formatStatusLabel, formatTimestamp } from "./format.ts";

const realFetch = globalThis.fetch;
let calls: Array<{ url: string; init: RequestInit | undefined }> = [];

/** `fetch` is the boundary: record each request and answer with a canned response. */
function stubFetch(respond: () => Response): void {
  calls = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return respond();
  }) as typeof fetch;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("api", () => {
  test("calls each GET endpoint with the signal and returns the parsed body", async () => {
    stubFetch(() => Response.json({ ok: true }));
    const { signal } = new AbortController();

    expect(await fetchHealth(signal)).toEqual({ ok: true });
    await fetchRuns(signal);
    await fetchRunDetail("run-1", signal);
    await fetchRunLogs("run-1", signal);
    await fetchTaskLogs("run-1", "t2", undefined, signal);

    expect(calls.map((call) => call.url)).toEqual([
      "/api/health",
      "/api/runs",
      "/api/runs/run-1",
      "/api/runs/run-1/logs",
      "/api/runs/run-1/logs/t2",
    ]);
    for (const { init } of calls) {
      expect(init?.signal).toBe(signal);
      expect(init?.method).toBeUndefined();
    }
  });

  test("fetchUiConfig GETs /api/config with the signal and returns the body", async () => {
    stubFetch(() => Response.json({ auto_approve: true, auto_pr: false }));
    const { signal } = new AbortController();

    expect(await fetchUiConfig(signal)).toEqual({ auto_approve: true, auto_pr: false });

    expect(calls.map((call) => call.url)).toEqual(["/api/config"]);
    expect(calls[0]?.init?.method).toBeUndefined();
    expect(calls[0]?.init?.signal).toBe(signal);
  });

  test("fetchRepos GETs /api/repos with the signal and returns the repos", async () => {
    const body = {
      repos: [
        {
          name: "zeta",
          path: "/home/dev/src/zeta",
          displayPath: "~/src/zeta",
          isRecent: true,
          lastUsedAt: "2026-01-02T03:04:05.000Z",
        },
        { name: "alpha", path: "/work/alpha", displayPath: "/work/alpha", isRecent: false },
      ],
    };
    stubFetch(() => Response.json(body));
    const { signal } = new AbortController();

    expect(await fetchRepos(signal)).toEqual(body);

    expect(calls.map((call) => call.url)).toEqual(["/api/repos"]);
    expect(calls[0]?.init?.method).toBeUndefined();
    expect(calls[0]?.init?.signal).toBe(signal);
  });

  test("fetchRepos throws ApiError on a non-2xx response", async () => {
    stubFetch(() => Response.json({ error: "Invalid global config" }, { status: 500 }));

    const error = await fetchRepos().catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 500, message: "Invalid global config" });
  });

  test("fetchRunPrChecks GETs the encoded checks endpoint with the signal", async () => {
    const body = {
      run_id: "a/1 b",
      mergeable: false,
      status: "pending",
      reason: "wait",
      repos: [],
    };
    stubFetch(() => Response.json(body));
    const { signal } = new AbortController();

    expect(await fetchRunPrChecks("a/1 b", signal)).toEqual(body as never);

    expect(calls.map((call) => call.url)).toEqual(["/api/runs/a%2F1%20b/pr/checks"]);
    expect(calls[0]?.init?.method).toBeUndefined();
    expect(calls[0]?.init?.signal).toBe(signal);
  });

  test("fetchRunPrChecks throws ApiError on a non-2xx response", async () => {
    stubFetch(() => Response.json({ error: "Run has no pull request" }, { status: 409 }));

    const error = await fetchRunPrChecks("run-1").catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 409, message: "Run has no pull request" });
  });

  test("fetchRunPrCapabilities GETs the encoded capabilities endpoint with the signal", async () => {
    const { signal } = new AbortController();

    for (const canAdmin of [true, false]) {
      stubFetch(() => Response.json({ canAdmin }));

      expect(await fetchRunPrCapabilities("a/1 b?c", signal)).toEqual({ canAdmin });

      expect(calls.map((call) => call.url)).toEqual(["/api/runs/a%2F1%20b%3Fc/pr/capabilities"]);
      expect(calls[0]?.init?.method).toBeUndefined();
      expect(calls[0]?.init?.signal).toBe(signal);
    }
  });

  test("fetchRunPrCapabilities throws ApiError on a non-2xx response", async () => {
    stubFetch(() => Response.json({ error: 'Run "nope" not found' }, { status: 404 }));

    const error = await fetchRunPrCapabilities("nope").catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, message: 'Run "nope" not found' });
  });

  test("encodes run and task IDs and appends only the given filters", async () => {
    stubFetch(() => Response.json({}));

    await fetchRunDetail("a b?c#d");
    await fetchRunLogs("x%y");
    await fetchTaskLogs("r/1", "t&2", { role: "reviewer", attempt: 3 });
    await fetchTaskLogs("r", "t", { role: "gate" });
    await fetchTaskLogs("r", "t", { attempt: 2 });

    expect(calls.map((call) => call.url)).toEqual([
      "/api/runs/a%20b%3Fc%23d",
      "/api/runs/x%25y/logs",
      "/api/runs/r%2F1/logs/t%262?role=reviewer&attempt=3",
      "/api/runs/r/logs/t?role=gate",
      "/api/runs/r/logs/t?attempt=2",
    ]);
  });

  test("requests the run diff, optionally for one repo, with encoding and the signal", async () => {
    stubFetch(() => Response.json({ run_id: "run-1", diffs: [] }));
    const { signal } = new AbortController();

    expect(await fetchRunDiff("run-1")).toEqual({ run_id: "run-1", diffs: [] });
    await fetchRunDiff("run-1", "web");
    await fetchRunDiff("r/1", "api&docs", signal);

    expect(calls.map((call) => call.url)).toEqual([
      "/api/runs/run-1/diff",
      "/api/runs/run-1/diff?repo=web",
      "/api/runs/r%2F1/diff?repo=api%26docs",
    ]);
    expect(calls[2]?.init?.signal).toBe(signal);
  });

  test("throws ApiError with the status and server message", async () => {
    stubFetch(() => Response.json({ error: 'Run "nope" not found' }, { status: 404 }));

    const error = await fetchRunDetail("nope").catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 404, message: 'Run "nope" not found' });
  });

  test("falls back to the status when the error body is not an API error", async () => {
    for (const respond of [
      () => new Response("<h1>Bad gateway</h1>", { status: 502 }),
      () => Response.json(null, { status: 502 }),
      () => Response.json({ error: { code: 1 } }, { status: 502 }),
    ]) {
      stubFetch(respond);
      const error = await fetchRuns().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 502, message: "Request failed with status 502" });
    }
  });
});

describe("api mutations", () => {
  const sent = () =>
    calls.map(({ url, init }) => ({
      url,
      method: init?.method,
      contentType: new Headers(init?.headers).get("Content-Type"),
      body: JSON.parse(String(init?.body)) as unknown,
    }));
  const post = (url: string, body: unknown) => ({
    url,
    method: "POST",
    contentType: "application/json",
    body,
  });

  test("POSTs JSON to each endpoint with encoded IDs, options, and the signal", async () => {
    stubFetch(() => Response.json({ ok: true }));
    const { signal } = new AbortController();
    const sync = {
      strategy: "merge",
      repo: "web",
      resolve: false,
      runGates: true,
      dryRun: false,
    } as const;
    const prune = { dryRun: true, includeFailed: false, olderThan: "7d", keep: 3 };

    expect(await approveRun("a/1", signal)).toMatchObject({ ok: true });
    await syncRunAction("s?2", sync, signal);
    await mergeRun("m#3", { squash: true, resolve: false }, signal);
    await abortRun("x y", signal);
    await pruneRuns(prune, signal);

    expect(sent()).toEqual([
      post("/api/runs/a%2F1/approve", {}),
      post("/api/runs/s%3F2/sync", sync),
      post("/api/runs/m%233/merge", { squash: true, resolve: false }),
      post("/api/runs/x%20y/abort", {}),
      post("/api/runs/prune", prune),
    ]);
    for (const { init } of calls) expect(init?.signal).toBe(signal);
  });

  test("planRun POSTs the request with the signal and returns the 202 body", async () => {
    const accepted = {
      ok: true,
      status: "planning",
      run_id: "20260102-030405-add-search",
      repo: "/work/app",
      base_branch: "develop",
      feature_branch: "feat/add-search",
    } as const;
    stubFetch(() => Response.json(accepted, { status: 202 }));
    const { signal } = new AbortController();
    const request = {
      prompt: "Add search",
      repo: "/work/app",
      base: "develop",
      thinking: "xhigh",
    } as const;

    expect(await planRun(request, signal)).toEqual(accepted);

    expect(sent()).toEqual([post("/api/runs/plan", request)]);
    expect(calls[0]?.init?.signal).toBe(signal);
  });

  test("planRun sends an explicit autoApprove override of either value", async () => {
    stubFetch(() => Response.json({ ok: true }, { status: 202 }));

    await planRun({ prompt: "Add search", repo: "/work/app", autoApprove: true });
    await planRun({ prompt: "Add filters", repo: "/work/web", autoApprove: false });

    expect(sent()).toEqual([
      post("/api/runs/plan", { prompt: "Add search", repo: "/work/app", autoApprove: true }),
      post("/api/runs/plan", { prompt: "Add filters", repo: "/work/web", autoApprove: false }),
    ]);
  });

  test("planRun sends an explicit autoPr override of either value", async () => {
    stubFetch(() => Response.json({ ok: true }, { status: 202 }));

    await planRun({ prompt: "Add search", repo: "/work/app", autoPr: true });
    await planRun({ prompt: "Add filters", repo: "/work/web", autoPr: false });

    expect(sent()).toEqual([
      post("/api/runs/plan", { prompt: "Add search", repo: "/work/app", autoPr: true }),
      post("/api/runs/plan", { prompt: "Add filters", repo: "/work/web", autoPr: false }),
    ]);
  });

  test("planRun throws ApiError with the server message or the status fallback", async () => {
    const json = (status: number, error: string) => () => Response.json({ error }, { status });
    for (const [status, respond, message] of [
      [400, json(400, "prompt is required"), "prompt is required"],
      [415, json(415, "Expected JSON"), "Expected JSON"],
      [500, json(500, "Planner crashed"), "Planner crashed"],
      [400, json(400, "  "), "Request failed with status 400"],
      [500, () => new Response("<h1>oops</h1>", { status: 500 }), "Request failed with status 500"],
    ] as const) {
      stubFetch(respond);

      const error = await planRun({ prompt: "Add search", repo: "/work/app" }).catch(
        (err: unknown) => err,
      );

      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, message });
    }
  });

  test("createRunPr and mergeRunPr POST their options to the PR endpoints", async () => {
    stubFetch(() => Response.json({ ok: true }));
    const { signal } = new AbortController();
    const create = { draft: true, title: "Add search", remote: "fork" };
    const merge = { method: "rebase", deleteBranch: false, remote: "upstream" } as const;

    expect(await createRunPr("a/1", create, signal)).toMatchObject({ ok: true });
    expect(await mergeRunPr("m#3", merge, signal)).toMatchObject({ ok: true });

    expect(sent()).toEqual([
      post("/api/runs/a%2F1/pr", create),
      post("/api/runs/m%233/pr/merge", merge),
    ]);
    for (const { init } of calls) expect(init?.signal).toBe(signal);
  });

  test("mergeRunPr forwards admin: true in the POST body", async () => {
    stubFetch(() => Response.json({ ok: true }));
    const merge = { method: "merge", deleteBranch: true, admin: true } as const;

    await mergeRunPr("m/4 x", merge);

    expect(sent()).toEqual([post("/api/runs/m%2F4%20x/pr/merge", merge)]);
  });

  test("sends an empty JSON object when options are omitted", async () => {
    stubFetch(() => Response.json({ ok: true }));

    await syncRunAction("run-1");
    await mergeRun("run-1");
    await pruneRuns();
    await createRunPr("run-1");
    await mergeRunPr("run-1");

    expect(sent()).toEqual([
      post("/api/runs/run-1/sync", {}),
      post("/api/runs/run-1/merge", {}),
      post("/api/runs/prune", {}),
      post("/api/runs/run-1/pr", {}),
      post("/api/runs/run-1/pr/merge", {}),
    ]);
  });

  test("every mutation throws ApiError with the exact server message", async () => {
    const message =
      'Cannot merge run "r": working tree at /tmp/repo is not clean; commit or stash local changes first';
    stubFetch(() => Response.json({ error: message }, { status: 409 }));

    for (const mutate of [
      () => approveRun("r"),
      () => syncRunAction("r"),
      () => mergeRun("r"),
      () => abortRun("r"),
      () => pruneRuns(),
      () => createRunPr("r"),
      () => mergeRunPr("r"),
    ]) {
      const error = await mutate().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 409, message });
    }
  });

  test("falls back to the status for non-JSON or blank error bodies", async () => {
    for (const respond of [
      () => new Response("Unsupported media type", { status: 415 }),
      () => new Response(null, { status: 415 }),
      () => Response.json({ error: "" }, { status: 415 }),
      () => Response.json({ error: "   " }, { status: 415 }),
    ]) {
      stubFetch(respond);
      const error = await mergeRun("r").catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 415, message: "Request failed with status 415" });
    }
  });

  test("extractApiErrorMessage accepts only a non-empty string error", () => {
    expect(extractApiErrorMessage(409, { error: "Run is locked" })).toBe("Run is locked");
    for (const body of [null, undefined, "boom", {}, { error: 7 }, { error: "" }]) {
      expect(extractApiErrorMessage(500, body)).toBe("Request failed with status 500");
    }
  });
});

describe("api discussions", () => {
  const sent = () =>
    calls.map(({ url, init }) => ({
      url,
      method: init?.method ?? "GET",
      contentType: new Headers(init?.headers).get("Content-Type"),
      body: init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown),
    }));
  const get = (url: string) => ({ url, method: "GET", contentType: null, body: undefined });
  const json = (method: string, url: string, body?: unknown) => ({
    url,
    method,
    contentType: "application/json",
    body,
  });

  test("fetchDiscussions sends only the given filters, encoded", async () => {
    stubFetch(() => Response.json({ discussions: [] }));
    const { signal } = new AbortController();

    expect(await fetchDiscussions()).toEqual({ discussions: [] });
    await fetchDiscussions({ repoPath: "/work/a&b c" }, signal);
    await fetchDiscussions({ runId: "r/1" });
    await fetchDiscussions({ scope: "repo" });
    await fetchDiscussions({ scope: "general" });
    await fetchDiscussions({ repoPath: "/work/app", runId: "r2", scope: "run" });

    expect(sent()).toEqual([
      get("/api/discussions"),
      get("/api/discussions?repoPath=%2Fwork%2Fa%26b+c"),
      get("/api/discussions?runId=r%2F1"),
      get("/api/discussions?scope=repo"),
      get("/api/discussions?scope=general"),
      get("/api/discussions?repoPath=%2Fwork%2Fapp&runId=r2&scope=run"),
    ]);
    expect(calls[1]?.init?.signal).toBe(signal);
  });

  test("calls each discussion endpoint with the method, encoded ID, body, and signal", async () => {
    stubFetch(() => Response.json({ ok: true }));
    const { signal } = new AbortController();
    const input = { scope: "run", runId: "r1", initialMessage: "Why did it fail?" } as const;

    expect(await fetchDiscussion("a/1", signal)).toMatchObject({ ok: true });
    await createDiscussion(input, signal);
    await renameDiscussion("b?2", "New title", signal);
    await deleteDiscussion("c#3", signal);
    await sendDiscussionMessage("d 4", "Hello", signal);
    await abortDiscussion("e%5", signal);
    await synthesizeDiscussion("f&6", "revise", signal);

    expect(sent()).toEqual([
      get("/api/discussions/a%2F1"),
      json("POST", "/api/discussions", input),
      json("PATCH", "/api/discussions/b%3F2", { title: "New title" }),
      json("DELETE", "/api/discussions/c%233"),
      json("POST", "/api/discussions/d%204/messages", { content: "Hello" }),
      json("POST", "/api/discussions/e%255/abort", {}),
      json("POST", "/api/discussions/f%266/synthesize", { target: "revise" }),
    ]);
    for (const { init } of calls) expect(init?.signal).toBe(signal);
  });

  test("createDiscussion posts a general discussion without a repository", async () => {
    stubFetch(() => Response.json({ id: "d1", scope: "general" }, { status: 201 }));
    const input = { scope: "general", initialMessage: "Naming ideas?" } as const;

    expect(await createDiscussion(input)).toMatchObject({ scope: "general" });

    expect(sent()).toEqual([json("POST", "/api/discussions", input)]);
  });

  test("planRun sends the discussion ID and returns the linked response", async () => {
    stubFetch(() => Response.json({ ok: true, discussion_id: "d1" }, { status: 202 }));
    const request = { prompt: "Add search", repo: "/work/app", discussionId: "d1" };

    expect(await planRun(request)).toMatchObject({ discussion_id: "d1" });

    expect(sent()).toEqual([json("POST", "/api/runs/plan", request)]);
  });

  test("every discussion call throws ApiError with the server message", async () => {
    const message = "A turn is already running for this discussion";
    stubFetch(() => Response.json({ error: message }, { status: 409 }));

    for (const call of [
      () => fetchDiscussions(),
      () => fetchDiscussion("d"),
      () => createDiscussion({ scope: "repo", repoPath: "/work/app" }),
      () => renameDiscussion("d", "Title"),
      () => deleteDiscussion("d"),
      () => sendDiscussionMessage("d", "Hi"),
      () => abortDiscussion("d"),
      () => synthesizeDiscussion("d", "plan"),
      () => planRun({ prompt: "p", repo: "/work/app", discussionId: "d" }),
    ]) {
      const error = await call().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status: 409, message });
    }
  });
});

describe("api push", () => {
  const endpoint = "https://push.example.com/send/device-1";

  test("getPushPublicKey GETs the public key with the signal", async () => {
    const body = { enabled: true, publicKey: "BPublicKey" };
    stubFetch(() => Response.json(body));
    const { signal } = new AbortController();

    expect(await getPushPublicKey(signal)).toEqual(body);

    expect(calls.map((call) => call.url)).toEqual(["/api/push/public-key"]);
    expect(calls[0]?.init?.method).toBeUndefined();
    expect(calls[0]?.init?.signal).toBe(signal);
  });

  test("POSTs JSON to the subscribe, unsubscribe, and test endpoints", async () => {
    const { signal } = new AbortController();
    const subscription = {
      endpoint,
      expirationTime: null,
      keys: { p256dh: "client-public-key", auth: "client-auth-secret" },
    };
    const responses = [
      { ok: true, subscribed: true },
      { ok: true, removed: false },
      { sent: 3, failed: 2, pruned: 1 },
      { sent: 5, failed: 0, pruned: 0 },
    ];
    let next = 0;
    stubFetch(() => Response.json(responses[next++]));

    expect([
      await subscribePush(subscription, signal),
      await unsubscribePush(endpoint, signal),
      await sendTestPush(endpoint, signal),
      await sendTestPush(undefined, signal),
    ]).toEqual(responses);

    expect(
      calls.map(({ url, init }) => [url, init?.method, JSON.parse(String(init?.body))]),
    ).toEqual([
      ["/api/push/subscribe", "POST", subscription],
      ["/api/push/unsubscribe", "POST", { endpoint }],
      ["/api/push/test", "POST", { endpoint }],
      ["/api/push/test", "POST", {}],
    ]);
    for (const { init } of calls) {
      expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
      expect(init?.signal).toBe(signal);
    }
  });
});

describe("streamSynthesizeDiscussion", () => {
  /** An event stream delivered in exactly the given network chunks. */
  function sse(chunks: Array<string | Uint8Array>): Response {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
        }
        controller.close();
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }

  async function stream(response: Response) {
    stubFetch(() => response);
    const events: Array<[string, string]> = [];
    const result = await streamSynthesizeDiscussion("d/1", "revise", {
      onStatus: (phase) => events.push(["status", phase]),
      onDelta: (delta) => events.push(["delta", delta]),
    });
    return { result, events };
  }

  test("POSTs the target, accepting an event stream", async () => {
    stubFetch(() => sse(['event: done\ndata: {"prompt":"p"}\n\n']));
    const { signal } = new AbortController();

    await streamSynthesizeDiscussion("d/1", "revise", { signal });

    const [call] = calls;
    expect(call?.url).toBe("/api/discussions/d%2F1/synthesize");
    expect(call?.init?.method).toBe("POST");
    expect(new Headers(call?.init?.headers).get("Accept")).toBe("text/event-stream");
    expect(new Headers(call?.init?.headers).get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(call?.init?.body))).toEqual({ target: "revise" });
    expect(call?.init?.signal).toBe(signal);
  });

  test.each([
    ["LF", "\n"],
    ["CRLF", "\r\n"],
  ])("parses %s frames split at every byte", async (_name, eol) => {
    const text = [
      ": keep-alive",
      "",
      "event: status",
      'data: {"phase":"thinking"}',
      "",
      "event: delta",
      'data: {"delta":"Café \\n"}',
      "",
      "event: status",
      'data: {"phase":"writing"}',
      "",
      "event: done",
      'data: {"prompt":"Final","title":"Title"}',
      "",
      "",
    ].join(eol);
    const bytes = new TextEncoder().encode(text);
    const response = sse(Array.from(bytes, (byte) => Uint8Array.of(byte)));

    expect(await stream(response)).toEqual({
      result: { prompt: "Final", title: "Title" },
      events: [
        ["status", "thinking"],
        ["delta", "Café \n"],
        ["status", "writing"],
      ],
    });
    expect(response.body?.locked).toBe(false);
  });

  test("returns a plain JSON response as is", async () => {
    expect(await stream(Response.json({ prompt: "Whole", title: "T" }))).toEqual({
      result: { prompt: "Whole", title: "T" },
      events: [],
    });
  });

  test.each([
    [409, "TURN_IN_PROGRESS"],
    [500, "spawn failed"],
  ])("throws ApiError for a %d JSON response", async (status, message) => {
    const failure = stream(Response.json({ error: message }, { status }));

    await expect(failure).rejects.toBeInstanceOf(ApiError);
    await expect(failure).rejects.toMatchObject({ status, message });
  });

  test("throws ApiError for a mid-stream error event", async () => {
    const response = sse([
      'event: delta\ndata: {"delta":"Half"}\n\n',
      'event: error\ndata: {"error":"model overloaded"}\n\n',
    ]);

    await expect(stream(response)).rejects.toMatchObject({
      name: "ApiError",
      status: 500,
      message: "model overloaded",
    });
    expect(response.body?.locked).toBe(false);
  });

  test("throws ApiError when the stream ends without a done event", async () => {
    // The last frame lacks its terminating blank line, so it never arrived in full.
    const response = sse(['event: delta\ndata: {"delta":"Half"}\n\nevent: done\ndata: {"pro']);

    await expect(stream(response)).rejects.toMatchObject({
      name: "ApiError",
      status: 500,
      message: "Synthesis stream ended before completing",
    });
    expect(response.body?.locked).toBe(false);
  });
});

describe("format", () => {
  test("formatTimestamp renders zero-padded local time", () => {
    const iso = new Date(2026, 0, 2, 3, 4, 5).toISOString();
    expect(formatTimestamp(iso)).toBe("2026-01-02 03:04:05");
    for (const missing of [null, undefined, "", "not a date"]) {
      expect(formatTimestamp(missing)).toBe("-");
    }
  });

  test("formatRelativeTime picks the largest whole unit", () => {
    const now = Date.parse("2026-03-10T12:00:00Z");
    const ago = (seconds: number) =>
      formatRelativeTime(new Date(now - seconds * 1000).toISOString(), now);

    expect([ago(-30), ago(59), ago(60), ago(3599)]).toEqual([
      "just now",
      "just now",
      "1m ago",
      "59m ago",
    ]);
    expect([ago(3600), ago(86399), ago(86400), ago(86400 * 45)]).toEqual([
      "1h ago",
      "23h ago",
      "1d ago",
      "45d ago",
    ]);
    expect(formatRelativeTime(null, now)).toBe("-");
  });

  test("formatBytes switches units at binary boundaries", () => {
    expect([0, 1023, 1024, 1536, 5 * 1024 ** 2, 3 * 1024 ** 3].map(formatBytes)).toEqual([
      "0 B",
      "1023 B",
      "1.0 KB",
      "1.5 KB",
      "5.0 MB",
      "3.0 GB",
    ]);
    expect([-1, Number.NaN].map(formatBytes)).toEqual(["-", "-"]);
  });

  test("formatStatusLabel title-cases snake_case statuses", () => {
    expect(["merged", "awaiting_approval", "e2e_gates"].map(formatStatusLabel)).toEqual([
      "Merged",
      "Awaiting Approval",
      "E2E Gates",
    ]);
  });
});
