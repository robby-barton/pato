import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/engine/git.ts";
import { type StateFileInput, StateFileSchema } from "../src/schemas.ts";
import {
  clearEmbeddedUiAssets,
  getEmbeddedUiAssets,
  registerEmbeddedUiAssets,
} from "../src/ui/embedded-assets.ts";
import {
  getMissingUiBundleWarning,
  hasUiBundle,
  resolveUiStaticDir,
  type StartUiServerOptions,
  startUiServer,
  type UiServerHandle,
} from "../src/ui/server.ts";

const RUN_ID = "20260301-000000-modern-run";
const LEGACY_ID = "20260101-000000-legacy-run";

const tempDirs: string[] = [];
const handles: UiServerHandle[] = [];

afterEach(() => {
  clearEmbeddedUiAssets();
  for (const handle of handles.splice(0)) handle.stop();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pato-ui-server-"));
  tempDirs.push(dir);
  return dir;
}

function start(options: StartUiServerOptions): UiServerHandle {
  const handle = startUiServer({ port: 0, host: "127.0.0.1", ...options });
  handles.push(handle);
  return handle;
}

async function get(handle: UiServerHandle, path: string, init?: RequestInit) {
  const res = await fetch(`${handle.url}${path}`, init);
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function getJson(handle: UiServerHandle, path: string, init?: RequestInit) {
  const res = await get(handle, path, init);
  return { status: res.status, body: JSON.parse(res.text) };
}

/** Status of a request sent verbatim: `fetch` resolves `..` and `%2e%2e` before sending. */
function rawStatus(handle: UiServerHandle, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    let response = "";
    const socket = connect(handle.port, handle.host, () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    });
    socket.on("data", (chunk) => {
      response += chunk;
    });
    socket.on("error", reject);
    socket.on("close", () => resolve(Number(response.split(" ")[1])));
  });
}

async function git(repo: string, ...args: string[]): Promise<void> {
  expect((await runGit(args, repo)).exitCode).toBe(0);
}

/** Repo whose `branch` adds `<name>.txt` on top of `main`. */
async function initRepo(branch: string, name: string): Promise<string> {
  const repo = tempDir();
  await git(repo, "init", "-b", "main");
  await git(repo, "config", "user.name", "Pato Test");
  await git(repo, "config", "user.email", "pato@example.com");
  const commit = async (file: string) => {
    writeFileSync(join(repo, file), `content of ${file}\n`);
    await git(repo, "add", "-A");
    await git(repo, "commit", "-m", file);
  };
  await commit("README.md");
  await git(repo, "checkout", "-b", branch);
  await commit(`${name}.txt`);
  await git(repo, "checkout", "main");
  return repo;
}

function writeRun(
  runsRoot: string,
  runId: string,
  state: Partial<StateFileInput>,
  tasksFile: Record<string, unknown>,
  logs: Record<string, string> = {},
): void {
  const runDir = join(runsRoot, runId);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  const parsed = StateFileSchema.parse({
    run_id: runId,
    status: "awaiting_approval",
    pid: null,
    tasks: {},
    ...state,
  });
  writeFileSync(join(runDir, "state.json"), JSON.stringify(parsed));
  writeFileSync(join(runDir, "tasks.json"), JSON.stringify({ run_id: runId, ...tasksFile }));
  writeFileSync(join(runDir, "spec.md"), `# Goal of ${runId}\n`);
  for (const [filename, content] of Object.entries(logs)) {
    writeFileSync(join(runDir, "logs", filename), content);
  }
}

