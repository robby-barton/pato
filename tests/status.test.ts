import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { getUsageText, runCli } from "../src/cli.ts";
import { runGit } from "../src/engine/git.ts";
import { computeRunHash, formatShortIds } from "../src/engine/run-id.ts";
import { writeStateAtomic } from "../src/engine/runner.ts";
import { formatLocalTimestamp } from "../src/engine/time.ts";
import type { ReposMap, RunStatus, StateFileInput, TaskStatus } from "../src/schemas.ts";

const tempDirs: string[] = [];
let runsRoot = "";

const ACTIVE_STATUSES = ["planning", "awaiting_approval", "running", "partial_failure"] as const;

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempRepo(name: string): Promise<string> {
  const base = createTempDir("pato-status-git-");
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

interface RunFixture {
  runId: string;
  status: RunStatus;
  startedAt: string;
  /** Overrides the stored `updated_at`; defaults to the write time that `writeStateAtomic` stamps. */
  updatedAt?: string;
  repoRoot?: string;
  repos?: ReposMap;
  mergedAt?: string;
  /** One entry per task; tasks are named task-1, task-2, ... */
  tasks?: TaskStatus[];
  spec?: string;
  /** Writes tasks.json carrying only `repo_root`, so the run's repo is discoverable only from it. */
  tasksRepoRoot?: string;
}

function writeRun(fixture: RunFixture): void {
  const runDir = join(runsRoot, fixture.runId);
  const tasks = Object.fromEntries(
    (fixture.tasks ?? []).map((status, index) => [
      `task-${index + 1}`,
      {
        status,
        attempts: 0,
        investigated: false,
        worktree: null,
        commit_sha: null,
        last_error: null,
        skip_review: false,
      },
    ]),
  );
  const state: StateFileInput = {
    run_id: fixture.runId,
    status: fixture.status,
    pid: null,
    started_at: fixture.startedAt,
    updated_at: fixture.updatedAt ?? fixture.startedAt,
    merged_at: fixture.mergedAt ?? null,
    tasks,
    ...(fixture.repoRoot !== undefined ? { repo_root: fixture.repoRoot } : {}),
    ...(fixture.repos !== undefined ? { repos: fixture.repos } : {}),
  };
  const statePath = join(runDir, "state.json");
  writeStateAtomic(statePath, state);
  if (fixture.updatedAt !== undefined) {
    // writeStateAtomic always stamps the current time, so restore the fixture's value afterwards.
    const stored = JSON.parse(readFileSync(statePath, "utf-8")) as Record<string, unknown>;
    writeFileSync(
      statePath,
      `${JSON.stringify({ ...stored, updated_at: fixture.updatedAt }, null, 2)}\n`,
      "utf-8",
    );
  }

  if (fixture.spec !== undefined) {
    writeFileSync(join(runDir, "spec.md"), fixture.spec, "utf-8");
  }
  if (fixture.tasksRepoRoot !== undefined) {
    writeFileSync(
      join(runDir, "tasks.json"),
      `${JSON.stringify(
        {
          run_id: fixture.runId,
          base_branch: "main",
          feature_branch: `feat/${fixture.runId}`,
          repo_root: fixture.tasksRepoRoot,
          tasks: [],
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );
  }
}

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function cli(args: string[], cwd: string): Promise<CliResult> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(args, {
    cwd,
    runsDir: runsRoot,
    stdout: (text: string) => {
      stdout += text;
    },
    stderr: (text: string) => {
      stderr += text;
    },
  });
  return { code, stdout, stderr };
}

/** Runs the CLI, asserts a clean exit 0 with no stderr, and returns stdout. */
async function stdoutOf(args: string[], cwd: string): Promise<string> {
  const result = await cli(args, cwd);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return result.stdout;
}

/** Short IDs for every run currently stored under `runsRoot` (run directory name == run_id). */
function shortIdsForStoredRuns(): Map<string, string> {
  return formatShortIds(readdirSync(runsRoot));
}

/** Splits dashboard table rows (after the header and divider) into their columns. */
function dashboardRows(stdout: string): string[][] {
  return stdout
    .split("\n")
    .slice(2)
    .filter((line) => line.trim().length > 0 && !line.startsWith("Run "))
    .map((line) => line.split(/\s{2,}/));
}

beforeEach(() => {
  runsRoot = join(createTempDir("pato-status-runs-"), "runs");
  mkdirSync(runsRoot, { recursive: true });
});

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("bare pato status: no active runs in scope", () => {
  // Each terminal kind is, in turn, the newest run by started_at. Every decoy starts earlier but
  // has the latest updated_at, so selecting by updated_at (or by fixture order) would fail.
  const TERMINAL_KINDS: Array<{
    label: string;
    status: RunStatus;
    mergedAt?: string;
    display: string;
  }> = [
    { label: "completed", status: "completed", display: "completed" },
    {
      label: "merged",
      status: "completed",
      mergedAt: "2026-12-27T12:00:00.000Z",
      display: "merged",
    },
    { label: "aborted", status: "aborted", display: "aborted" },
    { label: "planning_failed", status: "planning_failed", display: "planning_failed" },
  ];

  for (const kind of TERMINAL_KINDS) {
    test(`falls back to the newest ${kind.label} run by started_at, not updated_at, with a note`, async () => {
      const repo = await initTempRepo(`fallback-${kind.label}`);
      const other = await initTempRepo(`fallback-${kind.label}-other`);
      const newestId = `newest-${kind.label}`;

      // Newest by started_at, but least recently updated: must win.
      writeRun({
        runId: newestId,
        status: kind.status,
        startedAt: "2026-12-28T10:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        mergedAt: kind.mergedAt,
        repoRoot: repo,
      });
      // Older by started_at, most recently updated: must lose to the newest.
      for (const [index, decoy] of TERMINAL_KINDS.filter((k) => k !== kind).entries()) {
        writeRun({
          runId: `older-${decoy.label}`,
          status: decoy.status,
          startedAt: `2026-12-2${index + 1}T10:00:00.000Z`,
          updatedAt: "2026-12-30T00:00:00.000Z",
          mergedAt: decoy.mergedAt,
          repoRoot: repo,
        });
      }
      // Newer and active, but in another repo: must not be picked from this repo.
      writeRun({
        runId: "elsewhere-running",
        status: "running",
        startedAt: "2026-12-31T10:00:00.000Z",
        repoRoot: other,
      });

      const bare = await stdoutOf(["status"], repo);
      expect(bare).toBe(
        `No active runs — showing most recent\n\n${await stdoutOf(["status", newestId], repo)}`,
      );
      expect(bare).toContain(`Run:       ${newestId}`);
      expect(bare).toContain(`Status:    ${kind.display}`);
      expect(bare).not.toContain("elsewhere-running");

      const json = await stdoutOf(["status", "--json"], repo);
      expect(json).toBe(await stdoutOf(["status", newestId, "--json"], repo));
      expect(JSON.parse(json).run_id).toBe(newestId);
    });
  }
});

describe("bare pato status: no runs in scope", () => {
  test("prints a clean 'No runs found.' with exit 0 when no runs exist at all", async () => {
    // The runs directory itself does not exist yet.
    runsRoot = join(createTempDir("pato-status-none-"), "runs");
    const cwd = createTempDir("pato-status-nongit-");

    expect(await stdoutOf(["status"], cwd)).toBe("No runs found.\n");
    expect(await stdoutOf(["status", "--json"], cwd)).toBe("[]\n");
  });

  test("prints 'No runs found.' when runs exist but none belong to the current repo", async () => {
    const repo = await initTempRepo("empty-scope-app");
    const other = await initTempRepo("empty-scope-other");
    writeRun({
      runId: "only-elsewhere",
      status: "running",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: other,
    });

    expect(await stdoutOf(["status"], repo)).toBe("No runs found.\n");
    expect(await stdoutOf(["status", "--json"], repo)).toBe("[]\n");
  });
});

describe("bare pato status: exactly one active run in scope", () => {
  for (const status of ACTIVE_STATUSES) {
    test(`renders the identical full view for a single '${status}' run, beating newer completed and merged runs`, async () => {
      const repo = await initTempRepo(`single-${status}`);
      const runId = `active-${status}`;
      writeRun({
        runId,
        status,
        startedAt: "2026-12-26T10:00:00.000Z",
        repoRoot: repo,
        tasks: status === "planning" ? [] : ["merged", "running"],
      });
      writeRun({
        runId: "newer-completed",
        status: "completed",
        startedAt: "2026-12-27T10:00:00.000Z",
        repoRoot: repo,
      });
      writeRun({
        runId: "newest-merged",
        status: "completed",
        startedAt: "2026-12-28T10:00:00.000Z",
        mergedAt: "2026-12-28T11:00:00.000Z",
        repoRoot: repo,
      });

      const bare = await stdoutOf(["status"], repo);
      expect(bare).toBe(await stdoutOf(["status", runId], repo));
      expect(bare).not.toContain("No active runs");
      expect(bare).not.toContain('Run "pato status <id>" for details.');
      expect(bare).toContain(`Run:       ${runId}`);
      expect(bare).toContain(`Status:    ${status}`);

      const json = await stdoutOf(["status", "--json"], repo);
      expect(json).toBe(await stdoutOf(["status", runId, "--json"], repo));
      expect(JSON.parse(json).run_id).toBe(runId);
    });
  }
});

describe("bare pato status: two or more active runs in scope", () => {
  const longPrompt =
    "Refactor the billing pipeline so every invoice is reconciled against ledger entries nightly TAILMARK";
  const truncatedGoal = `${longPrompt.slice(0, 47).trimEnd()}...`;

  function writeDashboardFixtures(repo: string, other: string): void {
    writeRun({
      runId: "dash-planning",
      status: "planning",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repo,
    });
    writeRun({
      runId: "dash-awaiting",
      status: "awaiting_approval",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repo,
    });
    writeRun({
      runId: "dash-running",
      status: "running",
      startedAt: "2026-12-28T09:00:00.000Z",
      repoRoot: repo,
      tasks: ["merged", "merged", "merged", "running", "pending", "pending"],
      spec: `# ${longPrompt}\n\nMore detail.\n`,
    });
    writeRun({
      runId: "dash-partial",
      status: "partial_failure",
      startedAt: "2026-12-28T10:00:00.000Z",
      repoRoot: repo,
      tasks: ["merged", "blocked"],
      spec: "Short goal\n",
    });
    // Inactive runs in the same repo are excluded from the dashboard.
    writeRun({
      runId: "dash-completed",
      status: "completed",
      startedAt: "2026-12-28T11:00:00.000Z",
      repoRoot: repo,
    });
    writeRun({
      runId: "dash-merged",
      status: "completed",
      startedAt: "2026-12-28T12:00:00.000Z",
      mergedAt: "2026-12-28T12:30:00.000Z",
      repoRoot: repo,
    });
    // An active run in another repo is excluded from this repo's dashboard.
    writeRun({
      runId: "dash-other-repo",
      status: "running",
      startedAt: "2026-12-28T13:00:00.000Z",
      repoRoot: other,
    });
  }

  test("renders a compact dashboard with 7-char short IDs, statuses, progress, local timestamps, and a footer", async () => {
    const repo = await initTempRepo("dash-app");
    const other = await initTempRepo("dash-other");
    writeDashboardFixtures(repo, other);

    const ids = shortIdsForStoredRuns();
    const human = await stdoutOf(["status"], repo);

    const lines = human.split("\n");
    expect(lines[0]!.startsWith("ID")).toBe(true);
    for (const column of ["STATUS", "PROGRESS", "STARTED", "REPO", "GOAL"]) {
      expect(lines[0]).toContain(column);
    }
    expect(human).not.toContain("No active runs");

    const rows = dashboardRows(human);
    expect(rows.map((row) => row[0])).toEqual([
      ids.get("dash-partial"),
      ids.get("dash-running"),
      ids.get("dash-awaiting"),
      ids.get("dash-planning"),
    ]);

    // Expected columns: [ID, STATUS, PROGRESS, STARTED, REPO, GOAL].
    expect(rows[0]).toEqual([
      computeRunHash("dash-partial").slice(0, 7),
      "partial_failure",
      "1/2 merged",
      formatLocalTimestamp("2026-12-28T10:00:00.000Z"),
      "dash-app",
      "Short goal",
    ]);
    expect(rows[1]).toEqual([
      computeRunHash("dash-running").slice(0, 7),
      "running",
      "3/6 merged",
      formatLocalTimestamp("2026-12-28T09:00:00.000Z"),
      "dash-app",
      truncatedGoal,
    ]);
    expect(rows[2]).toEqual([
      computeRunHash("dash-awaiting").slice(0, 7),
      "awaiting_approval",
      "awaiting_approval",
      formatLocalTimestamp("2026-12-27T10:00:00.000Z"),
      "dash-app",
      "-",
    ]);
    expect(rows[3]).toEqual([
      computeRunHash("dash-planning").slice(0, 7),
      "planning",
      "planning",
      formatLocalTimestamp("2026-12-26T10:00:00.000Z"),
      "dash-app",
      "-",
    ]);

    for (const runId of ["dash-partial", "dash-running", "dash-awaiting", "dash-planning"]) {
      expect(ids.get(runId)).toHaveLength(7);
    }

    // Long prompts are truncated with '...' so the tail never reaches the table.
    expect(truncatedGoal.length).toBeLessThanOrEqual(50);
    expect(truncatedGoal.endsWith("...")).toBe(true);
    expect(human).not.toContain("TAILMARK");

    // Inactive and out-of-repo runs never appear.
    for (const excluded of ["dash-completed", "dash-merged", "dash-other-repo"]) {
      expect(human).not.toContain(ids.get(excluded)!);
    }

    expect(human.endsWith('\nRun "pato status <id>" for details.\n')).toBe(true);
  });

  test("renders the same dashboard for --json as a structured array of active runs", async () => {
    const repo = await initTempRepo("dash-json-app");
    const other = await initTempRepo("dash-json-other");
    writeDashboardFixtures(repo, other);

    const ids = shortIdsForStoredRuns();
    const json = JSON.parse(await stdoutOf(["status", "--json"], repo)) as Array<
      Record<string, unknown>
    >;
    expect(json.map((run) => run.run_id)).toEqual([
      "dash-partial",
      "dash-running",
      "dash-awaiting",
      "dash-planning",
    ]);

    expect(json[1]).toMatchObject({
      run_id: "dash-running",
      short_id: ids.get("dash-running"),
      status: "running",
      display_status: "running",
      progress: "3/6 merged",
      repo: "dash-json-app",
      repo_root: repo,
      goal: truncatedGoal,
      started_at: "2026-12-28T09:00:00.000Z",
      pid: null,
      pid_alive: false,
    });
    expect(json[3]).toMatchObject({ run_id: "dash-planning", progress: "planning", goal: "-" });
  });

  test("labels multi-repo runs with their repo aliases and scopes them to every repo they reference", async () => {
    const api = await initTempRepo("svc-api");
    const web = await initTempRepo("svc-web");
    const repos: ReposMap = {
      api: { path: api, base_branch: "main", feature_branch: "feat/multi" },
      web: { path: web, base_branch: "main", feature_branch: "feat/multi" },
    };
    writeRun({
      runId: "multi-run",
      status: "running",
      startedAt: "2026-12-27T10:00:00.000Z",
      repos,
      tasks: ["pending"],
    });
    writeRun({
      runId: "api-only",
      status: "planning",
      startedAt: "2026-12-28T10:00:00.000Z",
      repoRoot: api,
    });

    const ids = shortIdsForStoredRuns();
    const fromApi = await stdoutOf(["status"], api);
    const rows = dashboardRows(fromApi);
    expect(rows).toEqual([
      [
        ids.get("api-only")!,
        "planning",
        "planning",
        formatLocalTimestamp("2026-12-28T10:00:00.000Z"),
        "svc-api",
        "-",
      ],
      [
        ids.get("multi-run")!,
        "running",
        "0/1 merged",
        formatLocalTimestamp("2026-12-27T10:00:00.000Z"),
        "api,web",
        "-",
      ],
    ]);

    // From the web repo only the multi-repo run is in scope, so it renders as a single full view.
    const fromWeb = await stdoutOf(["status"], web);
    expect(fromWeb).toBe(await stdoutOf(["status", "multi-run"], web));
    expect(fromWeb).not.toContain("api-only");
  });
});

