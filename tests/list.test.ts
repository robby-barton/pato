import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  formatRunStatus,
  formatRunsTable,
  formatStatusTable,
  listRuns,
  type RunSummary,
  runCli,
} from "../src/cli.ts";
import { runGit } from "../src/engine/git.ts";
import { computeRunHash } from "../src/engine/run-id.ts";
import { writeStateAtomic } from "../src/engine/runner.ts";
import { formatLocalTimestamp } from "../src/engine/time.ts";
import {
  type RunStatus,
  RunStatusSchema,
  type StateFile,
  type StateFileInput,
  StateFileSchema,
} from "../src/schemas.ts";

const tempDirs: string[] = [];
const originalPatoRunsDir = process.env.PATO_RUNS_DIR;

let runsDir = "";

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempRepo(name = "repo"): Promise<string> {
  const base = createTempDir("pato-list-git-");
  const repoRoot = join(base, name);
  mkdirSync(repoRoot, { recursive: true });

  const init = await runGit(["init", "-b", "main"], repoRoot);
  expect(init.exitCode).toBe(0);
  await runGit(["config", "user.name", "Pato Test"], repoRoot);
  await runGit(["config", "user.email", "pato@example.com"], repoRoot);

  writeFileSync(join(repoRoot, "README.md"), "# Test Repo\n", "utf-8");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", "initial commit"], repoRoot);
  return repoRoot;
}

function createIoCapture() {
  let out = "";
  let err = "";
  return {
    stdout: (text: string) => {
      out += text;
    },
    stderr: (text: string) => {
      err += text;
    },
    getOut: () => out,
    getErr: () => err,
  };
}

interface WriteRunOptions {
  status: RunStatus;
  startedAt: string;
  runId?: string;
  repoRoot?: string;
  tasksRepoRoot?: string;
  mergedAt?: string | null;
}

