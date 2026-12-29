import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTIVE_RUN_STATUSES,
  type ActiveRunDashboardEntry,
  formatActiveRunsDashboard,
  formatRunProgress,
  isActiveRunStatus,
  parseCliArgs,
  readRunGoal,
} from "../src/cli.ts";
import type { RunStatus, StateFile } from "../src/schemas.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseCliArgs --all", () => {
  test("parses --all as a boolean flag", () => {
    const parsed = parseCliArgs(["status", "--all"]);
    expect(parsed.flags.get("--all")).toBe(true);
    expect(parsed.positionals).toEqual(["status"]);
  });
});

describe("active run statuses", () => {
  test("treats planning, awaiting_approval, running, and partial_failure as active", () => {
    for (const status of ["planning", "awaiting_approval", "running", "partial_failure"] as const) {
      expect(ACTIVE_RUN_STATUSES.has(status)).toBe(true);
      expect(isActiveRunStatus(status)).toBe(true);
    }
    expect(ACTIVE_RUN_STATUSES.size).toBe(4);
  });

  test("treats completed, planning_failed, and aborted as inactive", () => {
    for (const status of ["completed", "planning_failed", "aborted"] as const) {
      expect(isActiveRunStatus(status)).toBe(false);
    }
  });
});

describe("formatRunProgress", () => {
  const task = (status: string) => ({ status }) as unknown as StateFile["tasks"][string];

  test("returns 'planning' for planning runs regardless of tasks", () => {
    expect(
      formatRunProgress({ status: "planning", merged_at: null, tasks: { a: task("merged") } }),
    ).toBe("planning");
  });

  test("returns '<merged>/<total> merged' when tasks exist", () => {
    expect(
      formatRunProgress({
        status: "running",
        merged_at: null,
        tasks: { a: task("merged"), b: task("merged"), c: task("running") },
      }),
    ).toBe("2/3 merged");
  });

  test("falls back to the formatted status label when no tasks exist", () => {
    expect(formatRunProgress({ status: "running", merged_at: null, tasks: {} })).toBe("running");
    expect(
      formatRunProgress({ status: "completed", merged_at: "2025-01-01T00:00:00.000Z", tasks: {} }),
    ).toBe("merged");
  });
});

describe("readRunGoal", () => {
  function runDirWithSpec(content: string | undefined): string {
    const dir = createTempDir("pato-goal-");
    if (content !== undefined) {
      writeFileSync(join(dir, "spec.md"), content);
    }
    return dir;
  }

  test("returns '-' when spec.md is missing", () => {
    expect(readRunGoal(createTempDir("pato-goal-missing-"))).toBe("-");
  });

  test("returns '-' when spec.md is empty or whitespace-only", () => {
    expect(readRunGoal(runDirWithSpec(""))).toBe("-");
    expect(readRunGoal(runDirWithSpec("\n   \n\t\n"))).toBe("-");
  });

  test("uses the first non-empty line, stripping heading markers and collapsing whitespace", () => {
    expect(readRunGoal(runDirWithSpec("\n\n##   Add   the   thing\n\nbody"))).toBe("Add the thing");
  });

  test("truncates to at most maxLength characters with '...'", () => {
    const goal = readRunGoal(runDirWithSpec(`# ${"word ".repeat(30)}`), 20);
    expect(goal.length).toBeLessThanOrEqual(20);
    expect(goal.endsWith("...")).toBe(true);
  });

  test("defaults to a 50-character limit", () => {
    const goal = readRunGoal(runDirWithSpec("x".repeat(120)));
    expect(goal.length).toBe(50);
    expect(goal.endsWith("...")).toBe(true);
  });

  test("returns short goals untouched", () => {
    expect(readRunGoal(runDirWithSpec("# Short goal\n"))).toBe("Short goal");
  });
});

describe("formatActiveRunsDashboard", () => {
  const entries: ActiveRunDashboardEntry[] = [
    {
      run_id: "20250101-000000-alpha",
      status: "running" as RunStatus,
      progress: "1/3 merged",
      started_at: "2025-01-01T00:00:00.000Z",
      repo: "repo-a",
      goal: "Build alpha",
    },
    {
      run_id: "20250102-000000-beta",
      status: "awaiting_approval" as RunStatus,
      progress: "planning",
      started_at: "2025-01-02T00:00:00.000Z",
      repo: "repo-b",
      goal: "Build beta",
    },
  ];

  test("renders the six-column header, divider, rows, and footer hint", () => {
    const output = formatActiveRunsDashboard(entries, { timeZone: "UTC" });
    const lines = output.split("\n");
    const header = lines[0]!;
    expect(header.startsWith("ID")).toBe(true);
    for (const column of ["STATUS", "PROGRESS", "STARTED", "REPO", "GOAL"]) {
      expect(header).toContain(column);
    }
    expect(lines[1]).toMatch(/^-+(\s{2}-+)*$/);
    expect(output).toContain("running");
    expect(output).toContain("1/3 merged");
    expect(output).toContain("2025-01-02");
    expect(output).toContain("Build beta");
    expect(output.endsWith('\nRun "pato status <id>" for details.\n')).toBe(true);
  });

  test("uses the 7-char short IDs from shortIds, then entry.short_id", () => {
    const shortIds = new Map([[entries[0]!.run_id, "aaaaaaa"]]);
    const output = formatActiveRunsDashboard(
      [
        { ...entries[0]!, short_id: "zzzzzzz" },
        { ...entries[1]!, short_id: "bbbbbbb" },
      ],
      { shortIds, timeZone: "UTC" },
    );
    expect(output).toContain("aaaaaaa");
    expect(output).toContain("bbbbbbb");
    expect(output).not.toContain("zzzzzzz");
  });

  test("renders the header, divider, and footer for empty input", () => {
    const output = formatActiveRunsDashboard([], { timeZone: "UTC" });
    const lines = output.split("\n");
    expect(lines[0]!.startsWith("ID")).toBe(true);
    for (const column of ["STATUS", "PROGRESS", "STARTED", "REPO", "GOAL"]) {
      expect(lines[0]!).toContain(column);
    }
    expect(lines[1]).toMatch(/^-+(\s{2}-+)*$/);
    expect(output.endsWith('\nRun "pato status <id>" for details.\n')).toBe(true);
    expect(output).not.toContain("No active runs found.");
  });
});
