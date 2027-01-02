import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialState, writeStateAtomic } from "../engine/runner.ts";
import { UiApiError } from "../ui/runs.ts";
import {
  appendMessage,
  createDiscussion,
  DiscussionSchema,
  deleteDiscussion,
  deriveDiscussionTitle,
  getDiscussion,
  listDiscussions,
  reconcileStaleDiscussions,
  recordSpawnedRun,
  resolveDiscussionsDir,
  updateDiscussion,
  validateDiscussionRepoPath,
} from "./store.ts";

let tmp: string;
let dir: string;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "pato-discussions-")));
  dir = join(tmp, "discussions");
});

afterEach(() => {
  setSystemTime();
  rmSync(tmp, { recursive: true, force: true });
});

function at(iso: string): void {
  setSystemTime(new Date(iso));
}

function makeRepo(...segments: string[]): string {
  const path = join(tmp, ...segments);
  mkdirSync(join(path, ".git"), { recursive: true });
  return path;
}

describe("resolveDiscussionsDir", () => {
  test("defaults to the discussions directory under the state dir", () => {
    expect(resolveDiscussionsDir({ env: {} })).toBe(
      join(homedir(), ".local", "state", "pato", "discussions"),
    );
    expect(resolveDiscussionsDir({ env: { PATO_STATE_DIR: "/state/env" } })).toBe(
      "/state/env/discussions",
    );
    expect(resolveDiscussionsDir({ stateDir: "/state/option", env: {} })).toBe(
      "/state/option/discussions",
    );
  });

  test("prefers the option over PATO_DISCUSSIONS_DIR over the state dir", () => {
    const env = { PATO_DISCUSSIONS_DIR: "/from/env", PATO_STATE_DIR: "/state/env" };
    expect(resolveDiscussionsDir({ env, stateDir: "/state/option" })).toBe("/from/env");
    expect(resolveDiscussionsDir({ discussionsDir: "/from/option", env })).toBe("/from/option");
  });
});

describe("deriveDiscussionTitle", () => {
  test("uses the first non-blank line and truncates long ones", () => {
    expect(deriveDiscussionTitle("\n\n## Plan   the cache\nmore detail")).toBe("Plan the cache");
    expect(deriveDiscussionTitle("x".repeat(100))).toBe(`${"x".repeat(59)}…`);
    expect(deriveDiscussionTitle("  ")).toBe("New discussion");
    expect(deriveDiscussionTitle()).toBe("New discussion");
  });
});