function writeRunState(targetRunsRoot: string, dirName: string, opts: WriteRunOptions): string {
  const runDir = join(targetRunsRoot, dirName);
  mkdirSync(runDir, { recursive: true });
  const state: StateFileInput = {
    run_id: opts.runId ?? dirName,
    status: opts.status,
    pid: null,
    started_at: opts.startedAt,
    updated_at: opts.startedAt,
    tasks: {},
    ...(opts.repoRoot !== undefined ? { repo_root: opts.repoRoot } : {}),
    ...(opts.mergedAt !== undefined ? { merged_at: opts.mergedAt } : {}),
  };
  const statePath = join(runDir, "state.json");
  writeStateAtomic(statePath, state);

  // The schema fills in merged_at: null on write, so an omitted field must be
  // stripped from the raw file to reproduce a legacy state.json without it.
  if (opts.mergedAt === undefined) {
    const raw = JSON.parse(readFileSync(statePath, "utf-8")) as Record<string, unknown>;
    delete raw.merged_at;
    writeFileSync(statePath, `${JSON.stringify(raw, null, 2)}\n`, "utf-8");
  }

  if (opts.tasksRepoRoot !== undefined) {
    writeFileSync(
      join(runDir, "tasks.json"),
      `${JSON.stringify(
        {
          run_id: opts.runId ?? dirName,
          base_branch: "main",
          feature_branch: `feat/${opts.runId ?? dirName}`,
          repo_root: opts.tasksRepoRoot,
          tasks: [],
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
  }

  return statePath;
}

function expectedSummary(
  runId: string,
  repo: string,
  status: RunStatus,
  startedAt: string,
  repoRoot?: string,
): RunSummary {
  return {
    run_id: runId,
    short_id: shortIdOf(runId),
    repo,
    status,
    started_at: startedAt,
    ...(repoRoot !== undefined ? { repo_root: repoRoot } : {}),
  };
}

/** The 7-char short ID for a run whose prefix does not collide with any other run in a test. */
function shortIdOf(runId: string): string {
  return computeRunHash(runId).slice(0, 7);
}

/**
 * Finds two distinct run IDs whose SHA-256 digests share a 7-char prefix. The search is
 * deterministic, so the same pair is found on every run of the suite.
 */
function findRunIdsCollidingAt7(): [string, string] {
  const seen = new Map<string, string>();
  for (let i = 0; ; i++) {
    const runId = `coll-${i}`;
    const prefix = shortIdOf(runId);
    const other = seen.get(prefix);
    if (other !== undefined) {
      return [other, runId];
    }
    seen.set(prefix, runId);
  }
}

/** Shortest Git-style prefix (min 7) that distinguishes `runId` from `other`. */
function expectedShortIdLength(runId: string, other: string): number {
  const a = computeRunHash(runId);
  const b = computeRunHash(other);
  let len = 0;
  while (len < a.length && a[len] === b[len]) {
    len++;
  }
  return Math.max(7, len + 1);
}

/**
 * Splits a formatted runs table into non-empty columns. The formatter separates
 * columns with two or more spaces, while IDs, repos, statuses, and timestamps
 * contain no whitespace.
 */
function splitTableRow(line: string): string[] {
  return line.trimEnd().split(/\s{2,}/);
}

beforeEach(() => {
  runsDir = createTempDir("pato-runs-");
  process.env.PATO_RUNS_DIR = runsDir;
});

afterEach(() => {
  if (originalPatoRunsDir === undefined) {
    delete process.env.PATO_RUNS_DIR;
  } else {
    process.env.PATO_RUNS_DIR = originalPatoRunsDir;
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("listRuns", () => {
  test("returns [] when the runs directory does not exist", () => {
    const missing = join(createTempDir("pato-list-missing-"), "runs");
    expect(listRuns(missing)).toEqual([]);
  });

  test("returns [] when the runs directory exists but is empty", () => {
    const empty = createTempDir("pato-list-empty-");
    expect(listRuns(empty)).toEqual([]);
  });

  test("lists runs sorted newest first by started_at, independent of creation order and run_id", () => {
    const repo = createTempDir("pato-list-repo-");

    // Timestamp order (bbbb, dddd, aaaa) differs from ascending run_id order
    // (aaaa, bbbb, dddd) and descending run_id order (dddd, bbbb, aaaa), and
    // creation order is scrambled relative to all of them.
    writeRunState(runsDir, "dddd-middle", {
      status: "running",
      startedAt: "2026-01-02T00:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "aaaa-oldest", {
      status: "aborted",
      startedAt: "2026-01-01T00:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "bbbb-newest", {
      status: "completed",
      startedAt: "2026-01-03T00:00:00.000Z",
      repoRoot: repo,
    });

    const repoName = basename(repo);
    expect(listRuns(runsDir)).toEqual([
      expectedSummary("bbbb-newest", repoName, "completed", "2026-01-03T00:00:00.000Z", repo),
      expectedSummary("dddd-middle", repoName, "running", "2026-01-02T00:00:00.000Z", repo),
      expectedSummary("aaaa-oldest", repoName, "aborted", "2026-01-01T00:00:00.000Z", repo),
    ]);
  });

  test("tie-breaks identical started_at deterministically by run_id descending", () => {
    const repo = createTempDir("pato-list-repo-");
    const sameStartedAt = "2026-02-01T12:00:00.000Z";

    // Create in ascending order to prove sorting is not creation-order based.
    writeRunState(runsDir, "run-alpha", {
      status: "completed",
      startedAt: sameStartedAt,
      repoRoot: repo,
    });
    writeRunState(runsDir, "run-beta", {
      status: "running",
      startedAt: sameStartedAt,
      repoRoot: repo,
    });
    writeRunState(runsDir, "run-gamma", {
      status: "aborted",
      startedAt: sameStartedAt,
      repoRoot: repo,
    });

    const runs = listRuns(runsDir);
    expect(runs.map((r) => r.run_id)).toEqual(["run-gamma", "run-beta", "run-alpha"]);
    const repoName = basename(repo);
    expect(runs).toEqual([
      expectedSummary("run-gamma", repoName, "aborted", sameStartedAt, repo),
      expectedSummary("run-beta", repoName, "running", sameStartedAt, repo),
      expectedSummary("run-alpha", repoName, "completed", sameStartedAt, repo),
    ]);
  });

  test("ignores files, directories without state.json, and malformed or invalid state.json", () => {
    const repo = createTempDir("pato-list-repo-");

    // Regular file inside runs dir
    writeFileSync(join(runsDir, "not-a-run.txt"), "hello", "utf-8");

    // Directory without state.json
    mkdirSync(join(runsDir, "no-state-dir"), { recursive: true });
    writeFileSync(join(runsDir, "no-state-dir", "other.txt"), "nope", "utf-8");

    // Directory with invalid JSON state.json
    mkdirSync(join(runsDir, "corrupt-json"), { recursive: true });
    writeFileSync(join(runsDir, "corrupt-json", "state.json"), "{not valid json", "utf-8");

    // Directory with valid JSON that does not satisfy the state schema
    mkdirSync(join(runsDir, "invalid-schema"), { recursive: true });
    writeFileSync(
      join(runsDir, "invalid-schema", "state.json"),
      JSON.stringify({
        run_id: "invalid-schema",
        status: "not-a-real-status",
        started_at: "2026-03-01T00:00:00.000Z",
      }),
      "utf-8",
    );

    // Valid runs that should still be returned
    writeRunState(runsDir, "valid-older", {
      status: "running",
      startedAt: "2026-02-01T00:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "valid-newer", {
      status: "completed",
      startedAt: "2026-02-02T00:00:00.000Z",
      repoRoot: repo,
    });

    const repoName = basename(repo);
    expect(listRuns(runsDir)).toEqual([
      expectedSummary("valid-newer", repoName, "completed", "2026-02-02T00:00:00.000Z", repo),
      expectedSummary("valid-older", repoName, "running", "2026-02-01T00:00:00.000Z", repo),
    ]);
  });

  test("uses '-' as REPO for legacy runs without repo_root and omits repo_root", () => {
    writeRunState(runsDir, "legacy-run", {
      status: "completed",
      startedAt: "2026-04-01T00:00:00.000Z",
    });

    const runs = listRuns(runsDir);
    expect(runs).toEqual([
      {
        run_id: "legacy-run",
        short_id: shortIdOf("legacy-run"),
        repo: "-",
        status: "completed",
        started_at: "2026-04-01T00:00:00.000Z",
      },
    ]);
    expect("repo_root" in runs[0]!).toBe(false);
  });

  test("falls back to repo_root from tasks.json when absent in state.json", () => {
    const repo = createTempDir("pato-tasks-repo-");
    writeRunState(runsDir, "tasks-fallback", {
      status: "awaiting_approval",
      startedAt: "2026-04-02T00:00:00.000Z",
      tasksRepoRoot: repo,
    });

    expect(listRuns(runsDir)).toEqual([
      expectedSummary(
        "tasks-fallback",
        basename(repo),
        "awaiting_approval",
        "2026-04-02T00:00:00.000Z",
        repo,
      ),
    ]);
  });

  test("lists runs across multiple repositories", () => {
    const repoA = createTempDir("pato-repo-alpha-");
    const repoB = createTempDir("pato-repo-beta-");

    writeRunState(runsDir, "run-a", {
      status: "completed",
      startedAt: "2026-05-01T00:00:00.000Z",
      repoRoot: repoA,
    });
    writeRunState(runsDir, "run-b", {
      status: "running",
      startedAt: "2026-05-02T00:00:00.000Z",
      repoRoot: repoB,
    });

    const runs = listRuns(runsDir);
    expect(runs.map((r) => `${r.run_id}:${r.repo}`)).toEqual([
      `run-b:${basename(repoB)}`,
      `run-a:${basename(repoA)}`,
    ]);
  });

  test("filters by repoRoot using canonicalized paths (including symlinks)", () => {
    const base = createTempDir("pato-filter-repo-");
    const realRepo = join(base, "real-repo");
    mkdirSync(realRepo, { recursive: true });
    const symlinkRepo = join(base, "symlink-repo");
    symlinkSync(realRepo, symlinkRepo);

    const otherRepo = createTempDir("pato-other-repo-");

    writeRunState(runsDir, "matching-symlink", {
      status: "completed",
      startedAt: "2026-06-01T00:00:00.000Z",
      repoRoot: symlinkRepo,
    });
    writeRunState(runsDir, "matching-real", {
      status: "running",
      startedAt: "2026-06-02T00:00:00.000Z",
      repoRoot: realpathSync(realRepo),
    });
    writeRunState(runsDir, "other-repo", {
      status: "completed",
      startedAt: "2026-06-03T00:00:00.000Z",
      repoRoot: otherRepo,
    });
    writeRunState(runsDir, "legacy-no-repo", {
      status: "completed",
      startedAt: "2026-06-04T00:00:00.000Z",
    });

    const matching = listRuns(runsDir, { repoRoot: realRepo });
    expect(matching.map((r) => r.run_id)).toEqual(["matching-real", "matching-symlink"]);
    const byId = new Map(matching.map((r) => [r.run_id, r]));
    expect(byId.get("matching-real")?.repo).toBe(basename(realRepo));
    expect(byId.get("matching-symlink")?.repo).toBe(basename(symlinkRepo));
  });
});

describe("pato status without a run ID", () => {
  test("matches pato list start-time ordering with run ID as the tiebreaker", async () => {
    // All runs are inactive so the fallback to the most recent run exercises the ordering.
    // `--all` keeps the view independent of the git repo the test runner happens to run in.
    writeRunState(runsDir, "run-z", {
      status: "completed",
      startedAt: "2026-12-26T13:00:00.000Z",
    });
    writeRunState(runsDir, "run-a", {
      status: "completed",
      startedAt: "2026-12-27T13:00:00.000Z",
    });
    writeRunState(runsDir, "run-b", {
      status: "completed",
      startedAt: "2026-12-27T10:00:00.000-03:00", // Same instant as run-a.
    });

    const list = createIoCapture();
    expect(await runCli(["list", "--json"], list)).toBe(0);
    const listedRuns = JSON.parse(list.getOut()) as RunSummary[];

    const status = createIoCapture();
    expect(await runCli(["status", "--all", "--json"], status)).toBe(0);
    expect(JSON.parse(status.getOut()).run_id).toBe("run-b");
    expect(listedRuns.map((run) => run.run_id)).toEqual(["run-b", "run-a", "run-z"]);
  });
});

describe("pato status bare invocation: active runs and repo scoping", () => {
  function runStatus(
    args: string[],
    cwd: string,
  ): { code: Promise<number>; io: ReturnType<typeof createIoCapture> } {
    const io = createIoCapture();
    return { code: runCli(args, { cwd, stdout: io.stdout, stderr: io.stderr }), io };
  }

  async function capture(args: string[], cwd: string): Promise<string> {
    const { code, io } = runStatus(args, cwd);
    expect(await code).toBe(0);
    return io.getOut();
  }

  function shortIdByRunId(): Map<string, string> {
    return new Map(listRuns(runsDir).map((run) => [run.run_id, run.short_id ?? ""]));
  }

  test("prints 'No runs found.' (or [] with --json) when no runs exist", async () => {
    const cwd = createTempDir("pato-status-empty-");
    expect(await capture(["status"], cwd)).toBe("No runs found.\n");
    expect(await capture(["status", "--json"], cwd)).toBe("[]\n");
  });

  test("falls back to the most recent run in scope when no run is active", async () => {
    const repo = await initTempRepo("fallback-repo");
    writeRunState(runsDir, "older-done", {
      status: "completed",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "newer-aborted", {
      status: "aborted",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repo,
    });
    // A more recent run in another repo must not leak into this repo's view.
    const otherRepo = await initTempRepo("fallback-other");
    writeRunState(runsDir, "other-running", {
      status: "running",
      startedAt: "2026-12-28T10:00:00.000Z",
      repoRoot: otherRepo,
    });

    const explicit = await capture(["status", "newer-aborted"], repo);
    const bare = await capture(["status"], repo);
    expect(bare).toBe(`No active runs — showing most recent\n\n${explicit}`);

    const json = JSON.parse(await capture(["status", "--json"], repo));
    expect(json.run_id).toBe("newer-aborted");
  });

  test("renders the identical detailed view for a single active run even if a newer run is inactive", async () => {
    const repo = await initTempRepo("single-active-repo");
    writeRunState(runsDir, "active-run", {
      status: "running",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "newer-merged", {
      status: "completed",
      startedAt: "2026-12-28T10:00:00.000Z",
      repoRoot: repo,
      mergedAt: "2026-12-28T11:00:00.000Z",
    });

    expect(await capture(["status"], repo)).toBe(await capture(["status", "active-run"], repo));
    expect(await capture(["status", "--json"], repo)).toBe(
      await capture(["status", "active-run", "--json"], repo),
    );
  });

  test("renders a multi-run dashboard with short IDs, statuses, progress, and hint for 2+ active runs in scope", async () => {
    const repo = await initTempRepo("dashboard-repo");
    const otherRepo = await initTempRepo("dashboard-other");
    writeRunState(runsDir, "run-planning", {
      status: "planning",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "run-running", {
      status: "running",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "run-completed", {
      status: "completed",
      startedAt: "2026-12-28T10:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "run-other-repo", {
      status: "running",
      startedAt: "2026-12-28T11:00:00.000Z",
      repoRoot: otherRepo,
    });

    const ids = shortIdByRunId();
    const human = await capture(["status"], repo);
    expect(human).toContain(ids.get("run-running")!);
    expect(human).toContain(ids.get("run-planning")!);
    expect(human).not.toContain(ids.get("run-completed")!);
    expect(human).not.toContain(ids.get("run-other-repo")!);
    expect(human).toContain("planning");
    expect(human).toContain("running");
    expect(human).toContain('Run "pato status <id>" for details.');
    expect(ids.get("run-running")).toHaveLength(7);

    const json = JSON.parse(await capture(["status", "--json"], repo)) as Array<
      Record<string, unknown>
    >;
    expect(json.map((run) => run.run_id)).toEqual(["run-running", "run-planning"]);
    expect(json[0]).toMatchObject({
      run_id: "run-running",
      short_id: ids.get("run-running"),
      status: "running",
      display_status: "running",
      pid_alive: false,
      tasks: {},
    });
    expect(json[0]).toHaveProperty("stage");
    expect(json[0]).toHaveProperty("progress");
    expect(json[0]).toHaveProperty("goal");
    expect(json[0]).toHaveProperty("started_at");
    expect(json[0]).toHaveProperty("updated_at");
  });

  test("--all and running outside any git repo include active runs from every repo", async () => {
    const repo = await initTempRepo("all-repo");
    const otherRepo = await initTempRepo("all-other");
    writeRunState(runsDir, "all-here", {
      status: "running",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "all-elsewhere", {
      status: "awaiting_approval",
      startedAt: "2026-12-27T11:00:00.000Z",
      repoRoot: otherRepo,
    });
    const ids = shortIdByRunId();

    const scoped = await capture(["status", "--json"], repo);
    expect(JSON.parse(scoped).run_id).toBe("all-here");

    for (const cwd of [repo, createTempDir("pato-status-nongit-")]) {
      const all = JSON.parse(await capture(["status", "--all", "--json"], cwd)) as Array<{
        run_id: string;
      }>;
      expect(all.map((run) => run.run_id)).toEqual(["all-elsewhere", "all-here"]);
    }

    const nonGit = createTempDir("pato-status-nongit-");
    const human = await capture(["status"], nonGit);
    expect(human).toContain(ids.get("all-here")!);
    expect(human).toContain(ids.get("all-elsewhere")!);
  });
});

describe("formatRunsTable", () => {
  test("formats an empty list as the no-runs message", () => {
    expect(formatRunsTable([])).toBe("No pato runs found.\n");
  });

  test("formats multiple runs into an aligned table preserving the provided order", () => {
    // Deliberately nonchronological input order: the formatter must not sort.
    const runs: RunSummary[] = [
      {
        run_id: "20261227-110000-middle",
        repo: "repo-alpha",
        status: "running",
        started_at: "2026-12-27T11:00:00.000Z",
      },
      {
        run_id: "20261227-130000-newest",
        repo: "repo-gamma",
        status: "awaiting_approval",
        started_at: "2026-12-27T13:00:00.000Z",
      },
      {
        run_id: "20261227-100000-oldest",
        repo: "repo-beta",
        status: "completed",
        started_at: "2026-12-27T10:00:00.000Z",
      },
    ];

    const table = formatRunsTable(runs, { timeZone: "UTC" });
    expect(table.endsWith("\n")).toBe(true);

    const lines = table.trimEnd().split("\n");
    expect(lines).toHaveLength(2 + runs.length);

    const headerLine = lines[0]!;
    const separatorLine = lines[1]!;
    expect(splitTableRow(headerLine)).toEqual(["ID", "RUN ID", "REPO", "STATUS", "STARTED"]);

    const headerIdCol = 0;
    const headerRunIdCol = headerLine.indexOf("RUN ID");
    const headerRepoCol = headerLine.indexOf("REPO");
    const headerStatusCol = headerLine.indexOf("STATUS");
    const headerStartedCol = headerLine.indexOf("STARTED");

    expect(headerRunIdCol).toBeGreaterThan(headerIdCol);
    expect(headerRepoCol).toBeGreaterThan(headerRunIdCol);
    expect(headerStatusCol).toBeGreaterThan(headerRepoCol);
    expect(headerStartedCol).toBeGreaterThan(headerStatusCol);

    // Dashed separator row with one dashed group per column
    expect(separatorLine).toMatch(/^-+\s+-+\s+-+\s+-+\s+-+$/);
    expect(separatorLine.trim().split(/\s+/)).toHaveLength(5);

    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]!;
      const row = lines[2 + i]!;
      const shortId = shortIdOf(run.run_id);
      const started = formatLocalTimestamp(run.started_at, "UTC");
      expect(splitTableRow(row)).toEqual([shortId, run.run_id, run.repo, run.status, started]);
      // Columns align with the header columns and rows keep input order
      expect(row.indexOf(shortId)).toBe(headerIdCol);
      expect(row.indexOf(run.run_id)).toBe(headerRunIdCol);
      expect(row.indexOf(run.repo)).toBe(headerRepoCol);
      expect(row.indexOf(run.status)).toBe(headerStatusCol);
      expect(row.indexOf(started)).toBe(headerStartedCol);
    }
  });

  test("renders STARTED in the explicit timeZone, not the system zone", () => {
    const runs: RunSummary[] = [
      {
        run_id: "run-tz-winter",
        repo: "repo",
        status: "completed",
        started_at: "2026-12-27T13:00:00.000Z",
      },
      {
        run_id: "run-tz-summer",
        repo: "repo",
        status: "running",
        started_at: "2026-07-04T13:00:00.000Z",
      },
    ];

    const lines = formatRunsTable(runs, { timeZone: "America/New_York" }).trimEnd().split("\n");
    expect(splitTableRow(lines[2]!)).toEqual([
      shortIdOf("run-tz-winter"),
      "run-tz-winter",
      "repo",
      "completed",
      "2026-12-27 08:00:00 EST",
    ]);
    expect(splitTableRow(lines[3]!)).toEqual([
      shortIdOf("run-tz-summer"),
      "run-tz-summer",
      "repo",
      "running",
      "2026-07-04 09:00:00 EDT",
    ]);
  });

  test("ID cell precedence: shortIds option, then run.short_id, then the computed 7-char hash", () => {
    const runs: RunSummary[] = [
      {
        run_id: "run-id-override",
        short_id: "aaaaaaa",
        repo: "repo",
        status: "running",
        started_at: "2026-12-27T13:00:00.000Z",
      },
      {
        run_id: "run-id-from-summary",
        short_id: "bbbbbbb",
        repo: "repo",
        status: "running",
        started_at: "2026-12-27T12:00:00.000Z",
      },
      {
        run_id: "run-id-computed",
        repo: "repo",
        status: "running",
        started_at: "2026-12-27T11:00:00.000Z",
      },
    ];

    const shortIds = new Map([["run-id-override", "1234abc"]]);
    const lines = formatRunsTable(runs, { shortIds, timeZone: "UTC" }).trimEnd().split("\n");
    const ids = lines.slice(2).map((line) => splitTableRow(line)[0]);
    expect(ids).toEqual(["1234abc", "bbbbbbb", shortIdOf("run-id-computed")]);
  });

  test("auto-extends the computed ID past 7 chars when two runs collide at 7", () => {
    const [a, b] = findRunIdsCollidingAt7();
    const runs: RunSummary[] = [
      { run_id: a, repo: "repo", status: "running", started_at: "2026-12-27T13:00:00.000Z" },
      { run_id: b, repo: "repo", status: "running", started_at: "2026-12-27T12:00:00.000Z" },
    ];

    const lines = formatRunsTable(runs, { timeZone: "UTC" }).trimEnd().split("\n");
    const idA = splitTableRow(lines[2]!)[0]!;
    const idB = splitTableRow(lines[3]!)[0]!;
    expect(idA).toBe(computeRunHash(a).slice(0, expectedShortIdLength(a, b)));
    expect(idB).toBe(computeRunHash(b).slice(0, expectedShortIdLength(b, a)));
    expect(idA.length).toBeGreaterThan(7);
    expect(idA).not.toBe(idB);
  });
});

describe("pato list CLI command", () => {
  test("prints the no-runs message when there are no runs", async () => {
    const cwd = createTempDir("pato-list-cli-empty-");
    const io = createIoCapture();

    const code = await runCli(["list"], {
      cwd,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");
    expect(io.getOut()).toBe("No pato runs found.\n");
  });

  test("lists multiple runs sorted newest first with REPO column and all statuses", async () => {
    const repoAlpha = createTempDir("pato-cli-repo-alpha-");
    const repoBeta = createTempDir("pato-cli-repo-beta-");

    // Create in scrambled order, use neutral IDs that do not embed status
    // words, and cover all requested statuses.
    writeRunState(runsDir, "run-delta", {
      status: "aborted",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repoAlpha,
    });
    writeRunState(runsDir, "run-beta", {
      status: "running",
      startedAt: "2026-12-27T11:00:00.000Z",
      repoRoot: repoBeta,
    });
    writeRunState(runsDir, "run-alpha", {
      status: "completed",
      startedAt: "2026-12-27T13:00:00.000Z",
      repoRoot: repoAlpha,
    });
    writeRunState(runsDir, "run-gamma", {
      status: "awaiting_approval",
      startedAt: "2026-12-27T12:00:00.000Z",
    });

    const io = createIoCapture();
    const cwd = createTempDir("pato-list-cli-cwd-");
    const code = await runCli(["list"], {
      cwd,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");

    const out = io.getOut();
    const lines = out.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);

    const headerCells = splitTableRow(lines[0]!);
    expect(headerCells).toEqual(["ID", "RUN ID", "REPO", "STATUS", "STARTED"]);

    const separatorCells = splitTableRow(lines[1]!);
    expect(separatorCells).toHaveLength(5);
    expect(separatorCells.every((cell) => /^-+$/.test(cell))).toBe(true);

    const dataLines = lines.slice(2);
    expect(dataLines).toHaveLength(4);

    const expectedOrder: Array<{
      runId: string;
      repo: string;
      status: RunStatus;
      startedAt: string;
    }> = [
      {
        runId: "run-alpha",
        repo: basename(repoAlpha),
        status: "completed",
        startedAt: "2026-12-27T13:00:00.000Z",
      },
      {
        runId: "run-gamma",
        repo: "-",
        status: "awaiting_approval",
        startedAt: "2026-12-27T12:00:00.000Z",
      },
      {
        runId: "run-beta",
        repo: basename(repoBeta),
        status: "running",
        startedAt: "2026-12-27T11:00:00.000Z",
      },
      {
        runId: "run-delta",
        repo: basename(repoAlpha),
        status: "aborted",
        startedAt: "2026-12-27T10:00:00.000Z",
      },
    ];

    expectedOrder.forEach((expected, index) => {
      const cells = splitTableRow(dataLines[index]!);
      expect(cells).toEqual([
        shortIdOf(expected.runId),
        expected.runId,
        expected.repo,
        expected.status,
        formatLocalTimestamp(expected.startedAt),
      ]);
    });
  });

  test("--json outputs a valid RunSummary array sorted newest first", async () => {
    const repo = createTempDir("pato-cli-json-repo-");
    writeRunState(runsDir, "run-old", {
      status: "aborted",
      startedAt: "2026-12-27T08:00:00.000Z",
      repoRoot: repo,
    });
    writeRunState(runsDir, "run-new", {
      status: "completed",
      startedAt: "2026-12-27T09:00:00.000Z",
    });

    const io = createIoCapture();
    const code = await runCli(["list", "--json"], {
      cwd: createTempDir("pato-list-cli-json-cwd-"),
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");

    const parsed = JSON.parse(io.getOut()) as RunSummary[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toEqual([
      expectedSummary("run-new", "-", "completed", "2026-12-27T09:00:00.000Z"),
      expectedSummary("run-old", basename(repo), "aborted", "2026-12-27T08:00:00.000Z", repo),
    ]);
  });

  test("--json outputs [] when there are no runs", async () => {
    const io = createIoCapture();

    const code = await runCli(["list", "--json"], {
      cwd: createTempDir("pato-list-cli-json-empty-"),
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");
    expect(JSON.parse(io.getOut())).toEqual([]);
  });

  test("works from a directory outside any git repository and lists runs across repositories", async () => {
    const repoAlpha = createTempDir("pato-cli-outside-alpha-");
    const repoBeta = createTempDir("pato-cli-outside-beta-");
    const outsideGit = createTempDir("pato-cli-outside-cwd-");

    writeRunState(runsDir, "run-from-alpha", {
      status: "completed",
      startedAt: "2026-07-01T00:00:00.000Z",
      repoRoot: repoAlpha,
    });
    writeRunState(runsDir, "run-from-beta", {
      status: "running",
      startedAt: "2026-07-02T00:00:00.000Z",
      repoRoot: repoBeta,
    });

    const io = createIoCapture();
    const code = await runCli(["list"], {
      cwd: outsideGit,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");

    const lines = io.getOut().trimEnd().split("\n");
    const dataLines = lines.slice(2);
    expect(dataLines).toHaveLength(2);
    expect(splitTableRow(dataLines[0]!)).toEqual([
      shortIdOf("run-from-beta"),
      "run-from-beta",
      basename(repoBeta),
      "running",
      formatLocalTimestamp("2026-07-02T00:00:00.000Z"),
    ]);
    expect(splitTableRow(dataLines[1]!)).toEqual([
      shortIdOf("run-from-alpha"),
      "run-from-alpha",
      basename(repoAlpha),
      "completed",
      formatLocalTimestamp("2026-07-01T00:00:00.000Z"),
    ]);
  });

  test("--here filters to runs for the current git repository (including from subdirectories)", async () => {
    const repoRoot = await initTempRepo("current-repo");
    const otherRepo = await initTempRepo("other-repo");
    const nestedDir = join(repoRoot, "src", "nested");
    mkdirSync(nestedDir, { recursive: true });

    writeRunState(runsDir, "run-current-old", {
      status: "completed",
      startedAt: "2026-08-01T00:00:00.000Z",
      repoRoot: realpathSync(repoRoot),
    });
    writeRunState(runsDir, "run-current-new", {
      status: "running",
      startedAt: "2026-08-02T00:00:00.000Z",
      repoRoot: repoRoot,
    });
    writeRunState(runsDir, "run-other", {
      status: "completed",
      startedAt: "2026-08-03T00:00:00.000Z",
      repoRoot: otherRepo,
    });
    writeRunState(runsDir, "run-legacy", {
      status: "completed",
      startedAt: "2026-08-04T00:00:00.000Z",
    });

    // Invoke from repo root
    const rootIo = createIoCapture();
    const rootCode = await runCli(["list", "--here"], {
      cwd: repoRoot,
      stdout: rootIo.stdout,
      stderr: rootIo.stderr,
    });
    expect(rootCode).toBe(0);
    expect(rootIo.getErr()).toBe("");
    const rootDataLines = rootIo.getOut().trimEnd().split("\n").slice(2);
    expect(rootDataLines).toHaveLength(2);
    for (const line of rootDataLines) {
      expect(splitTableRow(line)[2]).toBe(basename(repoRoot));
      expect(line).not.toContain("run-other");
      expect(line).not.toContain("run-legacy");
    }
    expect(rootIo.getOut()).toContain("run-current-new");
    expect(rootIo.getOut()).toContain("run-current-old");

    // Invoke from a nested subdirectory
    const nestedIo = createIoCapture();
    const nestedCode = await runCli(["list", "--here"], {
      cwd: nestedDir,
      stdout: nestedIo.stdout,
      stderr: nestedIo.stderr,
    });
    expect(nestedCode).toBe(0);
    expect(nestedIo.getErr()).toBe("");
    expect(nestedIo.getOut()).toBe(rootIo.getOut());
  });

  test("--here --json filters to runs for the current git repository", async () => {
    const repoRoot = await initTempRepo("current-repo-json");
    const otherRepo = await initTempRepo("other-repo-json");
    const nestedDir = join(repoRoot, "sub", "dir");
    mkdirSync(nestedDir, { recursive: true });

    writeRunState(runsDir, "run-current", {
      status: "completed",
      startedAt: "2026-09-01T00:00:00.000Z",
      repoRoot: realpathSync(repoRoot),
    });
    writeRunState(runsDir, "run-other", {
      status: "running",
      startedAt: "2026-09-02T00:00:00.000Z",
      repoRoot: otherRepo,
    });

    const io = createIoCapture();
    const code = await runCli(["list", "--here", "--json"], {
      cwd: nestedDir,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");
    expect(JSON.parse(io.getOut())).toEqual([
      expectedSummary(
        "run-current",
        basename(repoRoot),
        "completed",
        "2026-09-01T00:00:00.000Z",
        realpathSync(repoRoot),
      ),
    ]);
  });

  test("--here exits non-zero with an error outside a git repository", async () => {
    const repo = createTempDir("pato-cli-here-nonrepo-repo-");
    writeRunState(runsDir, "run-any", {
      status: "completed",
      startedAt: "2026-10-01T00:00:00.000Z",
      repoRoot: repo,
    });

    const outside = createTempDir("pato-cli-here-nonrepo-cwd-");
    const io = createIoCapture();
    const code = await runCli(["list", "--here"], {
      cwd: outside,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(1);
    expect(io.getOut()).toBe("");
    expect(io.getErr()).toMatch(/--here/);
    expect(io.getErr()).toMatch(/git repository/i);
  });

  test("--here --json also exits non-zero outside a git repository", async () => {
    const outside = createTempDir("pato-cli-here-json-nonrepo-");
    const io = createIoCapture();
    const code = await runCli(["list", "--here", "--json"], {
      cwd: outside,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(1);
    expect(io.getOut()).toBe("");
    expect(io.getErr()).toMatch(/--here/);
  });

  test("--help usage output includes the list command", async () => {
    const io = createIoCapture();

    const code = await runCli(["--help"], {
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getOut()).toContain("usage: pato <command> [options]");
    expect(io.getOut()).toMatch(/^ {2}list\s+List all runs, newest first/m);
  });

  test("list --help documents --here and --json", async () => {
    const io = createIoCapture();

    const code = await runCli(["list", "--help"], {
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getOut()).toContain("usage: pato list [options]");
    expect(io.getOut()).toMatch(/^ {2}--here\s+Only runs targeting/m);
    expect(io.getOut()).toMatch(/^ {2}--json\s/m);
  });
});

const MERGED_AT = "2026-12-29T10:00:00.000Z";

describe("formatRunStatus", () => {
  test("returns 'merged' for completed runs with a non-null merged_at", () => {
    expect(formatRunStatus({ status: "completed", merged_at: MERGED_AT })).toBe("merged");
  });

  test("returns 'completed' for completed runs with merged_at null or omitted", () => {
    expect(formatRunStatus({ status: "completed", merged_at: null })).toBe("completed");
    expect(formatRunStatus({ status: "completed" })).toBe("completed");
    expect(formatRunStatus({ status: "completed", merged_at: undefined })).toBe("completed");
  });

  const NON_COMPLETED_STATUSES = RunStatusSchema.options.filter((s) => s !== "completed");

  test.each(NON_COMPLETED_STATUSES)(
    "returns '%s' unchanged even when merged_at is set",
    (status) => {
      expect(formatRunStatus({ status, merged_at: MERGED_AT })).toBe(status);
      expect(formatRunStatus({ status, merged_at: null })).toBe(status);
      expect(formatRunStatus({ status })).toBe(status);
    },
  );
});

describe("merged display status", () => {
  test("listRuns keeps raw status and exposes merged_at only when recorded", () => {
    const repo = createTempDir("pato-merged-repo-");
    writeRunState(runsDir, "run-merged", {
      status: "completed",
      startedAt: "2026-12-29T00:00:00.000Z",
      repoRoot: repo,
      mergedAt: MERGED_AT,
    });
    writeRunState(runsDir, "run-unmerged", {
      status: "completed",
      startedAt: "2026-12-28T00:00:00.000Z",
      repoRoot: repo,
    });

    const runs = listRuns(runsDir);
    const byId = new Map(runs.map((r) => [r.run_id, r]));
    expect(byId.get("run-merged")?.status).toBe("completed");
    expect(byId.get("run-merged")?.merged_at).toBe(MERGED_AT);
    expect(byId.get("run-unmerged")?.status).toBe("completed");
    expect("merged_at" in byId.get("run-unmerged")!).toBe(false);
  });

  test("formatRunsTable shows 'merged' in the STATUS column with aligned columns", () => {
    const runs: RunSummary[] = [
      {
        run_id: "run-merged",
        repo: "repo",
        status: "completed",
        started_at: "2026-12-29T00:00:00.000Z",
        merged_at: MERGED_AT,
      },
      {
        run_id: "run-completed",
        repo: "repo",
        status: "completed",
        started_at: "2026-12-28T00:00:00.000Z",
        merged_at: null,
      },
      {
        run_id: "run-omitted",
        repo: "repo",
        status: "completed",
        started_at: "2026-12-27T00:00:00.000Z",
      },
      {
        // Non-completed run with a timestamp: STATUS must keep its raw text.
        run_id: "run-running-stamped",
        repo: "repo",
        status: "running",
        started_at: "2026-12-26T00:00:00.000Z",
        merged_at: MERGED_AT,
      },
    ];
    const lines = formatRunsTable(runs, { timeZone: "UTC" }).trimEnd().split("\n");
    const headerStatusCol = lines[0]!.indexOf("STATUS");
    const startedCol = lines[0]!.indexOf("STARTED");
    expect(splitTableRow(lines[2]!)).toEqual([
      shortIdOf("run-merged"),
      "run-merged",
      "repo",
      "merged",
      "2026-12-29 00:00:00 UTC",
    ]);
    expect(splitTableRow(lines[3]!)[3]).toBe("completed");
    expect(splitTableRow(lines[4]!)[3]).toBe("completed");
    expect(splitTableRow(lines[5]!)).toEqual([
      shortIdOf("run-running-stamped"),
      "run-running-stamped",
      "repo",
      "running",
      "2026-12-26 00:00:00 UTC",
    ]);
    const expectedStatuses = ["merged", "completed", "completed", "running"];
    expectedStatuses.forEach((status, i) => {
      const row = lines[2 + i]!;
      expect(row.indexOf(status, headerStatusCol - 1)).toBe(headerStatusCol);
      expect(row.indexOf("2026-12", startedCol - 1)).toBe(startedCol);
    });
    // The shared STATUS width is driven by the longest displayed value ("completed").
    expect(lines[1]!.split(/\s+/)[3]).toBe("-".repeat("completed".length));
    // Run statuses are never mutated by display formatting.
    expect(runs.map((r) => r.status)).toEqual(["completed", "completed", "completed", "running"]);
  });

  test("pato list and pato list --here display merged, while --json keeps raw status", async () => {
    const repoRoot = await initTempRepo("merged-list-repo");
    writeRunState(runsDir, "run-merged", {
      status: "completed",
      startedAt: "2026-12-29T00:00:00.000Z",
      repoRoot: realpathSync(repoRoot),
      mergedAt: MERGED_AT,
    });
    writeRunState(runsDir, "run-unmerged", {
      status: "completed",
      startedAt: "2026-12-28T00:00:00.000Z",
      repoRoot: realpathSync(repoRoot),
      mergedAt: null,
    });

    const listIo = createIoCapture();
    expect(
      await runCli(["list"], { cwd: repoRoot, stdout: listIo.stdout, stderr: listIo.stderr }),
    ).toBe(0);
    const listRows = listIo.getOut().trimEnd().split("\n").slice(2).map(splitTableRow);
    expect(listRows).toEqual([
      [
        shortIdOf("run-merged"),
        "run-merged",
        basename(repoRoot),
        "merged",
        formatLocalTimestamp("2026-12-29T00:00:00.000Z"),
      ],
      [
        shortIdOf("run-unmerged"),
        "run-unmerged",
        basename(repoRoot),
        "completed",
        formatLocalTimestamp("2026-12-28T00:00:00.000Z"),
      ],
    ]);

    const hereIo = createIoCapture();
    expect(
      await runCli(["list", "--here"], {
        cwd: repoRoot,
        stdout: hereIo.stdout,
        stderr: hereIo.stderr,
      }),
    ).toBe(0);
    expect(hereIo.getOut()).toBe(listIo.getOut());

    const jsonIo = createIoCapture();
    expect(
      await runCli(["list", "--json"], {
        cwd: repoRoot,
        stdout: jsonIo.stdout,
        stderr: jsonIo.stderr,
      }),
    ).toBe(0);
    const parsed = JSON.parse(jsonIo.getOut()) as RunSummary[];
    expect(parsed.map((r) => [r.run_id, r.status])).toEqual([
      ["run-merged", "completed"],
      ["run-unmerged", "completed"],
    ]);
    expect(parsed[0]!.merged_at).toBe(MERGED_AT);
    expect("merged_at" in parsed[1]!).toBe(false);
  });

  test("pato status displays merged for merged runs and completed otherwise; --json stays raw", async () => {
    writeRunState(runsDir, "run-status-merged", {
      status: "completed",
      startedAt: "2026-12-29T00:00:00.000Z",
      mergedAt: MERGED_AT,
    });
    writeRunState(runsDir, "run-status-unmerged", {
      status: "completed",
      startedAt: "2026-12-28T00:00:00.000Z",
      mergedAt: null,
    });

    const mergedIo = createIoCapture();
    expect(await runCli(["status", "run-status-merged"], { stdout: mergedIo.stdout })).toBe(0);
    expect(mergedIo.getOut()).toContain("Status:    merged\n");
    expect(mergedIo.getOut()).toContain(`Merged:    ${formatLocalTimestamp(MERGED_AT)}`);

    const unmergedIo = createIoCapture();
    expect(await runCli(["status", "run-status-unmerged"], { stdout: unmergedIo.stdout })).toBe(0);
    expect(unmergedIo.getOut()).toContain("Status:    completed\n");

    const jsonIo = createIoCapture();
    expect(await runCli(["status", "run-status-merged", "--json"], { stdout: jsonIo.stdout })).toBe(
      0,
    );
    expect(JSON.parse(jsonIo.getOut()).status).toBe("completed");
    expect(JSON.parse(jsonIo.getOut()).merged_at).toBe(MERGED_AT);
  });

  test("pato status --json keeps raw UTC timestamps and includes short_id", async () => {
    const runId = "run-status-json-short";
    const startedAt = "2026-12-29T00:00:00.000Z";
    const statePath = writeRunState(runsDir, runId, {
      status: "completed",
      startedAt,
      mergedAt: MERGED_AT,
    });
    const raw = JSON.parse(readFileSync(statePath, "utf-8")) as StateFile;

    const io = createIoCapture();
    expect(await runCli(["status", runId, "--json"], { stdout: io.stdout })).toBe(0);
    const parsed = JSON.parse(io.getOut()) as StateFile & { short_id: string };
    expect(parsed.run_id).toBe(runId);
    expect(parsed.short_id).toBe(computeRunHash(runId).slice(0, 7));
    expect(parsed.started_at).toBe(startedAt);
    expect(parsed.started_at).toBe(raw.started_at);
    expect(parsed.updated_at).toBe(raw.updated_at);
    expect(parsed.updated_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    expect(parsed.merged_at).toBe(MERGED_AT);
    expect(io.getOut()).not.toContain(formatLocalTimestamp(startedAt));
  });

  test("pato status human output shows the 7-char short ID in the Run header", async () => {
    const runId = "run-status-header-short";
    writeRunState(runsDir, runId, {
      status: "running",
      startedAt: "2026-12-29T00:00:00.000Z",
    });

    const io = createIoCapture();
    expect(await runCli(["status", runId], { stdout: io.stdout })).toBe(0);
    const shortId = computeRunHash(runId).slice(0, 7);
    expect(io.getOut()).toContain(`Run:       ${runId} (${shortId})\n`);
  });

  test("formatStatusTable renders merged only for completed runs with merged_at set", () => {
    const base = {
      run_id: "20261229-000000-fmt",
      status: "completed",
      stage: "done",
      pid: null,
      started_at: "2026-12-29T00:00:00.000Z",
      updated_at: "2026-12-29T00:00:00.000Z",
      tasks: {},
    };
    const merged: StateFile = StateFileSchema.parse({ ...base, merged_at: MERGED_AT });
    const unmerged: StateFile = StateFileSchema.parse({ ...base, merged_at: null });
    expect(formatStatusTable(merged, false)).toContain("Status:    merged\n");
    expect(formatStatusTable(unmerged, false)).toContain("Status:    completed\n");
    expect(formatStatusTable(unmerged, false)).toContain("Merged:    no");
  });

  test("formatStatusTable renders the short ID and timestamps in the explicit time zone", () => {
    const startedAt = "2026-12-29T10:00:00.000Z";
    const updatedAt = "2026-12-29T11:30:00.000Z";
    const prCreatedAt = "2026-12-29T12:15:00.000Z";
    const state: StateFile = StateFileSchema.parse({
      run_id: "20261229-100000-tz",
      status: "completed",
      stage: "done",
      pid: null,
      started_at: startedAt,
      updated_at: updatedAt,
      merged_at: MERGED_AT,
      pr_url: "https://example.com/pr/1",
      pr_created_at: prCreatedAt,
      tasks: {},
    });

    const output = formatStatusTable(state, false, undefined, {
      shortId: "abc1234",
      timeZone: "America/New_York",
    });
    expect(output).toContain("Run:       20261229-100000-tz (abc1234)\n");
    expect(output).toContain("Started:   2026-12-29 05:00:00 EST\n");
    expect(output).toContain("Updated:   2026-12-29 06:30:00 EST\n");
    expect(output).toContain("Merged:    2026-12-29 05:00:00 EST");
    expect(output).toContain(
      "PR:        https://example.com/pr/1\nPR Created: 2026-12-29 07:15:00 EST\n",
    );
    expect(output).not.toContain(startedAt);
    expect(output).not.toContain(updatedAt);
    expect(output).not.toContain(prCreatedAt);
    expect(output).not.toContain(MERGED_AT);
  });

  test("formatStatusTable defaults the short ID to the 7-char run hash and uses local time", () => {
    const state: StateFile = StateFileSchema.parse({
      run_id: "20261229-100000-default",
      status: "running",
      stage: "executing",
      pid: null,
      started_at: "2026-12-29T10:00:00.000Z",
      updated_at: "2026-12-29T10:00:00.000Z",
      tasks: {},
    });
    const output = formatStatusTable(state, false, undefined, { timeZone: "UTC" });
    expect(output).toContain(
      `Run:       20261229-100000-default (${computeRunHash("20261229-100000-default").slice(0, 7)})\n`,
    );
    expect(output).toContain("Started:   2026-12-29 10:00:00 UTC\n");
    expect(output).toContain("Updated:   2026-12-29 10:00:00 UTC\n");
    expect(output).not.toContain("PR Created:");
  });

  test("formatStatusTable omits PR Created when no PR is displayed", () => {
    const state: StateFile = StateFileSchema.parse({
      run_id: "20261229-100000-nopr",
      status: "completed",
      stage: "done",
      pid: null,
      started_at: "2026-12-29T10:00:00.000Z",
      updated_at: "2026-12-29T10:00:00.000Z",
      pr_created_at: "2026-12-29T12:00:00.000Z",
      tasks: {},
    });
    const output = formatStatusTable(state, false, undefined, {
      shortId: "abc1234",
      timeZone: "UTC",
    });
    expect(output).not.toContain("PR Created:");
    expect(output).toContain("Merged:    no");
  });
});

describe("merged display CLI integration", () => {
  test("fixture writes merged_at as null, an ISO timestamp, or omits it in raw state.json", () => {
    const nullPath = writeRunState(runsDir, "fixture-null", {
      status: "completed",
      startedAt: "2026-12-27T00:00:00.000Z",
      mergedAt: null,
    });
    const setPath = writeRunState(runsDir, "fixture-set", {
      status: "completed",
      startedAt: "2026-12-27T00:00:00.000Z",
      mergedAt: MERGED_AT,
    });
    const omittedPath = writeRunState(runsDir, "fixture-omitted", {
      status: "completed",
      startedAt: "2026-12-27T00:00:00.000Z",
    });

    const rawNull = JSON.parse(readFileSync(nullPath, "utf-8")) as Record<string, unknown>;
    const rawSet = JSON.parse(readFileSync(setPath, "utf-8")) as Record<string, unknown>;
    const rawOmitted = JSON.parse(readFileSync(omittedPath, "utf-8")) as Record<string, unknown>;

    expect("merged_at" in rawNull).toBe(true);
    expect(rawNull.merged_at).toBeNull();
    expect(rawSet.merged_at).toBe(MERGED_AT);
    expect("merged_at" in rawOmitted).toBe(false);
  });

  test("completed runs with merged_at null or omitted display 'completed' in list, --here, and status", async () => {
    const repoRoot = await initTempRepo("unmerged-display-repo");
    const repoName = basename(repoRoot);
    writeRunState(runsDir, "run-null", {
      status: "completed",
      startedAt: "2026-12-29T00:00:00.000Z",
      repoRoot: realpathSync(repoRoot),
      mergedAt: null,
    });
    writeRunState(runsDir, "run-omitted", {
      status: "completed",
      startedAt: "2026-12-28T00:00:00.000Z",
      repoRoot: realpathSync(repoRoot),
    });

    for (const args of [["list"], ["list", "--here"]]) {
      const io = createIoCapture();
      expect(await runCli(args, { cwd: repoRoot, stdout: io.stdout, stderr: io.stderr })).toBe(0);
      expect(io.getErr()).toBe("");
      const rows = io.getOut().trimEnd().split("\n").slice(2).map(splitTableRow);
      expect(rows).toEqual([
        [
          shortIdOf("run-null"),
          "run-null",
          repoName,
          "completed",
          formatLocalTimestamp("2026-12-29T00:00:00.000Z"),
        ],
        [
          shortIdOf("run-omitted"),
          "run-omitted",
          repoName,
          "completed",
          formatLocalTimestamp("2026-12-28T00:00:00.000Z"),
        ],
      ]);
    }

    for (const runId of ["run-null", "run-omitted"]) {
      const io = createIoCapture();
      expect(await runCli(["status", runId], { stdout: io.stdout, stderr: io.stderr })).toBe(0);
      expect(io.getErr()).toBe("");
      expect(io.getOut()).toContain("Status:    completed\n");
      expect(io.getOut()).not.toContain("Status:    merged");
    }
  });

  test("merged runs keep status 'completed' and merged_at in --json output, and state.json is unchanged on disk", async () => {
    const repoRoot = await initTempRepo("merged-json-repo");
    const statePath = writeRunState(runsDir, "run-merged-json", {
      status: "completed",
      startedAt: "2026-12-29T00:00:00.000Z",
      repoRoot: realpathSync(repoRoot),
      mergedAt: MERGED_AT,
    });
    const rawBefore = readFileSync(statePath, "utf-8");

    // Display-only: the human-readable view shows merged...
    const listIo = createIoCapture();
    expect(
      await runCli(["list"], { cwd: repoRoot, stdout: listIo.stdout, stderr: listIo.stderr }),
    ).toBe(0);
    expect(splitTableRow(listIo.getOut().trimEnd().split("\n")[2]!)[3]).toBe("merged");

    const hereIo = createIoCapture();
    expect(
      await runCli(["list", "--here"], {
        cwd: repoRoot,
        stdout: hereIo.stdout,
        stderr: hereIo.stderr,
      }),
    ).toBe(0);
    expect(splitTableRow(hereIo.getOut().trimEnd().split("\n")[2]!)[3]).toBe("merged");

    const statusIo = createIoCapture();
    expect(
      await runCli(["status", "run-merged-json"], {
        stdout: statusIo.stdout,
        stderr: statusIo.stderr,
      }),
    ).toBe(0);
    expect(statusIo.getOut()).toContain("Status:    merged\n");

    // ...while every JSON surface keeps the raw persisted values.
    const listJsonIo = createIoCapture();
    expect(
      await runCli(["list", "--json"], {
        cwd: repoRoot,
        stdout: listJsonIo.stdout,
        stderr: listJsonIo.stderr,
      }),
    ).toBe(0);
    const listJson = JSON.parse(listJsonIo.getOut()) as RunSummary[];
    expect(listJson).toHaveLength(1);
    expect(listJson[0]!.status).toBe("completed");
    expect(listJson[0]!.merged_at).toBe(MERGED_AT);

    const hereJsonIo = createIoCapture();
    expect(
      await runCli(["list", "--here", "--json"], {
        cwd: repoRoot,
        stdout: hereJsonIo.stdout,
        stderr: hereJsonIo.stderr,
      }),
    ).toBe(0);
    const hereJson = JSON.parse(hereJsonIo.getOut()) as RunSummary[];
    expect(hereJson).toHaveLength(1);
    expect(hereJson[0]!.status).toBe("completed");
    expect(hereJson[0]!.merged_at).toBe(MERGED_AT);

    const statusJsonIo = createIoCapture();
    expect(
      await runCli(["status", "run-merged-json", "--json"], {
        stdout: statusJsonIo.stdout,
        stderr: statusJsonIo.stderr,
      }),
    ).toBe(0);
    const statusJson = JSON.parse(statusJsonIo.getOut()) as {
      status: string;
      merged_at: string | null;
    };
    expect(statusJson.status).toBe("completed");
    expect(statusJson.merged_at).toBe(MERGED_AT);

    // Reads never rewrite the persisted status.
    expect(readFileSync(statePath, "utf-8")).toBe(rawBefore);
    expect(JSON.parse(rawBefore).status).toBe("completed");
  });
});

describe("pato list short IDs and timestamps", () => {
  const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

  test("human STARTED uses formatLocalTimestamp while --json keeps raw UTC started_at and merged_at", async () => {
    const startedAt = "2026-12-27T13:05:09.000Z";
    writeRunState(runsDir, "run-ts-both", {
      status: "completed",
      startedAt,
      mergedAt: MERGED_AT,
    });

    const tableIo = createIoCapture();
    expect(await runCli(["list"], { stdout: tableIo.stdout, stderr: tableIo.stderr })).toBe(0);
    const row = splitTableRow(tableIo.getOut().trimEnd().split("\n")[2]!);
    expect(row[4]).toBe(formatLocalTimestamp(startedAt));
    expect(row[4]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \S+$/);
    expect(tableIo.getOut()).not.toContain(startedAt);

    const jsonIo = createIoCapture();
    expect(await runCli(["list", "--json"], { stdout: jsonIo.stdout, stderr: jsonIo.stderr })).toBe(
      0,
    );
    const parsed = JSON.parse(jsonIo.getOut()) as RunSummary[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.run_id).toBe("run-ts-both");
    expect(parsed[0]!.short_id).toBe(shortIdOf("run-ts-both"));
    expect(parsed[0]!.started_at).toBe(startedAt);
    expect(parsed[0]!.started_at).toMatch(UTC_ISO);
    expect(parsed[0]!.merged_at).toBe(MERGED_AT);
    expect(parsed[0]!.merged_at).toMatch(UTC_ISO);
    expect(jsonIo.getOut()).not.toContain(formatLocalTimestamp(startedAt));
  });

  test("--here --json keeps raw UTC started_at and merged_at with short_id", async () => {
    const repoRoot = await initTempRepo("here-json-raw-repo");
    const startedAt = "2026-12-30T08:00:00.000Z";
    writeRunState(runsDir, "run-here-raw", {
      status: "completed",
      startedAt,
      repoRoot: realpathSync(repoRoot),
      mergedAt: MERGED_AT,
    });

    const io = createIoCapture();
    expect(
      await runCli(["list", "--here", "--json"], {
        cwd: repoRoot,
        stdout: io.stdout,
        stderr: io.stderr,
      }),
    ).toBe(0);
    const parsed = JSON.parse(io.getOut()) as RunSummary[];
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.short_id).toBe(shortIdOf("run-here-raw"));
    expect(parsed[0]!.started_at).toBe(startedAt);
    expect(parsed[0]!.merged_at).toBe(MERGED_AT);
  });

  test("formatRunsTable renders STARTED in the requested zone while listRuns keeps UTC", () => {
    const startedAt = "2026-03-08T06:30:00.000Z";
    writeRunState(runsDir, "run-tz-listed", {
      status: "running",
      startedAt,
    });

    const [listed] = listRuns(runsDir);
    expect(listed!.started_at).toBe(startedAt);

    const table = formatRunsTable([listed!], { timeZone: "Asia/Tokyo" });
    const row = splitTableRow(table.trimEnd().split("\n")[2]!);
    expect(row).toEqual([
      shortIdOf("run-tz-listed"),
      "run-tz-listed",
      "-",
      "running",
      "2026-03-08 15:30:00 GMT+9",
    ]);
  });

  test("short IDs are computed across all runs so --here output is globally unambiguous", async () => {
    const [collideA, collideB] = findRunIdsCollidingAt7();
    expect(shortIdOf(collideA)).toBe(shortIdOf(collideB));

    const repoRoot = await initTempRepo("collide-here-repo");
    const otherRepo = createTempDir("pato-collide-other-");
    writeRunState(runsDir, collideA, {
      status: "completed",
      startedAt: "2026-11-01T00:00:00.000Z",
      repoRoot: realpathSync(repoRoot),
    });
    writeRunState(runsDir, collideB, {
      status: "running",
      startedAt: "2026-11-02T00:00:00.000Z",
      repoRoot: otherRepo,
    });

    const expectedA = computeRunHash(collideA).slice(0, expectedShortIdLength(collideA, collideB));
    expect(expectedA.length).toBeGreaterThan(7);

    // Global listing and --here listing agree on the ID for A, even though --here hides B.
    const allIo = createIoCapture();
    expect(await runCli(["list", "--json"], { stdout: allIo.stdout, stderr: allIo.stderr })).toBe(
      0,
    );
    const allById = new Map((JSON.parse(allIo.getOut()) as RunSummary[]).map((r) => [r.run_id, r]));
    expect(allById.get(collideA)?.short_id).toBe(expectedA);
    expect(allById.get(collideB)?.short_id).toBe(
      computeRunHash(collideB).slice(0, expectedShortIdLength(collideB, collideA)),
    );

    const hereIo = createIoCapture();
    expect(
      await runCli(["list", "--here", "--json"], {
        cwd: repoRoot,
        stdout: hereIo.stdout,
        stderr: hereIo.stderr,
      }),
    ).toBe(0);
    const hereParsed = JSON.parse(hereIo.getOut()) as RunSummary[];
    expect(hereParsed.map((r) => r.run_id)).toEqual([collideA]);
    expect(hereParsed[0]!.short_id).toBe(expectedA);

    const hereTableIo = createIoCapture();
    expect(
      await runCli(["list", "--here"], {
        cwd: repoRoot,
        stdout: hereTableIo.stdout,
        stderr: hereTableIo.stderr,
      }),
    ).toBe(0);
    const hereRow = splitTableRow(hereTableIo.getOut().trimEnd().split("\n")[2]!);
    expect(hereRow[0]).toBe(expectedA);
    expect(hereRow[1]).toBe(collideA);
  });
});