describe("bare pato status: repo scoping", () => {
  test("ignores active runs from other repos when run inside a git repo", async () => {
    const repoA = await initTempRepo("scope-a");
    const repoB = await initTempRepo("scope-b");
    writeRun({
      runId: "a-running",
      status: "running",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repoA,
    });
    writeRun({
      runId: "b-planning",
      status: "planning",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repoB,
    });
    writeRun({
      runId: "b-running",
      status: "running",
      startedAt: "2026-12-28T10:00:00.000Z",
      repoRoot: repoB,
    });

    // Repo A has one active run; repo B's two active runs must not turn this into a dashboard.
    const fromA = await stdoutOf(["status"], repoA);
    expect(fromA).toBe(await stdoutOf(["status", "a-running"], repoA));
    expect(fromA).not.toContain("b-planning");
    expect(fromA).not.toContain("b-running");

    // Repo B sees its own two active runs as a dashboard and nothing from A.
    const ids = shortIdsForStoredRuns();
    const fromB = await stdoutOf(["status"], repoB);
    expect(dashboardRows(fromB).map((row) => row[0])).toEqual([
      ids.get("b-running"),
      ids.get("b-planning"),
    ]);
    expect(fromB).not.toContain(ids.get("a-running")!);
  });

  test("falls back to the most recent run in the current repo rather than another repo's active run", async () => {
    const repoA = await initTempRepo("fallback-scope-a");
    const repoB = await initTempRepo("fallback-scope-b");
    writeRun({
      runId: "a-completed",
      status: "completed",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repoA,
    });
    writeRun({
      runId: "b-running",
      status: "running",
      startedAt: "2026-12-28T10:00:00.000Z",
      repoRoot: repoB,
    });

    const bare = await stdoutOf(["status"], repoA);
    expect(bare).toBe(
      `No active runs — showing most recent\n\n${await stdoutOf(["status", "a-completed"], repoA)}`,
    );
    expect(bare).not.toContain("b-running");
  });

  test("--all includes active runs from other repos when the current repo has none", async () => {
    const repoA = await initTempRepo("all-single-a");
    const repoB = await initTempRepo("all-single-b");
    writeRun({
      runId: "a-completed",
      status: "completed",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repoA,
    });
    writeRun({
      runId: "b-running",
      status: "running",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repoB,
    });

    const withAll = await stdoutOf(["status", "--all"], repoA);
    expect(withAll).toBe(await stdoutOf(["status", "b-running"], repoA));
    expect(withAll).not.toContain("No active runs");

    expect(JSON.parse(await stdoutOf(["status", "--all", "--json"], repoA)).run_id).toBe(
      "b-running",
    );
  });

  test("--all combines active runs from every repo into the dashboard", async () => {
    const repoA = await initTempRepo("all-dash-a");
    const repoB = await initTempRepo("all-dash-b");
    writeRun({
      runId: "a-running",
      status: "running",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repoA,
    });
    writeRun({
      runId: "b-awaiting",
      status: "awaiting_approval",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repoB,
    });

    // Without --all the single repo-A run is shown in full.
    expect(await stdoutOf(["status"], repoA)).toBe(await stdoutOf(["status", "a-running"], repoA));

    const ids = shortIdsForStoredRuns();
    const withAll = await stdoutOf(["status", "--all"], repoA);
    expect(dashboardRows(withAll).map((row) => row[0])).toEqual([
      ids.get("b-awaiting"),
      ids.get("a-running"),
    ]);
    expect(withAll.endsWith('\nRun "pato status <id>" for details.\n')).toBe(true);

    const json = JSON.parse(await stdoutOf(["status", "--all", "--json"], repoA)) as Array<{
      run_id: string;
    }>;
    expect(json.map((run) => run.run_id)).toEqual(["b-awaiting", "a-running"]);
  });

  test("outside any git repo, bare status includes active runs from every repo", async () => {
    const repoA = await initTempRepo("nongit-a");
    const repoB = await initTempRepo("nongit-b");
    writeRun({
      runId: "a-running",
      status: "running",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repoA,
    });
    writeRun({
      runId: "b-partial",
      status: "partial_failure",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repoB,
    });
    const nonGit = createTempDir("pato-status-nongit-");

    const human = await stdoutOf(["status"], nonGit);
    expect(human).toBe(await stdoutOf(["status", "--all"], nonGit));
    const ids = shortIdsForStoredRuns();
    expect(dashboardRows(human).map((row) => row[0])).toEqual([
      ids.get("b-partial"),
      ids.get("a-running"),
    ]);

    const json = JSON.parse(await stdoutOf(["status", "--json"], nonGit)) as Array<{
      run_id: string;
    }>;
    expect(json.map((run) => run.run_id)).toEqual(["b-partial", "a-running"]);
  });

  test("explicit <run-id> resolves any run regardless of current repo or other active runs", async () => {
    const repoA = await initTempRepo("explicit-a");
    const repoB = await initTempRepo("explicit-b");
    writeRun({
      runId: "a-planning",
      status: "planning",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: repoA,
    });
    writeRun({
      runId: "a-running",
      status: "running",
      startedAt: "2026-12-27T10:00:00.000Z",
      repoRoot: repoA,
    });
    writeRun({
      runId: "b-completed",
      status: "completed",
      startedAt: "2026-12-25T10:00:00.000Z",
      repoRoot: repoB,
    });
    const nonGit = createTempDir("pato-status-nongit-");

    const fromB = await stdoutOf(["status", "b-completed"], repoB);
    expect(await stdoutOf(["status", "b-completed"], repoA)).toBe(fromB);
    expect(await stdoutOf(["status", "b-completed"], nonGit)).toBe(fromB);
    expect(fromB).toContain("Run:       b-completed");

    const json = JSON.parse(await stdoutOf(["status", "b-completed", "--json"], repoA));
    expect(json.run_id).toBe("b-completed");
    expect(json).toEqual(JSON.parse(await stdoutOf(["status", "b-completed", "--json"], nonGit)));
  });

  test("matches runs through symlinked repo paths and the tasks.json repo_root fallback", async () => {
    const repoA = await initTempRepo("symlink-a");
    const repoB = await initTempRepo("symlink-b");
    const linkDir = createTempDir("pato-status-links-");
    const linkToA = join(linkDir, "a-link");
    symlinkSync(repoA, linkToA);

    // Recorded through the symlink path.
    writeRun({
      runId: "via-link",
      status: "running",
      startedAt: "2026-12-26T10:00:00.000Z",
      repoRoot: linkToA,
    });
    // No repo_root in state.json; only tasks.json knows which repo it belongs to.
    writeRun({
      runId: "via-tasks",
      status: "planning",
      startedAt: "2026-12-27T10:00:00.000Z",
      tasksRepoRoot: repoA,
    });
    // Spans repo A (through a symlink) and repo B.
    writeRun({
      runId: "multi-link",
      status: "awaiting_approval",
      startedAt: "2026-12-28T10:00:00.000Z",
      repos: {
        api: { path: linkToA, base_branch: "main", feature_branch: "feat/multi" },
        web: { path: repoB, base_branch: "main", feature_branch: "feat/multi" },
      },
    });

    const ids = shortIdsForStoredRuns();
    for (const cwd of [repoA, linkToA]) {
      const human = await stdoutOf(["status"], cwd);
      expect(dashboardRows(human).map((row) => row[0])).toEqual([
        ids.get("multi-link"),
        ids.get("via-tasks"),
        ids.get("via-link"),
      ]);
      const json = JSON.parse(await stdoutOf(["status", "--json"], cwd)) as Array<{
        run_id: string;
      }>;
      expect(json.map((run) => run.run_id)).toEqual(["multi-link", "via-tasks", "via-link"]);
    }

    const rowsA = dashboardRows(await stdoutOf(["status"], repoA));
    expect(rowsA.find((row) => row[0] === ids.get("via-link"))?.[4]).toBe(basename(linkToA));
    expect(rowsA.find((row) => row[0] === ids.get("via-tasks"))?.[4]).toBe("symlink-a");
    expect(rowsA.find((row) => row[0] === ids.get("multi-link"))?.[4]).toBe("api,web");

    // From repo B only the multi-repo run references it, so it renders as one full view.
    const fromB = await stdoutOf(["status"], repoB);
    expect(fromB).toBe(await stdoutOf(["status", "multi-link"], repoB));
    expect(fromB).not.toContain("via-link");
    expect(fromB).not.toContain("via-tasks");
  });
});

