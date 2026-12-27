import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatRunsTable,
  listRuns,
  runCli,
  type RunSummary,
} from "../src/cli.ts";
import { writeStateAtomic } from "../src/engine/runner.ts";
import type { RunStatus, StateFileInput } from "../src/schemas.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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
}

function writeRunState(
  repoRoot: string,
  dirName: string,
  opts: WriteRunOptions,
): string {
  const runDir = join(repoRoot, ".loom", "runs", dirName);
  mkdirSync(runDir, { recursive: true });
  const state: StateFileInput = {
    run_id: opts.runId ?? dirName,
    status: opts.status,
    pid: null,
    started_at: opts.startedAt,
    updated_at: opts.startedAt,
    tasks: {},
  };
  const statePath = join(runDir, "state.json");
  writeStateAtomic(statePath, state);
  return statePath;
}

function expectedSummary(
  runId: string,
  status: RunStatus,
  startedAt: string,
): RunSummary {
  return { run_id: runId, status, started_at: startedAt };
}

/**
 * Splits a formatted runs table into non-empty columns. The formatter separates
 * columns with two or more spaces, while IDs, statuses, and timestamps contain
 * no whitespace.
 */
function splitTableRow(line: string): string[] {
  return line.trimEnd().split(/\s{2,}/);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("listRuns", () => {
  test("returns [] when .loom/runs does not exist", () => {
    const repoRoot = createTempDir("loom-list-missing-");
    expect(listRuns(repoRoot)).toEqual([]);
  });

  test("returns [] when .loom/runs exists but is empty", () => {
    const repoRoot = createTempDir("loom-list-empty-");
    mkdirSync(join(repoRoot, ".loom", "runs"), { recursive: true });
    expect(listRuns(repoRoot)).toEqual([]);
  });

  test("lists runs sorted newest first by started_at, independent of creation order and run_id", () => {
    const repoRoot = createTempDir("loom-list-sort-");

    // Timestamp order (bbbb, dddd, aaaa) differs from ascending run_id order
    // (aaaa, bbbb, dddd) and descending run_id order (dddd, bbbb, aaaa), and
    // creation order is scrambled relative to all of them.
    writeRunState(repoRoot, "dddd-middle", {
      status: "running",
      startedAt: "2026-01-02T00:00:00.000Z",
    });
    writeRunState(repoRoot, "aaaa-oldest", {
      status: "aborted",
      startedAt: "2026-01-01T00:00:00.000Z",
    });
    writeRunState(repoRoot, "bbbb-newest", {
      status: "completed",
      startedAt: "2026-01-03T00:00:00.000Z",
    });

    expect(listRuns(repoRoot)).toEqual([
      expectedSummary("bbbb-newest", "completed", "2026-01-03T00:00:00.000Z"),
      expectedSummary("dddd-middle", "running", "2026-01-02T00:00:00.000Z"),
      expectedSummary("aaaa-oldest", "aborted", "2026-01-01T00:00:00.000Z"),
    ]);
  });

  test("tie-breaks identical started_at deterministically by run_id descending", () => {
    const repoRoot = createTempDir("loom-list-tie-");
    const sameStartedAt = "2026-02-01T12:00:00.000Z";

    // Create in ascending order to prove sorting is not creation-order based.
    writeRunState(repoRoot, "run-alpha", {
      status: "completed",
      startedAt: sameStartedAt,
    });
    writeRunState(repoRoot, "run-beta", {
      status: "running",
      startedAt: sameStartedAt,
    });
    writeRunState(repoRoot, "run-gamma", {
      status: "aborted",
      startedAt: sameStartedAt,
    });

    const runs = listRuns(repoRoot);
    expect(runs.map((r) => r.run_id)).toEqual([
      "run-gamma",
      "run-beta",
      "run-alpha",
    ]);
    expect(runs).toEqual([
      expectedSummary("run-gamma", "aborted", sameStartedAt),
      expectedSummary("run-beta", "running", sameStartedAt),
      expectedSummary("run-alpha", "completed", sameStartedAt),
    ]);
  });

  test("ignores files, directories without state.json, and malformed or invalid state.json", () => {
    const repoRoot = createTempDir("loom-list-ignore-");
    const runsRoot = join(repoRoot, ".loom", "runs");
    mkdirSync(runsRoot, { recursive: true });

    // Regular file inside .loom/runs
    writeFileSync(join(runsRoot, "not-a-run.txt"), "hello", "utf-8");

    // Directory without state.json
    mkdirSync(join(runsRoot, "no-state-dir"), { recursive: true });
    writeFileSync(join(runsRoot, "no-state-dir", "other.txt"), "nope", "utf-8");

    // Directory with invalid JSON state.json
    mkdirSync(join(runsRoot, "corrupt-json"), { recursive: true });
    writeFileSync(
      join(runsRoot, "corrupt-json", "state.json"),
      "{not valid json",
      "utf-8",
    );

    // Directory with valid JSON that does not satisfy the state schema
    mkdirSync(join(runsRoot, "invalid-schema"), { recursive: true });
    writeFileSync(
      join(runsRoot, "invalid-schema", "state.json"),
      JSON.stringify({
        run_id: "invalid-schema",
        status: "not-a-real-status",
        started_at: "2026-03-01T00:00:00.000Z",
      }),
      "utf-8",
    );

    // Valid runs that should still be returned
    writeRunState(repoRoot, "valid-older", {
      status: "running",
      startedAt: "2026-02-01T00:00:00.000Z",
    });
    writeRunState(repoRoot, "valid-newer", {
      status: "completed",
      startedAt: "2026-02-02T00:00:00.000Z",
    });

    expect(listRuns(repoRoot)).toEqual([
      expectedSummary("valid-newer", "completed", "2026-02-02T00:00:00.000Z"),
      expectedSummary("valid-older", "running", "2026-02-01T00:00:00.000Z"),
    ]);
  });
});

describe("formatRunsTable", () => {
  test("formats an empty list as 'No loom runs found.\\n'", () => {
    expect(formatRunsTable([])).toBe("No loom runs found.\n");
  });

  test("formats multiple runs into an aligned table preserving the provided order", () => {
    // Deliberately nonchronological input order: the formatter must not sort.
    const runs: RunSummary[] = [
      {
        run_id: "20261227-110000-middle",
        status: "running",
        started_at: "2026-12-27T11:00:00.000Z",
      },
      {
        run_id: "20261227-130000-newest",
        status: "awaiting_approval",
        started_at: "2026-12-27T13:00:00.000Z",
      },
      {
        run_id: "20261227-100000-oldest",
        status: "completed",
        started_at: "2026-12-27T10:00:00.000Z",
      },
    ];

    const table = formatRunsTable(runs);
    expect(table.endsWith("\n")).toBe(true);

    const lines = table.trimEnd().split("\n");
    expect(lines).toHaveLength(2 + runs.length);

    const headerLine = lines[0]!;
    const separatorLine = lines[1]!;
    const headerRunIdCol = headerLine.indexOf("RUN ID");
    const headerStatusCol = headerLine.indexOf("STATUS");
    const headerStartedCol = headerLine.indexOf("STARTED");

    expect(headerRunIdCol).toBe(0);
    expect(headerStatusCol).toBeGreaterThan(headerRunIdCol);
    expect(headerStartedCol).toBeGreaterThan(headerStatusCol);

    // Dashed separator row with one dashed group per column
    expect(separatorLine).toMatch(/^-+\s+-+\s+-+$/);
    expect(separatorLine.trim().split(/\s+/)).toHaveLength(3);

    for (let i = 0; i < runs.length; i++) {
      const run = runs[i]!;
      const row = lines[2 + i]!;
      expect(row).toContain(run.run_id);
      expect(row).toContain(run.status);
      expect(row).toContain(run.started_at);
      // Columns align with the header columns and rows keep input order
      expect(row.indexOf(run.run_id)).toBe(headerRunIdCol);
      expect(row.indexOf(run.status)).toBe(headerStatusCol);
      expect(row.indexOf(run.started_at)).toBe(headerStartedCol);
    }
  });
});

describe("loom list CLI command", () => {
  test("prints 'No loom runs found.' when there are no runs", async () => {
    const repoRoot = createTempDir("loom-list-cli-empty-");
    const io = createIoCapture();

    const code = await runCli(["list"], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");
    expect(io.getOut()).toBe("No loom runs found.\n");
  });

  test("lists multiple runs sorted newest first with all statuses and timestamps", async () => {
    const repoRoot = createTempDir("loom-list-cli-multi-");

    // Create in scrambled order, use neutral IDs that do not embed status
    // words, and cover all requested statuses.
    writeRunState(repoRoot, "run-delta", {
      status: "aborted",
      startedAt: "2026-12-27T10:00:00.000Z",
    });
    writeRunState(repoRoot, "run-beta", {
      status: "running",
      startedAt: "2026-12-27T11:00:00.000Z",
    });
    writeRunState(repoRoot, "run-alpha", {
      status: "completed",
      startedAt: "2026-12-27T13:00:00.000Z",
    });
    writeRunState(repoRoot, "run-gamma", {
      status: "awaiting_approval",
      startedAt: "2026-12-27T12:00:00.000Z",
    });

    const io = createIoCapture();
    const code = await runCli(["list"], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");

    const out = io.getOut();
    const lines = out.trimEnd().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);

    const headerCells = splitTableRow(lines[0]!);
    expect(headerCells).toEqual(["RUN ID", "STATUS", "STARTED"]);

    const dataLines = lines.slice(2);
    expect(dataLines).toHaveLength(4);

    const expectedOrder: Array<{
      runId: string;
      status: RunStatus;
      startedAt: string;
    }> = [
      {
        runId: "run-alpha",
        status: "completed",
        startedAt: "2026-12-27T13:00:00.000Z",
      },
      {
        runId: "run-gamma",
        status: "awaiting_approval",
        startedAt: "2026-12-27T12:00:00.000Z",
      },
      {
        runId: "run-beta",
        status: "running",
        startedAt: "2026-12-27T11:00:00.000Z",
      },
      {
        runId: "run-delta",
        status: "aborted",
        startedAt: "2026-12-27T10:00:00.000Z",
      },
    ];

    expectedOrder.forEach((expected, index) => {
      const cells = splitTableRow(dataLines[index]!);
      expect(cells).toEqual([expected.runId, expected.status, expected.startedAt]);
    });
  });

  test("--json outputs a valid RunSummary array sorted newest first", async () => {
    const repoRoot = createTempDir("loom-list-cli-json-");
    writeRunState(repoRoot, "run-old", {
      status: "aborted",
      startedAt: "2026-12-27T08:00:00.000Z",
    });
    writeRunState(repoRoot, "run-new", {
      status: "completed",
      startedAt: "2026-12-27T09:00:00.000Z",
    });

    const io = createIoCapture();
    const code = await runCli(["list", "--json"], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");

    const parsed = JSON.parse(io.getOut()) as RunSummary[];
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toEqual([
      expectedSummary("run-new", "completed", "2026-12-27T09:00:00.000Z"),
      expectedSummary("run-old", "aborted", "2026-12-27T08:00:00.000Z"),
    ]);
  });

  test("--json outputs [] when there are no runs", async () => {
    const repoRoot = createTempDir("loom-list-cli-json-empty-");
    const io = createIoCapture();

    const code = await runCli(["list", "--json"], {
      cwd: repoRoot,
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getErr()).toBe("");
    expect(JSON.parse(io.getOut())).toEqual([]);
  });

  test("--help usage output includes the list command", async () => {
    const io = createIoCapture();

    const code = await runCli(["--help"], {
      stdout: io.stdout,
      stderr: io.stderr,
    });

    expect(code).toBe(0);
    expect(io.getOut()).toContain("Usage: loom");
    expect(io.getOut()).toMatch(/^\s*list\b/m);
  });
});