describe("API routes", () => {
  let handle: UiServerHandle;

  beforeEach(async () => {
    const runsDir = tempDir();
    const apiRepo = await initRepo("feat/api", "endpoint");
    const webRepo = await initRepo("feat/web", "widget");
    writeRun(
      runsDir,
      RUN_ID,
      {
        started_at: "2026-03-01T00:00:00.000Z",
        updated_at: "2026-03-02T00:00:00.000Z",
        repos: {
          api: { path: apiRepo, base_branch: "main", feature_branch: "feat/api" },
          web: { path: webRepo, base_branch: "main", feature_branch: "feat/web" },
        },
      },
      {
        base_branch: "main",
        feature_branch: "feat/api",
        tasks: [
          {
            id: "t1",
            title: "One",
            instructions: "Do one",
            approach_and_constraints: ["Keep it small"],
          },
          { id: "t2", title: "Two", instructions: "Do two", depends_on: ["t1"] },
        ],
      },
      {
        "t1.builder.1.jsonl": `${JSON.stringify({ type: "session" })}\n`,
        "t1.builder.2.jsonl": "",
        "t1.reviewer.2.jsonl": "",
        "t2.builder.1.jsonl": "",
      },
    );
    writeRun(
      runsDir,
      LEGACY_ID,
      {
        started_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
        repo_root: apiRepo,
      },
      {
        base_branch: "main",
        feature_branch: "feat/api",
        tasks: [{ id: "t1", title: "Old", instructions: "Do old" }],
      },
    );
    handle = start({ runsDir });
  });

  test("reports health and lists runs newest-first", async () => {
    expect(await getJson(handle, "/api/health")).toEqual({ status: 200, body: { ok: true } });

    const { status, body } = await getJson(handle, "/api/runs");
    expect(status).toBe(200);
    expect(body.runs.map((run: { id: string }) => run.id)).toEqual([RUN_ID, LEGACY_ID]);
    expect(body.runs[0]).toMatchObject({ goal: `Goal of ${RUN_ID}`, wave_count: 2 });
  });

  test("returns run detail, including legacy runs without approach_and_constraints", async () => {
    const modern = await getJson(handle, `/api/runs/${RUN_ID}`);
    expect(modern.status).toBe(200);
    expect(modern.body.id).toBe(RUN_ID);
    expect(modern.body.tasks_file.tasks[0].approach_and_constraints).toEqual(["Keep it small"]);

    const legacy = await getJson(handle, `/api/runs/${LEGACY_ID}`);
    expect(legacy.status).toBe(200);
    expect(legacy.body.goal).toBe(`Goal of ${LEGACY_ID}`);
    expect(legacy.body.tasks_file.tasks[0].title).toBe("Old");
    expect(legacy.body.tasks_file.tasks[0]).not.toHaveProperty("approach_and_constraints");
  });

  test("lists run logs and filters task logs by role and attempt", async () => {
    const list = await getJson(handle, `/api/runs/${RUN_ID}/logs`);
    expect(list.status).toBe(200);
    expect(list.body.logs).toHaveLength(4);

    const names = async (query: string) => {
      const { status, body } = await getJson(handle, `/api/runs/${RUN_ID}/logs/t1${query}`);
      expect(status).toBe(200);
      return body.logs.map((log: { filename: string }) => log.filename);
    };
    expect(await names("")).toEqual([
      "t1.builder.1.jsonl",
      "t1.builder.2.jsonl",
      "t1.reviewer.2.jsonl",
    ]);
    expect(await names("?role=builder")).toEqual(["t1.builder.1.jsonl", "t1.builder.2.jsonl"]);
    expect(await names("?attempt=2")).toEqual(["t1.builder.2.jsonl", "t1.reviewer.2.jsonl"]);
    expect(await names("?role=reviewer&attempt=2")).toEqual(["t1.reviewer.2.jsonl"]);

    const parsed = await getJson(handle, `/api/runs/${RUN_ID}/logs/t1?role=builder&attempt=1`);
    expect(parsed.body.logs[0].entries[0]).toMatchObject({ index: 0, type: "session" });
  });

  test("returns diffs for every repo, or only the ?repo= one", async () => {
    const all = await getJson(handle, `/api/runs/${RUN_ID}/diff`);
    expect(all.status).toBe(200);
    expect(all.body.diffs.map((d: { repo: string }) => d.repo)).toEqual(["api", "web"]);
    expect(all.body.diffs[0].diff).toContain("+content of endpoint.txt");
    expect(all.body.diffs[1].diff).toContain("+content of widget.txt");

    const web = await getJson(handle, `/api/runs/${RUN_ID}/diff?repo=web`);
    expect(web.status).toBe(200);
    expect(web.body.diffs).toHaveLength(1);
    expect(web.body.diffs[0]).toMatchObject({ repo: "web", available: true });
  });

  test("returns 404 JSON for unknown runs, tasks, repos, and routes", async () => {
    for (const path of [
      "/api",
      "/api/nope",
      "/api/health/extra",
      "/api/runs/no-such-run",
      "/api/runs/no-such-run/logs",
      "/api/runs/no-such-run/diff",
      `/api/runs/${RUN_ID}/nope`,
      `/api/runs/${RUN_ID}/logs/t99`,
      `/api/runs/${RUN_ID}/logs/t1/extra`,
      `/api/runs/${RUN_ID}/diff/extra`,
      `/api/runs/${RUN_ID}/diff?repo=nope`,
    ]) {
      const { status, body } = await getJson(handle, path);
      expect({ path, status }).toEqual({ path, status: 404 });
      expect(body.error).toBeString();
    }
  });

  test("returns 400 for invalid filters and repo names", async () => {
    for (const path of [
      `/api/runs/${RUN_ID}/logs/t1?attempt=0`,
      `/api/runs/${RUN_ID}/logs/t1?role=nope`,
      `/api/runs/${RUN_ID}/diff?repo=..%2Fx`,
      "/api/runs/%zz",
    ]) {
      expect({ path, status: (await get(handle, path)).status }).toEqual({ path, status: 400 });
    }
  });

  test.each([
    "/api/%2e%2e/health",
    "/api/runs/%2E%2E",
    "/api/runs/.%2e/logs",
    "/api/runs/../health",
    `/api/runs/${RUN_ID}/logs/%2e%2e`,
    "/api/runs/a%2fb",
    "/api/runs/a%5cb",
    "/api/runs/a\\b",
    "/api/runs/a%00",
    "/%2e%2e/api/health",
  ])("rejects traversal path %s with 400", async (path) => {
    expect(await rawStatus(handle, path)).toBe(400);
  });

  test("allows POST only on mutation routes and rejects other methods with 405", async () => {
    for (const method of ["POST", "PUT", "DELETE", "HEAD"]) {
      const res = await get(handle, "/api/runs", { method });
      expect({ method, status: res.status }).toEqual({ method, status: 405 });
      expect(res.headers.get("allow")).toBe(method === "POST" ? "GET" : "GET, POST");
    }
    const prune = await get(handle, "/api/runs/prune");
    expect(prune.status).toBe(405);
    expect(prune.headers.get("allow")).toBe("POST");

    expect(await getJson(handle, "/api/nope", { method: "POST" })).toEqual({
      status: 415,
      body: { error: "Content-Type must be application/json" },
    });
    const json = { method: "POST", headers: { "Content-Type": "application/json" } };
    expect(await getJson(handle, "/api/nope", json)).toEqual({
      status: 404,
      body: { error: "Not found" },
    });
  });
});