describe("pato status: E2E healing summary", () => {
  async function renderStatus(e2eGates: StateFileInput["e2e_gates"], ...flags: string[]) {
    const runId = "20261229-090000-e2e-status";
    writeStateAtomic(join(runsRoot, runId, "state.json"), {
      run_id: runId,
      status: "partial_failure",
      pid: null,
      started_at: "2026-12-29T09:00:00.000Z",
      updated_at: "2026-12-29T09:00:00.000Z",
      e2e_gates: e2eGates,
      tasks: {},
    });
    let out = "";
    const code = await runCli(["status", runId, ...flags], {
      runsDir: runsRoot,
      stdout: (text) => {
        out += text;
      },
    });
    expect(code).toBe(0);
    return out;
  }

  test("summarizes single-repo healing below the E2E Gates line", async () => {
    const out = await renderStatus({
      status: "failed",
      results: [],
      last_log: "e2e.k1.builder.a4.jsonl",
      healing: { phase: "exhausted", attempts: 4, investigated: true },
    });

    expect(out).toContain(
      "E2E Gates: failed\n  failed, healing exhausted, attempts 4, last_log e2e.k1.builder.a4.jsonl\nDaemon:",
    );
  });

  test("summarizes each repo of a multi-repo run, omitting repos without E2E activity", async () => {
    const e2eGates = {
      status: "failed" as const,
      results: [],
      repos: {
        api: { status: "passed" as const, results: [], last_log: "e2e.k1.gate.a1.log" },
        web: {
          status: "failed" as const,
          results: [],
          last_log: "e2e.k2.reviewer.a2.jsonl",
          healing: { phase: "reviewing" as const, attempts: 2, investigated: false },
        },
        docs: { status: "skipped" as const, results: [] },
      },
    };

    const out = await renderStatus(e2eGates);

    expect(out).toContain(
      "E2E Gates: failed\n" +
        "  api: passed, last_log e2e.k1.gate.a1.log\n" +
        "  web: failed, healing reviewing, attempts 2, last_log e2e.k2.reviewer.a2.jsonl\n" +
        "Daemon:",
    );
    expect(out).not.toContain("docs:");
    expect(JSON.parse(await renderStatus(e2eGates, "--json")).e2e_gates).toEqual(e2eGates);
  });

  test("adds no lines for state without E2E healing metadata", async () => {
    const out = await renderStatus({ status: "failed", results: [] });

    expect(out).toContain("E2E Gates: failed\nDaemon:");
  });
});

describe("status help", () => {
  async function statusHelp(): Promise<string> {
    const result = await cli(["help", "status"], createTempDir("pato-status-help-"));
    expect(result.code).toBe(0);
    return result.stdout;
  }

  test("documents bare 'pato status' behavior and the --all flag", async () => {
    const help = await statusHelp();
    expect(help).toContain("usage: pato status [<run-id>] [options]");
    expect(help).toContain("Without <run-id>, show the active run in this repository");
    expect(help).toMatch(/--all\s+Without <run-id>, include runs from every repository/);
    expect(help).toContain("--json");
  });

  test("documents the multi-run dashboard and the most-recent-run fallback for bare 'pato status'", async () => {
    const help = await statusHelp();
    expect(help).toContain("a dashboard\nwhen several are active, or else the most recent run");
  });

  test("usage lists status and is printed by --help", async () => {
    const result = await cli(["--help"], createTempDir("pato-status-help-"));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(getUsageText());
    expect(result.stdout).toMatch(/^ {2}status\s+Show run and task statuses/m);
  });
});