describe("CRUD", () => {
  test("creates and persists a discussion", () => {
    const repo = makeRepo("repo");
    const created = createDiscussion(dir, {
      scope: "repo",
      repoPath: repo,
      initialMessage: "How does auth work?\nDetails",
    });

    expect(created.title).toBe("How does auth work?");
    expect(created.id).toMatch(/^[0-9a-f]{12}$/);
    expect(created.piSessionPath).toBe(join(dir, `${created.id}.pi.jsonl`));
    expect(created.status).toBe("idle");
    expect(created.messages).toEqual([]);
    expect(getDiscussion(dir, created.id)).toEqual(created);
    expect(JSON.parse(readFileSync(join(dir, `${created.id}.json`), "utf-8"))).toEqual(created);
    expect(readdirSync(dir)).toEqual([`${created.id}.json`]);
  });

  test("requires a runId for run scope", () => {
    const repo = makeRepo("repo");
    expect(() => createDiscussion(dir, { scope: "run", repoPath: repo })).toThrow(
      "runId is required",
    );
    const run = createDiscussion(dir, { scope: "run", repoPath: repo, runId: "run-7" });
    expect(run.runId).toBe("run-7");
    expect(DiscussionSchema.safeParse({ ...run, runId: undefined }).success).toBe(false);
  });

  test("creates a general discussion without a repository or run", () => {
    const created = createDiscussion(dir, { scope: "general", initialMessage: "Name ideas?" });

    expect(created.title).toBe("Name ideas?");
    expect(Object.keys(created)).not.toContain("repoPath");
    expect(Object.keys(created)).not.toContain("runId");
    expect(getDiscussion(dir, created.id)).toEqual(created);
    expect(JSON.parse(readFileSync(join(dir, `${created.id}.json`), "utf-8"))).toEqual(created);
  });

  test("enforces which of repoPath and runId each scope takes", () => {
    const base = createDiscussion(dir, { scope: "general" });
    const valid = (fields: object) => DiscussionSchema.safeParse({ ...base, ...fields }).success;

    expect(valid({})).toBe(true);
    expect(valid({ repoPath: "/work/app" })).toBe(false);
    expect(valid({ runId: "run-3" })).toBe(false);
    expect(valid({ scope: "repo" })).toBe(false);
    expect(valid({ scope: "repo", repoPath: "/work/app" })).toBe(true);
    expect(valid({ scope: "run", repoPath: "/work/app" })).toBe(false);
    expect(valid({ scope: "run", runId: "run-3" })).toBe(false);
    expect(valid({ scope: "run", repoPath: "/work/app", runId: "run-3" })).toBe(true);
  });

  test("updates fields, appends messages, and derives a missing title", () => {
    at("2030-01-01T00:00:00.000Z");
    const { id } = createDiscussion(dir, { scope: "repo", repoPath: makeRepo("repo") });

    at("2030-01-02T00:00:00.000Z");
    appendMessage(dir, id, { role: "user", content: "Explain the scheduler" });
    const appended = appendMessage(dir, id, {
      role: "assistant",
      content: "It runs waves.",
      toolCalls: [{ name: "read", summary: "read src/dag.ts", status: "done" }],
    });
    expect(appended.title).toBe("Explain the scheduler");
    expect(appended.updatedAt).toBe("2030-01-02T00:00:00.000Z");
    expect(appended.createdAt).toBe("2030-01-01T00:00:00.000Z");
    expect(appended.messages.map((m) => [m.role, m.content])).toEqual([
      ["user", "Explain the scheduler"],
      ["assistant", "It runs waves."],
    ]);
    expect(appended.messages[1]!.toolCalls?.[0]?.summary).toBe("read src/dag.ts");
    expect(appended.messages[0]!.id).not.toBe(appended.messages[1]!.id);

    updateDiscussion(dir, id, { status: "error", lastError: "boom" });
    expect(getDiscussion(dir, id)).toMatchObject({ status: "error", lastError: "boom" });
    updateDiscussion(dir, id, { status: "idle", lastError: undefined, title: "Renamed" });
    const renamed = getDiscussion(dir, id)!;
    expect(renamed.title).toBe("Renamed");
    expect(renamed.lastError).toBeUndefined();
    expect(renamed.messages).toHaveLength(2);
  });

  test("keeps an explicit title when messages are appended", () => {
    const repo = makeRepo("repo");
    const { id } = createDiscussion(dir, { scope: "repo", repoPath: repo, title: "Mine" });
    expect(appendMessage(dir, id, { role: "user", content: "Other text" }).title).toBe("Mine");
  });

  test("records each spawned run once", () => {
    const { id } = createDiscussion(dir, { scope: "repo", repoPath: makeRepo("repo") });
    recordSpawnedRun(dir, id, "run-b");
    recordSpawnedRun(dir, id, "run-a");
    recordSpawnedRun(dir, id, "run-b");
    expect(getDiscussion(dir, id)!.spawnedRunIds).toEqual(["run-b", "run-a"]);
  });

  test("reports unknown and unsafe IDs", () => {
    expect(getDiscussion(dir, "missing")).toBeNull();
    expect(() => updateDiscussion(dir, "missing", { title: "x" })).toThrow(
      "Discussion not found: missing",
    );
    expect(() => getDiscussion(dir, "../escape")).toThrow(UiApiError);
    expect(() => deleteDiscussion(dir, "-flag")).toThrow(UiApiError);
  });

  test("deletes the discussion and its Pi files only", () => {
    const repo = makeRepo("repo");
    const doomed = createDiscussion(dir, { scope: "repo", repoPath: repo });
    const kept = createDiscussion(dir, { scope: "repo", repoPath: repo });
    writeFileSync(doomed.piSessionPath, "{}\n");
    writeFileSync(join(dir, `${doomed.id}.system.md`), "context");
    writeFileSync(kept.piSessionPath, "{}\n");

    expect(deleteDiscussion(dir, doomed.id)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual([`${kept.id}.json`, `${kept.id}.pi.jsonl`]);
    expect(deleteDiscussion(dir, doomed.id)).toBe(false);
  });
});

describe("listDiscussions", () => {
  test("filters by repo, run, and scope, newest update first", () => {
    const alpha = makeRepo("alpha");
    const beta = makeRepo("beta");
    const link = join(tmp, "alpha-link");
    symlinkSync(alpha, link);

    at("2030-01-01T00:00:00.000Z");
    const first = createDiscussion(dir, { scope: "repo", repoPath: link });
    at("2030-01-02T00:00:00.000Z");
    const second = createDiscussion(dir, { scope: "run", repoPath: alpha, runId: "run-1" });
    at("2030-01-03T00:00:00.000Z");
    const third = createDiscussion(dir, { scope: "run", repoPath: beta, runId: "run-2" });
    at("2030-01-04T00:00:00.000Z");
    updateDiscussion(dir, first.id, { title: "Bumped" });
    at("2029-12-31T00:00:00.000Z");
    const general = createDiscussion(dir, { scope: "general" });

    const ids = (filter?: Parameters<typeof listDiscussions>[1]) =>
      listDiscussions(dir, filter).map((d) => d.id);
    expect(first.repoPath).toBe(alpha);
    expect(ids()).toEqual([first.id, third.id, second.id, general.id]);
    expect(ids({ scope: "general" })).toEqual([general.id]);
    expect(ids({ scope: "repo" })).toEqual([first.id]);
    expect(ids({ repoPath: link })).toEqual([first.id, second.id]);
    expect(ids({ repoPath: beta })).toEqual([third.id]);
    expect(ids({ runId: "run-1" })).toEqual([second.id]);
    expect(ids({ scope: "run" })).toEqual([third.id, second.id]);
    expect(ids({ scope: "repo", repoPath: beta })).toEqual([]);
  });

  test("skips corrupt files and tolerates a missing directory", () => {
    expect(listDiscussions(dir)).toEqual([]);
    const { id } = createDiscussion(dir, { scope: "repo", repoPath: makeRepo("repo") });
    writeFileSync(join(dir, "broken.json"), "{not json");
    writeFileSync(join(dir, "other.json"), '{"hello":"world"}');
    expect(listDiscussions(dir).map((d) => d.id)).toEqual([id]);
  });
});

describe("reconcileStaleDiscussions", () => {
  test("resets only running discussions", () => {
    const repo = makeRepo("repo");
    const make = () => createDiscussion(dir, { scope: "repo", repoPath: repo }).id;
    const running = make();
    const idle = make();
    const failed = make();
    updateDiscussion(dir, running, { status: "running" });
    updateDiscussion(dir, failed, { status: "error", lastError: "model failed" });
    const before = [getDiscussion(dir, idle), getDiscussion(dir, failed)];

    expect(reconcileStaleDiscussions(dir)).toBe(1);
    expect(getDiscussion(dir, running)).toMatchObject({
      status: "idle",
      lastError: "Server restarted during turn",
    });
    expect([getDiscussion(dir, idle), getDiscussion(dir, failed)]).toEqual(before);
  });
});

describe("validateDiscussionRepoPath", () => {
  function options() {
    return {
      runsRoot: join(tmp, "runs"),
      repoRoots: [join(tmp, "code")],
      homeDir: join(tmp, "home"),
    };
  }

  function expectRejected(path: string): void {
    try {
      validateDiscussionRepoPath(path, options());
      throw new Error(`accepted ${path}`);
    } catch (err) {
      expect(err).toBeInstanceOf(UiApiError);
      expect((err as UiApiError).status).toBe(400);
    }
  }

  test("accepts repos under repo_roots and canonicalizes symlinks", () => {
    const repo = makeRepo("code", "group", "app");
    const link = join(tmp, "app-link");
    symlinkSync(repo, link);
    expect(validateDiscussionRepoPath(repo, options())).toBe(repo);
    expect(validateDiscussionRepoPath(link, options())).toBe(repo);
  });

  test("reads repo_roots from the global config", () => {
    const repo = makeRepo("configured", "app");
    const globalConfigPath = join(tmp, "config.yaml");
    writeFileSync(globalConfigPath, "repo_roots:\n  - configured\n");
    const runsRoot = join(tmp, "runs");
    expect(validateDiscussionRepoPath(repo, { runsRoot, globalConfigPath })).toBe(repo);
  });

  test("accepts a repo outside repo_roots when a run uses it", () => {
    const repo = makeRepo("elsewhere", "app");
    expectRejected(repo);
    const runDir = join(tmp, "runs", "run-1");
    writeStateAtomic(
      join(runDir, "state.json"),
      createInitialState({
        run_id: "run-1",
        repo_root: repo,
        base_branch: "main",
        feature_branch: "pato/run-1",
        tasks: [],
      }),
    );
    expect(validateDiscussionRepoPath(repo, options())).toBe(repo);
  });

  test("rejects non-git directories, outside paths, and blank input", () => {
    mkdirSync(join(tmp, "code", "plain"), { recursive: true });
    expectRejected(join(tmp, "code", "plain"));
    expectRejected(join(tmp, "code", "missing"));
    expectRejected(makeRepo("code-sibling", "app"));
    expectRejected("  ");
  });
});