describe("GET /api/runs/:id/logs?file=", () => {
  const AGENT_LOG = "e2e.aaa111.builder.a1.jsonl";
  const GATE_LOG = "e2e.bbb222.gate.a2.log";
  let handle: UiServerHandle;

  beforeEach(() => {
    const runsDir = tempDir();
    writeRun(
      runsDir,
      RUN_ID,
      { started_at: "2026-03-01T00:00:00.000Z", updated_at: "2026-03-02T00:00:00.000Z" },
      { base_branch: "main", feature_branch: "feat/api", tasks: [] },
      {
        [AGENT_LOG]: `${JSON.stringify({ type: "session" })}\n`,
        [GATE_LOG]: "$ bun test\nexit 1\n",
        "daemon.log": "daemon up\n",
        "t1.builder.1.jsonl": "",
      },
    );
    handle = start({ runsDir });
  });

  const fileUrl = (file: string) => `/api/runs/${RUN_ID}/logs?file=${file}`;

  test("returns formatted JSONL and text E2E logs", async () => {
    const agent = await getJson(handle, fileUrl(AGENT_LOG));
    expect(agent.status).toBe(200);
    expect(agent.body.run_id).toBe(RUN_ID);
    expect(agent.body.log).toMatchObject({
      filename: AGENT_LOG,
      task: null,
      format: "jsonl",
      scope: "e2e",
      repo_key: "aaa111",
    });
    expect(agent.body.log.entries).toHaveLength(1);
    expect(agent.body.log.entries[0]).toMatchObject({ index: 0, type: "session" });
    expect(agent.body.log.entries[0].text).toEndWith("session started");

    const gate = await getJson(handle, fileUrl(GATE_LOG));
    expect(gate.status).toBe(200);
    expect(gate.body.log).toMatchObject({ format: "text", repo_key: "bbb222" });
    expect(gate.body.log.entries.map((entry: { text: string }) => entry.text)).toEqual([
      "$ bun test",
      "exit 1",
    ]);
  });

  test.each(["", "../state.json", "..%2fstate.json", "..%252fstate.json", "a/b", "a%5Cb"])(
    "rejects unsafe filename %p with 400",
    async (file) => {
      expect((await get(handle, fileUrl(file))).status).toBe(400);
    },
  );

  test.each(["daemon.log", "t1.builder.1.jsonl", "state.json", "e2e.aaa111.builder.a9.jsonl"])(
    "returns 404 for non-E2E or missing file %s",
    async (file) => {
      const { status, body } = await getJson(handle, fileUrl(file));
      expect(status).toBe(404);
      expect(body.error).toBeString();
    },
  );
});

describe("GET /api/config", () => {
  function startWithConfig(yaml?: string): UiServerHandle {
    const runsDir = tempDir();
    const globalConfigPath = join(runsDir, "config.yaml");
    if (yaml !== undefined) writeFileSync(globalConfigPath, yaml);
    return start({ runsDir, globalConfigPath });
  }

  test("reports auto_approve and auto_pr false by default", async () => {
    expect(await getJson(startWithConfig(), "/api/config")).toEqual({
      status: 200,
      body: { auto_approve: false, auto_pr: false },
    });
  });

  test("reports the global auto_approve setting without other config", async () => {
    const handle = startWithConfig(
      "engine:\n  auto_approve: true\n  worktree_root: /tmp/private\n",
    );
    expect(await getJson(handle, "/api/config")).toEqual({
      status: 200,
      body: { auto_approve: true, auto_pr: false },
    });
  });

  test("reports the global auto_pr setting without other config", async () => {
    const handle = startWithConfig("engine:\n  auto_pr: true\n  worktree_root: /tmp/private\n");
    expect(await getJson(handle, "/api/config")).toEqual({
      status: 200,
      body: { auto_approve: false, auto_pr: true },
    });
  });

  test("is read-only and has no sub-routes", async () => {
    const handle = startWithConfig();
    const post = await get(handle, "/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET"]);
    expect((await get(handle, "/api/config/extra")).status).toBe(404);
  });
});

describe("GET /api/repos", () => {
  test("lists recent repos first, then repo_roots repos alphabetically", async () => {
    const root = realpathSync(tempDir());
    const runsDir = tempDir();
    const repo = (name: string) => {
      mkdirSync(join(root, name, ".git"), { recursive: true });
      return join(root, name);
    };
    const [alpha, middle, zulu] = [repo("alpha"), repo("middle"), repo("zulu")];
    writeRun(
      runsDir,
      RUN_ID,
      {
        started_at: "2026-03-01T00:00:00.000Z",
        updated_at: "2026-03-02T00:00:00.000Z",
        repo_root: zulu,
      },
      { tasks: [] },
    );
    const globalConfigPath = join(runsDir, "config.yaml");
    writeFileSync(globalConfigPath, `repo_roots:\n  - ${root}\n`);

    const { status, body } = await getJson(start({ runsDir, globalConfigPath }), "/api/repos");

    expect(status).toBe(200);
    expect(body.repos).toMatchObject([
      { name: "zulu", path: zulu, isRecent: true, lastUsedAt: "2026-03-02T00:00:00.000Z" },
      { name: "alpha", path: alpha, isRecent: false },
      { name: "middle", path: middle, isRecent: false },
    ]);
  });

  test("returns the injected discoverRepos result", async () => {
    const repos = [{ name: "app", path: "/work/app", displayPath: "~/app", isRecent: false }];
    const handle = start({ runsDir: tempDir(), discoverRepos: () => repos });

    expect(await getJson(handle, "/api/repos")).toEqual({ status: 200, body: { repos } });
  });

  test("is read-only and has no sub-routes", async () => {
    const handle = start({ runsDir: tempDir(), discoverRepos: () => [] });
    const post = await get(handle, "/api/repos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect([post.status, post.headers.get("allow")]).toEqual([405, "GET"]);
    expect((await get(handle, "/api/repos/extra")).status).toBe(404);
  });
});

test("maps unexpected errors to a generic 500", async () => {
  const notADirectory = join(tempDir(), "file");
  writeFileSync(notADirectory, "x");

  expect(await getJson(start({ runsDir: notADirectory }), "/api/runs")).toEqual({
    status: 500,
    body: { error: "Internal server error" },
  });
});

describe("static assets", () => {
  test("resolves staticDir to dist/ui unless overridden", () => {
    expect(resolveUiStaticDir()).toBe(join(import.meta.dir, "..", "dist", "ui"));
    expect(resolveUiStaticDir("some/other-ui")).toBe("some/other-ui");
  });

  test.each(["missing", "without index.html"])(
    "serves a placeholder when staticDir is %s",
    async (kind) => {
      const dir = tempDir();
      const staticDir = kind === "missing" ? join(dir, "nope") : dir;
      const handle = start({ runsDir: tempDir(), staticDir });

      const res = await get(handle, "/");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(res.text).toContain("has not been built yet");
      expect(res.text).toContain("bun run ui:build");
      expect(res.text).toContain("/api/health");
      expect(res.text).toContain("/api/runs");
      expect(await rawStatus(handle, "/%2e%2e/secret")).toBe(400);
    },
  );

  test("serves files confined to staticDir", async () => {
    const parent = tempDir();
    const staticDir = join(parent, "ui");
    mkdirSync(join(staticDir, "assets"), { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<h1>built</h1>");
    writeFileSync(join(staticDir, "assets", "app name.js"), "console.log(1);");
    writeFileSync(join(parent, "secret.txt"), "top secret");
    symlinkSync(join(parent, "secret.txt"), join(staticDir, "leak.txt"));
    symlinkSync(parent, join(staticDir, "outside"));
    const handle = start({ runsDir: tempDir(), staticDir });

    const index = await get(handle, "/");
    expect(index).toMatchObject({ status: 200, text: "<h1>built</h1>" });
    expect(index.headers.get("content-type")).toContain("text/html");
    expect(index.headers.get("cache-control")).toBe("no-cache");
    const script = await get(handle, "/assets/app%20name.js");
    expect(script).toMatchObject({ status: 200, text: "console.log(1);" });
    expect(script.headers.get("content-type")).toContain("javascript");
    expect(await get(handle, "/index.html", { method: "HEAD" })).toMatchObject({
      status: 200,
      text: "",
    });

    for (const path of ["/nope.js", "/assets", "/assets/nope/deeper.js"]) {
      expect({ path, status: (await get(handle, path)).status }).toEqual({ path, status: 404 });
    }
    for (const path of ["/leak.txt", "/outside/secret.txt"]) {
      const res = await get(handle, path);
      expect({ path, status: res.status }).toEqual({ path, status: 403 });
      expect(res.text).not.toContain("top secret");
    }
    // A leading `//` must not turn the rest into an absolute filesystem path.
    expect(await rawStatus(handle, `/${join(parent, "secret.txt")}`)).toBe(403);
    for (const path of [
      "/%2e%2e/secret.txt",
      "/assets/../../secret.txt",
      "/..%2fsecret.txt",
      "/assets%5c..%5csecret.txt",
      "/index.html%00",
      "/%zz",
    ]) {
      expect({ path, status: await rawStatus(handle, path) }).toEqual({ path, status: 400 });
    }

    const post = await get(handle, "/", { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("allow")).toBe("GET, HEAD");
  });
});

test("serves index.html for client-side routes from staticDir", async () => {
  const staticDir = tempDir();
  mkdirSync(join(staticDir, "assets"));
  writeFileSync(join(staticDir, "index.html"), "<h1>spa</h1>");
  writeFileSync(join(staticDir, "assets", "index-abc.js"), "console.log(2);");
  const handle = start({ runsDir: tempDir(), staticDir });

  const route = await get(handle, "/runs/123");
  expect(route).toMatchObject({ status: 200, text: "<h1>spa</h1>" });
  expect(route.headers.get("content-type")).toContain("text/html");
  const asset = await get(handle, "/assets/index-abc.js");
  expect(asset.headers.get("content-type")).toContain("javascript");
  expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  for (const path of ["/sw.js", "/manifest.webmanifest", "/icons/nope", "/assets/nope"]) {
    expect({ path, status: (await get(handle, path)).status }).toEqual({ path, status: 404 });
  }
});

describe("embedded assets", () => {
  /** Registers one file per URL path, each containing its own URL path. */
  function registerAssets(): void {
    const dir = tempDir();
    // Bundler-style flat names, so that URL paths cannot be mistaken for disk paths.
    const files = {
      "index.html": "index-1.html",
      "/sw.js": "sw-2.js",
      "./manifest.webmanifest": "manifest-3.webmanifest",
      "icons\\apple-touch-icon.png": "icon-4.png",
      "/assets/index-abc.js": "index-5.js",
    };
    registerEmbeddedUiAssets(
      Object.fromEntries(
        Object.entries(files).map(([key, filename]) => {
          writeFileSync(join(dir, filename), `embedded ${filename}`);
          return [key, join(dir, filename)];
        }),
      ),
    );
  }

  test("normalizes keys to URL paths and stores a copy until cleared", () => {
    const assets = { "index.html": "/a", "/sw.js": "/b", "./icons\\icon.png": "/c" };
    registerEmbeddedUiAssets(assets);
    assets["index.html"] = "/changed";

    expect(getEmbeddedUiAssets()).toEqual({
      "/index.html": "/a",
      "/sw.js": "/b",
      "/icons/icon.png": "/c",
    });
    clearEmbeddedUiAssets();
    expect(getEmbeddedUiAssets()).toBeNull();
  });

  test("serves registered files with static headers and SPA fallback", async () => {
    registerAssets();
    const handle = start({ runsDir: tempDir() });

    const immutable = "public, max-age=31536000, immutable";
    for (const [path, filename, type, cache] of [
      ["/", "index-1.html", "text/html", "no-cache"],
      ["/runs/123", "index-1.html", "text/html", "no-cache"],
      ["/sw.js", "sw-2.js", "application/javascript; charset=utf-8", "no-cache"],
      [
        "/manifest.webmanifest",
        "manifest-3.webmanifest",
        "application/manifest+json; charset=utf-8",
        null,
      ],
      ["/icons/apple-touch-icon.png", "icon-4.png", "image/png", null],
      ["/assets/index-abc.js", "index-5.js", "javascript", immutable],
    ] as const) {
      const res = await get(handle, path);
      expect({ path, status: res.status, text: res.text }).toEqual({
        path,
        status: 200,
        text: `embedded ${filename}`,
      });
      expect(res.headers.get("content-type")).toContain(type);
      expect(res.headers.get("cache-control")).toBe(cache);
    }
  });

  test("returns 404 for missing files", async () => {
    registerEmbeddedUiAssets({ "/index.html": join(tempDir(), "index.html") });
    const handle = start({ runsDir: tempDir() });

    for (const path of [
      "/assets",
      "/assets/nope.js",
      "/assets/nope",
      "/icons/nope.png",
      "/icons/nope",
      "/sw.js",
      "/manifest.webmanifest",
      "/nope.js",
      "/api/nope",
    ]) {
      expect({ path, status: (await get(handle, path)).status }).toEqual({ path, status: 404 });
    }
  });

  test("counts as a UI bundle unless staticDir is overridden", async () => {
    registerAssets();
    const staticDir = tempDir();

    expect(hasUiBundle()).toBe(true);
    expect(getMissingUiBundleWarning()).toBeNull();
    expect(hasUiBundle(staticDir)).toBe(false);
    expect(getMissingUiBundleWarning(staticDir)).toContain(staticDir);

    writeFileSync(join(staticDir, "index.html"), "<h1>override</h1>");
    const handle = start({ runsDir: tempDir(), staticDir });
    expect((await get(handle, "/")).text).toBe("<h1>override</h1>");
    expect((await get(handle, "/sw.js")).status).toBe(404);
  });
});

describe("lifecycle", () => {
  test("reports the bound address and stops idempotently", async () => {
    const handle = start({ runsDir: tempDir() });
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}`);

    handle.stop();
    handle.stop();
    await handle.closed;
    await expect(fetch(`${handle.url}/api/health`)).rejects.toThrow();
  });

  test("brackets IPv6 hosts in the URL", async () => {
    const handle = start({ runsDir: tempDir(), host: "::1" });
    expect(handle.url).toBe(`http://[::1]:${handle.port}`);
    expect((await get(handle, "/api/health")).status).toBe(200);
  });

  test("stops when the signal aborts", async () => {
    const controller = new AbortController();
    const handle = start({ runsDir: tempDir(), signal: controller.signal });
    expect((await get(handle, "/api/health")).status).toBe(200);

    controller.abort();
    await handle.closed;
    await expect(fetch(`${handle.url}/api/health`)).rejects.toThrow();
  });

  test("stops immediately when the signal is already aborted", async () => {
    const handle = start({ runsDir: tempDir(), signal: AbortSignal.abort() });
    await handle.closed;
    await expect(fetch(`${handle.url}/api/health`)).rejects.toThrow();
  });
});
