import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  allocateE2eLogAttempt,
  detectLogFormat,
  discoverRunLogs,
  FILTERABLE_LOG_ROLES,
  type FilterableLogRole,
  filterRunLogs,
  formatE2eLogFilename,
  formatFileSize,
  formatLogHeader,
  formatLogListTable,
  formatLogPaths,
  getE2eRepoKey,
  type LogFileEntry,
  type ParsedLogFilename,
  parseLogFilename,
  parseLogRole,
  selectFollowLogs,
} from "../src/engine/logs-discovery.ts";
import type { E2eGatesState, StateFile, TaskState, TaskStatus } from "../src/schemas.ts";

const tempDirs: string[] = [];

function createRunDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pato-logs-discovery-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Creates files under `<runDir>/logs` with explicit mtimes (seconds since epoch) so
 * ordering assertions are deterministic.
 */
function writeLogs(runDir: string, files: Record<string, { mtime?: number; body?: string }>) {
  const logsDir = join(runDir, "logs");
  mkdirSync(logsDir, { recursive: true });
  let fallback = 1_700_000_000;
  for (const [name, spec] of Object.entries(files)) {
    const path = join(logsDir, name);
    writeFileSync(path, spec.body ?? `content of ${name}\n`);
    const seconds = spec.mtime ?? fallback++;
    utimesSync(path, new Date(seconds * 1000), new Date(seconds * 1000));
  }
  return logsDir;
}

function names(entries: LogFileEntry[]): string[] {
  return entries.map((entry) => entry.filename);
}

function makeEntry(
  overrides: Partial<LogFileEntry> & Pick<LogFileEntry, "filename">,
): LogFileEntry {
  const base: LogFileEntry = {
    path: `/run/logs/${overrides.filename}`,
    filename: overrides.filename,
    role: "other",
    format: "text",
    size: 0,
    mtime: new Date(0),
    mtimeMs: 0,
  };
  return { ...base, ...overrides };
}

function makeState(status: StateFile["status"], tasks: Record<string, TaskStatus> = {}): StateFile {
  const taskStates: Record<string, TaskState> = {};
  for (const [id, taskStatus] of Object.entries(tasks)) {
    taskStates[id] = {
      status: taskStatus,
      attempts: 0,
      investigated: false,
      worktree: null,
      commit_sha: null,
      last_error: null,
      skip_review: false,
    };
  }
  return {
    run_id: "run-test",
    status,
    stage: "executing",
    error: null,
    e2e_gates: { status: "pending", results: [] },
    pid: null,
    started_at: "2026-12-28T00:00:00.000Z",
    updated_at: "2026-12-28T00:00:00.000Z",
    merged_at: null,
    merge_commit: null,
    tasks: taskStates,
  };
}

// ============================================================================
// parseLogRole
// ============================================================================

describe("parseLogRole", () => {
  test("accepts every filterable role", () => {
    for (const role of FILTERABLE_LOG_ROLES) {
      expect(parseLogRole(role)).toBe(role);
    }
    expect(FILTERABLE_LOG_ROLES).toEqual([
      "planner",
      "builder",
      "investigator",
      "reviewer",
      "gate",
      "daemon",
    ]);
  });

  test("is case-insensitive", () => {
    expect(parseLogRole("Builder")).toBe("builder");
    expect(parseLogRole("DAEMON")).toBe("daemon");
    expect(parseLogRole("Investigator")).toBe("investigator");
  });

  test("rejects unknown roles with a clear error listing allowed roles", () => {
    expect(() => parseLogRole("wizard")).toThrow(/Unknown log role "wizard"/);
    expect(() => parseLogRole("wizard")).toThrow(
      /Allowed roles: planner, builder, investigator, reviewer, gate, daemon\./,
    );
  });

  test("rejects the internal 'other' classification", () => {
    expect(() => parseLogRole("other")).toThrow(/Unknown log role/);
  });
});

// ============================================================================
// detectLogFormat
// ============================================================================

describe("detectLogFormat", () => {
  test("detects jsonl case-insensitively and treats everything else as text", () => {
    expect(detectLogFormat("/x/builder.jsonl")).toBe("jsonl");
    expect(detectLogFormat("/x/BUILDER.JSONL")).toBe("jsonl");
    expect(detectLogFormat("/x/daemon.log")).toBe("text");
    expect(detectLogFormat("/x/notes.txt")).toBe("text");
    expect(detectLogFormat("/x/noextension")).toBe("text");
  });
});

// ============================================================================
// parseLogFilename
// ============================================================================

describe("parseLogFilename", () => {
  test.each<[string, ParsedLogFilename]>([
    ["daemon.log", { role: "daemon", format: "text" }],
    ["daemon.jsonl", { role: "daemon", format: "jsonl" }],
    ["planner.jsonl", { role: "planner", format: "jsonl" }],
    ["planner.log", { role: "planner", format: "text" }],
    ["plan.log", { role: "planner", format: "text" }],
    ["plan.jsonl", { role: "planner", format: "jsonl" }],
    ["planner.1.jsonl", { role: "planner", attempt: 1, format: "jsonl" }],
    ["planner.3.log", { role: "planner", attempt: 3, format: "text" }],
    ["gate.log", { role: "gate", format: "text" }],
    ["gate.jsonl", { role: "gate", format: "jsonl" }],
    ["gates.log", { role: "gate", format: "text" }],
    ["gates.jsonl", { role: "gate", format: "jsonl" }],
    ["e2e-gates.log", { role: "gate", format: "text" }],
    ["e2e_gates.log", { role: "gate", format: "text" }],
    ["e2e.gate.log", { role: "gate", format: "text" }],
    ["gate.2.jsonl", { role: "gate", attempt: 2, format: "jsonl" }],
    ["gate.2.log", { role: "gate", attempt: 2, format: "text" }],
    ["t1.builder.1.jsonl", { role: "builder", taskId: "t1", attempt: 1, format: "jsonl" }],
    ["t1.reviewer.2.log", { role: "reviewer", taskId: "t1", attempt: 2, format: "text" }],
    [
      "t1.investigator.1.jsonl",
      { role: "investigator", taskId: "t1", attempt: 1, format: "jsonl" },
    ],
    ["t1.gate.4.jsonl", { role: "gate", taskId: "t1", attempt: 4, format: "jsonl" }],
    ["t1.planner.1.jsonl", { role: "planner", taskId: "t1", attempt: 1, format: "jsonl" }],
    ["t1.builder.jsonl", { role: "builder", taskId: "t1", format: "jsonl" }],
    ["t1.reviewer.log", { role: "reviewer", taskId: "t1", format: "text" }],
    ["t1.investigator.log", { role: "investigator", taskId: "t1", format: "text" }],
    ["t1.gate.jsonl", { role: "gate", taskId: "t1", format: "jsonl" }],
    ["t1.planner.jsonl", { role: "planner", taskId: "t1", format: "jsonl" }],
    // `e2e.gate` is a run-level alias only for .log; for .jsonl it is task `e2e`'s gate log.
    ["e2e.gate.jsonl", { role: "gate", taskId: "e2e", format: "jsonl" }],
    ["e2e.gate.2.jsonl", { role: "gate", taskId: "e2e", attempt: 2, format: "jsonl" }],
    [
      "my.task.builder.7.jsonl",
      { role: "builder", taskId: "my.task", attempt: 7, format: "jsonl" },
    ],
    ["DAEMON.LOG", { role: "daemon", format: "text" }],
    ["Planner.JSONL", { role: "planner", format: "jsonl" }],
  ])("classifies %s", (filename, expected) => {
    expect(parseLogFilename(filename)).toEqual(expected);
  });

  test.each([
    "random.jsonl",
    "random.log",
    "builder.1.jsonl",
    "t1.builder.0.jsonl",
    "planner.0.jsonl",
    "gate.0.log",
    "t1.unknown.1.log",
    "plan.2.log",
    "daemon.1.log",
    "e2e-gates.jsonl",
    "e2e_gates.jsonl",
  ])("classifies unrecognized %s as other", (filename) => {
    const parsed = parseLogFilename(filename);
    expect(parsed).not.toBeNull();
    expect(parsed?.role).toBe("other");
    expect(parsed?.taskId).toBeUndefined();
    expect(parsed?.attempt).toBeUndefined();
  });

  test.each([
    "daemon.txt",
    "planner.json",
    "t1.builder.1.jsonl.tmp",
    "planner.jsonl.tmp",
    ".daemon.log",
    ".planner.jsonl",
    "notes.md",
    "jsonl",
    ".log",
    "",
  ])("ignores non-log file %j", (filename) => {
    expect(parseLogFilename(filename)).toBeNull();
  });

  test("other .jsonl/.log files keep their format", () => {
    expect(parseLogFilename("scratch.jsonl")).toEqual({ role: "other", format: "jsonl" });
    expect(parseLogFilename("scratch.log")).toEqual({ role: "other", format: "text" });
  });
});

// ============================================================================
// discoverRunLogs
// ============================================================================

describe("discoverRunLogs", () => {
  test("returns [] when the logs directory is missing", () => {
    const runDir = createRunDir();
    expect(discoverRunLogs(runDir)).toEqual([]);
  });

  test("returns [] when logs is a file rather than a directory", () => {
    const runDir = createRunDir();
    writeFileSync(join(runDir, "logs"), "not a directory");
    expect(discoverRunLogs(runDir)).toEqual([]);
  });

  test("returns [] when the logs directory is empty", () => {
    const runDir = createRunDir();
    mkdirSync(join(runDir, "logs"), { recursive: true });
    expect(discoverRunLogs(runDir)).toEqual([]);
  });

  test("ignores dotfiles, temp files, other extensions, and subdirectories", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "daemon.log": {},
      ".planner.jsonl": {},
      "t1.builder.1.jsonl.tmp": {},
      "notes.md": {},
      "state.json": {},
    });
    mkdirSync(join(runDir, "logs", "nested.log"));
    expect(names(discoverRunLogs(runDir))).toEqual(["daemon.log"]);
  });

  test("populates path (absolute), size, mtime, mtimeMs, format, role, task, and attempt", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "t1.builder.2.jsonl": { body: "0123456789", mtime: 1_700_000_500 },
    });
    const [entry] = discoverRunLogs(runDir);
    expect(entry).toBeDefined();
    expect(entry?.path).toBe(join(runDir, "logs", "t1.builder.2.jsonl"));
    expect(entry?.filename).toBe("t1.builder.2.jsonl");
    expect(entry?.role).toBe("builder");
    expect(entry?.taskId).toBe("t1");
    expect(entry?.attempt).toBe(2);
    expect(entry?.format).toBe("jsonl");
    expect(entry?.size).toBe(10);
    expect(entry?.mtimeMs).toBe(1_700_000_500 * 1000);
    expect(entry?.mtime).toBeInstanceOf(Date);
    expect(entry?.mtime.getTime()).toBe(1_700_000_500 * 1000);
  });

  test("omits taskId and attempt keys for run-level logs", () => {
    const runDir = createRunDir();
    writeLogs(runDir, { "daemon.log": {} });
    const [entry] = discoverRunLogs(runDir);
    expect(entry).toBeDefined();
    expect(entry && "taskId" in entry).toBe(false);
    expect(entry && "attempt" in entry).toBe(false);
  });

  test("orders logs in chronological stage order: planner → tasks → run gate → daemon → other", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "daemon.log": { mtime: 100 },
      "zzz-extra.log": { mtime: 1 },
      "e2e-gates.log": { mtime: 50 },
      "t1.reviewer.1.jsonl": { mtime: 40 },
      "t1.builder.1.jsonl": { mtime: 10 },
      "t1.gate.1.jsonl": { mtime: 20 },
      "plan.log": { mtime: 5 },
    });
    expect(names(discoverRunLogs(runDir))).toEqual([
      "plan.log",
      "t1.builder.1.jsonl",
      "t1.gate.1.jsonl",
      "t1.reviewer.1.jsonl",
      "e2e-gates.log",
      "daemon.log",
      "zzz-extra.log",
    ]);
  });

  test("orders task logs by attempt, then stage (builder → gate → investigator → reviewer → planner)", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "t1.reviewer.1.jsonl": { mtime: 1 },
      "t1.planner.1.jsonl": { mtime: 2 },
      "t1.investigator.1.jsonl": { mtime: 3 },
      "t1.gate.1.jsonl": { mtime: 4 },
      "t1.builder.1.jsonl": { mtime: 5 },
      "t1.builder.2.jsonl": { mtime: 0 },
    });
    expect(names(discoverRunLogs(runDir))).toEqual([
      "t1.builder.1.jsonl",
      "t1.gate.1.jsonl",
      "t1.investigator.1.jsonl",
      "t1.reviewer.1.jsonl",
      "t1.planner.1.jsonl",
      "t1.builder.2.jsonl",
    ]);
  });

  test("orders tasks by natural numeric compare (t2 before t10) when no taskOrder is given", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "t10.builder.1.jsonl": { mtime: 1 },
      "t2.builder.1.jsonl": { mtime: 2 },
      "t1.builder.1.jsonl": { mtime: 3 },
    });
    expect(names(discoverRunLogs(runDir))).toEqual([
      "t1.builder.1.jsonl",
      "t2.builder.1.jsonl",
      "t10.builder.1.jsonl",
    ]);
  });

  test("orders tasks by taskOrder when provided, placing unknown tasks after", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "t1.builder.1.jsonl": { mtime: 1 },
      "t2.builder.1.jsonl": { mtime: 2 },
      "t3.builder.1.jsonl": { mtime: 3 },
      "t0.builder.1.jsonl": { mtime: 4 },
    });
    expect(names(discoverRunLogs(runDir, { taskOrder: ["t3", "t2", "t1"] }))).toEqual([
      "t3.builder.1.jsonl",
      "t2.builder.1.jsonl",
      "t1.builder.1.jsonl",
      "t0.builder.1.jsonl",
    ]);
  });

  test("orders planner logs by attempt, then mtime, then filename", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "planner.2.jsonl": { mtime: 1 },
      "planner.1.jsonl": { mtime: 9 },
      "planner.jsonl": { mtime: 5 },
    });
    expect(names(discoverRunLogs(runDir))).toEqual([
      "planner.jsonl",
      "planner.1.jsonl",
      "planner.2.jsonl",
    ]);
  });

  test("breaks identical-attempt ties by mtime then filename", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "t1.builder.1.log": { mtime: 7 },
      "t1.builder.1.jsonl": { mtime: 7 },
    });
    expect(names(discoverRunLogs(runDir))).toEqual(["t1.builder.1.jsonl", "t1.builder.1.log"]);
  });

  test("classifies e2e.gate.jsonl as a task-scoped gate log for task e2e", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "e2e.gate.jsonl": { mtime: 100 },
      "e2e.gate.log": { mtime: 200 },
    });
    const entries = discoverRunLogs(runDir);
    expect(entries.map((entry) => [entry.filename, entry.role, entry.taskId])).toEqual([
      ["e2e.gate.jsonl", "gate", "e2e"],
      ["e2e.gate.log", "gate", undefined],
    ]);
    expect(names(filterRunLogs(entries, { taskId: "e2e" }))).toEqual(["e2e.gate.jsonl"]);
  });

  test.skipIf(process.getuid?.() === 0)(
    "surfaces unexpected filesystem errors (e.g. permission denied) instead of returning []",
    () => {
      const runDir = createRunDir();
      const logsDir = writeLogs(runDir, { "daemon.log": {} });
      chmodSync(logsDir, 0o000);
      try {
        expect(() => discoverRunLogs(runDir)).toThrow();
      } finally {
        chmodSync(logsDir, 0o755);
      }
    },
  );

  test("tolerates entries that disappear between readdir and stat", () => {
    const runDir = createRunDir();
    writeLogs(runDir, { "daemon.log": {} });
    // A dangling symlink reproduces the "vanished mid-scan" case: stat fails and the entry is skipped.
    symlinkSync(join(runDir, "does-not-exist"), join(runDir, "logs", "t9.builder.1.jsonl"));
    expect(names(discoverRunLogs(runDir))).toEqual(["daemon.log"]);
  });
});

// ============================================================================
// filterRunLogs
// ============================================================================

describe("filterRunLogs", () => {
  let runDir = "";
  beforeEach(() => {
    runDir = fixture();
  });

  function fixture(): string {
    const dir = createRunDir();
    writeLogs(dir, {
      "planner.jsonl": { mtime: 1 },
      "t1.builder.1.jsonl": { mtime: 2 },
      "t1.reviewer.1.jsonl": { mtime: 3 },
      "t2.builder.1.jsonl": { mtime: 4 },
      "t2.investigator.1.jsonl": { mtime: 5 },
      "gate.log": { mtime: 6 },
      "daemon.log": { mtime: 7 },
    });
    return dir;
  }

  test("returns everything with empty options", () => {
    expect(filterRunLogs(discoverRunLogs(runDir), {})).toHaveLength(7);
  });

  test.each<[FilterableLogRole, string[]]>([
    ["planner", ["planner.jsonl"]],
    ["builder", ["t1.builder.1.jsonl", "t2.builder.1.jsonl"]],
    ["reviewer", ["t1.reviewer.1.jsonl"]],
    ["investigator", ["t2.investigator.1.jsonl"]],
    ["gate", ["gate.log"]],
    ["daemon", ["daemon.log"]],
  ])("filters by role %s", (role, expected) => {
    expect(names(filterRunLogs(discoverRunLogs(runDir), { role }))).toEqual(expected);
  });

  test("filters by exact task ID", () => {
    expect(names(filterRunLogs(discoverRunLogs(runDir), { taskId: "t2" }))).toEqual([
      "t2.builder.1.jsonl",
      "t2.investigator.1.jsonl",
    ]);
    expect(filterRunLogs(discoverRunLogs(runDir), { taskId: "t" })).toEqual([]);
  });

  test("combines role and task filters", () => {
    expect(
      names(filterRunLogs(discoverRunLogs(runDir), { role: "builder", taskId: "t2" })),
    ).toEqual(["t2.builder.1.jsonl"]);
    expect(filterRunLogs(discoverRunLogs(runDir), { role: "reviewer", taskId: "t2" })).toEqual([]);
  });
});

// ============================================================================
// selectFollowLogs
// ============================================================================

describe("selectFollowLogs", () => {
  test("returns [] when there are no logs", () => {
    expect(selectFollowLogs([], makeState("running", { t1: "running" }))).toEqual([]);
  });

  describe("planning states", () => {
    test("prefers planner.jsonl over plan.log when both exist", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "plan.log": { mtime: 300 },
        "planner.jsonl": { mtime: 100 },
        "daemon.log": { mtime: 400 },
      });
      const selected = selectFollowLogs(discoverRunLogs(runDir), makeState("planning"));
      expect(names(selected)).toEqual(["planner.jsonl"]);
    });

    test("returns plan.log when it is the only planner log (planning_failed)", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "plan.log": { mtime: 100 },
        "daemon.log": { mtime: 400 },
      });
      const selected = selectFollowLogs(discoverRunLogs(runDir), makeState("planning_failed"));
      expect(names(selected)).toEqual(["plan.log"]);
    });

    test("a newer text planner attempt beats an older planner.jsonl attempt", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "planner.1.jsonl": { mtime: 100 },
        "planner.2.log": { mtime: 200 },
      });
      const selected = selectFollowLogs(discoverRunLogs(runDir), makeState("planning"));
      expect(names(selected)).toEqual(["planner.2.log"]);
    });

    test("a newer planner.2.log beats plan.log/planner.jsonl (preference only applies between them)", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "plan.log": { mtime: 100 },
        "planner.jsonl": { mtime: 150 },
        "planner.2.log": { mtime: 200 },
      });
      const selected = selectFollowLogs(discoverRunLogs(runDir), makeState("planning"));
      expect(names(selected)).toEqual(["planner.2.log"]);
    });

    test("planner.jsonl preference does not override a newer planner.N attempt when plan.log is newest", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "plan.log": { mtime: 300 },
        "planner.2.log": { mtime: 200 },
        "planner.jsonl": { mtime: 100 },
      });
      const selected = selectFollowLogs(discoverRunLogs(runDir), makeState("planning"));
      expect(names(selected)).toEqual(["planner.2.log"]);
    });

    test("ignores task-scoped planner logs when selecting the run-level planner log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "plan.log": { mtime: 100 },
        "t1.planner.1.jsonl": { mtime: 300 },
      });
      const selected = selectFollowLogs(discoverRunLogs(runDir), makeState("planning"));
      expect(names(selected)).toEqual(["plan.log"]);
    });

    test("picks the latest planner attempt", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "planner.1.jsonl": { mtime: 100 },
        "planner.2.jsonl": { mtime: 200 },
      });
      const selected = selectFollowLogs(discoverRunLogs(runDir), makeState("planning"));
      expect(names(selected)).toEqual(["planner.2.jsonl"]);
    });

    test("falls back to daemon.log when no planner log exists yet", () => {
      const runDir = createRunDir();
      writeLogs(runDir, { "daemon.log": { mtime: 100 } });
      const selected = selectFollowLogs(discoverRunLogs(runDir), makeState("planning"));
      expect(names(selected)).toEqual(["daemon.log"]);
    });
  });

  describe("active task states", () => {
    test("running task → its latest builder log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.builder.1.jsonl": { mtime: 100 },
        "t1.reviewer.1.jsonl": { mtime: 300 },
        "daemon.log": { mtime: 400 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("running", { t1: "running" }),
      );
      expect(names(selected)).toEqual(["t1.builder.1.jsonl"]);
    });

    test("verifying task → its gate log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.builder.1.jsonl": { mtime: 100 },
        "t1.gate.1.jsonl": { mtime: 200 },
        "daemon.log": { mtime: 400 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("running", { t1: "verifying" }),
      );
      expect(names(selected)).toEqual(["t1.gate.1.jsonl"]);
    });

    test("investigating task → its investigator log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.builder.1.jsonl": { mtime: 100 },
        "t1.investigator.1.jsonl": { mtime: 200 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("running", { t1: "investigating" }),
      );
      expect(names(selected)).toEqual(["t1.investigator.1.jsonl"]);
    });

    test("reviewing task → its latest reviewer log, even if a builder log is newer", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.reviewer.1.jsonl": { mtime: 100 },
        "t1.builder.2.jsonl": { mtime: 300 },
        "daemon.log": { mtime: 400 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("running", { t1: "reviewing" }),
      );
      expect(names(selected)).toEqual(["t1.reviewer.1.jsonl"]);
    });

    test("multiple active tasks each contribute their stage log, in task order", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t10.builder.1.jsonl": { mtime: 100 },
        "t2.reviewer.1.jsonl": { mtime: 200 },
        "t1.builder.1.jsonl": { mtime: 50 },
        "t3.builder.1.jsonl": { mtime: 999 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("running", { t1: "running", t2: "reviewing", t10: "running", t3: "merged" }),
      );
      expect(names(selected)).toEqual([
        "t1.builder.1.jsonl",
        "t2.reviewer.1.jsonl",
        "t10.builder.1.jsonl",
      ]);
    });

    test("active task with no stage-matching log falls back to its most recent log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.builder.1.jsonl": { mtime: 100 },
        "t1.investigator.1.jsonl": { mtime: 200 },
        "daemon.log": { mtime: 400 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("running", { t1: "verifying" }),
      );
      expect(names(selected)).toEqual(["t1.investigator.1.jsonl"]);
    });

    test("active task with no logs at all falls back to daemon.log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t2.builder.1.jsonl": { mtime: 100 },
        "daemon.log": { mtime: 50 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("running", { t1: "running", t2: "merged" }),
      );
      expect(names(selected)).toEqual(["daemon.log"]);
    });

    test("active tasks take precedence over blocked tasks", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.builder.1.jsonl": { mtime: 100 },
        "t2.builder.1.jsonl": { mtime: 200 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("partial_failure", { t1: "running", t2: "blocked" }),
      );
      expect(names(selected)).toEqual(["t1.builder.1.jsonl"]);
    });
  });

  describe("blocked / failed states", () => {
    test("blocked task → its most recently modified log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.builder.1.jsonl": { mtime: 100 },
        "t1.reviewer.1.jsonl": { mtime: 200 },
        "t2.builder.1.jsonl": { mtime: 900 },
        "daemon.log": { mtime: 950 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("partial_failure", { t1: "blocked", t2: "merged" }),
      );
      expect(names(selected)).toEqual(["t1.reviewer.1.jsonl"]);
    });

    test("multiple blocked tasks each contribute their latest log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.builder.1.jsonl": { mtime: 100 },
        "t2.builder.1.jsonl": { mtime: 200 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("partial_failure", { t1: "blocked", t2: "blocked" }),
      );
      expect(names(selected)).toEqual(["t1.builder.1.jsonl", "t2.builder.1.jsonl"]);
    });

    test("each blocked task without logs falls back to daemon.log, alongside blocked tasks that have logs", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t2.builder.1.jsonl": { mtime: 100 },
        "daemon.log": { mtime: 50 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("partial_failure", { t1: "blocked", t2: "blocked" }),
      );
      expect(names(selected)).toEqual(["t2.builder.1.jsonl", "daemon.log"]);
    });

    test("blocked task without logs falls back to daemon.log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t2.builder.1.jsonl": { mtime: 100 },
        "daemon.log": { mtime: 50 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("partial_failure", { t1: "blocked" }),
      );
      expect(names(selected)).toEqual(["daemon.log"]);
    });

    test("partial_failure with no blocked tasks falls back to daemon.log", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.builder.1.jsonl": { mtime: 500 },
        "daemon.log": { mtime: 50 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("partial_failure", { t1: "merged" }),
      );
      expect(names(selected)).toEqual(["daemon.log"]);
    });
  });

  describe("completed / other states", () => {
    test("completed run → most recently modified log overall", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "planner.jsonl": { mtime: 100 },
        "t1.builder.1.jsonl": { mtime: 300 },
        "t1.reviewer.1.jsonl": { mtime: 200 },
        "daemon.log": { mtime: 250 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("completed", { t1: "merged" }),
      );
      expect(names(selected)).toEqual(["t1.builder.1.jsonl"]);
    });

    test("prefers daemon.log when timestamps tie", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "t1.builder.1.jsonl": { mtime: 500 },
        "daemon.log": { mtime: 500 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("completed", { t1: "merged" }),
      );
      expect(names(selected)).toEqual(["daemon.log"]);
    });

    test("daemon.log wins a timestamp tie against daemon.jsonl", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "daemon.jsonl": { mtime: 500 },
        "daemon.log": { mtime: 500 },
      });
      const selected = selectFollowLogs(
        discoverRunLogs(runDir),
        makeState("completed", { t1: "merged" }),
      );
      expect(names(selected)).toEqual(["daemon.log"]);
    });

    test("awaiting_approval / aborted fall through to most recent overall", () => {
      const runDir = createRunDir();
      writeLogs(runDir, {
        "planner.jsonl": { mtime: 100 },
        "daemon.log": { mtime: 50 },
      });
      expect(
        names(selectFollowLogs(discoverRunLogs(runDir), makeState("awaiting_approval"))),
      ).toEqual(["planner.jsonl"]);
      expect(names(selectFollowLogs(discoverRunLogs(runDir), makeState("aborted")))).toEqual([
        "planner.jsonl",
      ]);
    });

    test("returns [] when there are no logs and the run is completed", () => {
      expect(selectFollowLogs([], makeState("completed"))).toEqual([]);
    });
  });
});

// ============================================================================
// E2E logs
// ============================================================================

describe("E2E log naming", () => {
  test("getE2eRepoKey is deterministic and distinct for similar aliases", () => {
    const keys = ["api/v2", "api-v2", "api_v2"].map(getE2eRepoKey);
    expect(new Set(keys).size).toBe(3);
    for (const key of keys) {
      expect(key).toMatch(/^[0-9a-f]{12}$/);
    }
    expect(getE2eRepoKey("api/v2")).toBe(keys[0] ?? "");
  });

  test("formatE2eLogFilename names agent, repair, and gate logs", () => {
    expect(formatE2eLogFilename("abc123", "builder", 1)).toBe("e2e.abc123.builder.a1.jsonl");
    expect(formatE2eLogFilename("abc123", "reviewer", 2, { repair: true })).toBe(
      "e2e.abc123.reviewer.a2.repair.jsonl",
    );
    expect(formatE2eLogFilename("abc123", "investigator", 4)).toBe(
      "e2e.abc123.investigator.a4.jsonl",
    );
    expect(formatE2eLogFilename("abc123", "gate", 3, { repair: true })).toBe(
      "e2e.abc123.gate.a3.log",
    );
  });

  test.each<[string, ParsedLogFilename["role"], number, ParsedLogFilename["format"]]>([
    ["e2e.0a1b2c3d4e5f.builder.a1.jsonl", "builder", 1, "jsonl"],
    ["e2e.0a1b2c3d4e5f.reviewer.a2.repair.jsonl", "reviewer", 2, "jsonl"],
    ["e2e.0a1b2c3d4e5f.investigator.a5.jsonl", "investigator", 5, "jsonl"],
    ["e2e.0a1b2c3d4e5f.gate.a3.log", "gate", 3, "text"],
  ])("parses %s as E2E-scoped without a taskId", (filename, role, attempt, format) => {
    const parsed = parseLogFilename(filename);
    expect(parsed).toEqual({ role, attempt, format, scope: "e2e", repoKey: "0a1b2c3d4e5f" });
    expect(parsed?.taskId).toBeUndefined();
  });

  test.each(["e2e.abc.builder.a0.jsonl", "e2e.abc.gate.a1.jsonl", "e2e.abc.builder.a1.log"])(
    "does not treat %s as an E2E log",
    (filename) => {
      expect(parseLogFilename(filename)?.role).toBe("other");
      expect(parseLogFilename(filename)?.scope).toBeUndefined();
    },
  );

  test("logs of a task literally named e2e keep their taskId and no scope", () => {
    expect(parseLogFilename("e2e.builder.1.jsonl")).toEqual({
      role: "builder",
      taskId: "e2e",
      attempt: 1,
      format: "jsonl",
    });
    expect(parseLogFilename("e2e.gate.jsonl")).toEqual({
      role: "gate",
      taskId: "e2e",
      format: "jsonl",
    });
    for (const alias of ["e2e-gates.log", "e2e_gates.log", "e2e.gate.log"]) {
      expect(parseLogFilename(alias)).toEqual({ role: "gate", format: "text" });
    }
  });

  test("allocateE2eLogAttempt starts at 1 and increments per repo and role", () => {
    const runDir = createRunDir();
    expect(allocateE2eLogAttempt(join(runDir, "logs"), "aaa", "builder")).toBe(1);

    const logsDir = writeLogs(runDir, {
      "e2e.aaa.builder.a1.jsonl": {},
      "e2e.aaa.builder.a4.jsonl": {},
      "e2e.aaa.reviewer.a2.repair.jsonl": {},
      "e2e.aaa.gate.a6.log": {},
      "e2e.bbb.builder.a9.jsonl": {},
      "e2e.builder.12.jsonl": {},
    });
    expect(allocateE2eLogAttempt(logsDir, "aaa", "builder")).toBe(5);
    expect(allocateE2eLogAttempt(logsDir, "aaa", "reviewer")).toBe(3);
    expect(allocateE2eLogAttempt(logsDir, "aaa", "gate")).toBe(7);
    expect(allocateE2eLogAttempt(logsDir, "aaa", "investigator")).toBe(1);
    expect(allocateE2eLogAttempt(logsDir, "bbb", "builder")).toBe(10);

    const next = formatE2eLogFilename("aaa", "builder", 5);
    writeFileSync(join(logsDir, next), "retry\n");
    expect(allocateE2eLogAttempt(logsDir, "aaa", "builder")).toBe(6);
  });

  test("discovery groups E2E logs after task logs, ordered by repo, attempt, and stage", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "daemon.log": { mtime: 1 },
      "e2e.bbb.gate.a1.log": { mtime: 2 },
      "e2e.aaa.reviewer.a1.jsonl": { mtime: 3 },
      "e2e.aaa.builder.a2.jsonl": { mtime: 4 },
      "e2e.aaa.investigator.a1.jsonl": { mtime: 5 },
      "e2e.aaa.builder.a1.jsonl": { mtime: 6 },
      "e2e.aaa.gate.a1.log": { mtime: 7 },
      "gate.log": { mtime: 8 },
      "e2e.builder.1.jsonl": { mtime: 9 },
      "planner.jsonl": { mtime: 10 },
      "zzz.log": { mtime: 11 },
    });
    const entries = discoverRunLogs(runDir);
    expect(names(entries)).toEqual([
      "planner.jsonl",
      "e2e.builder.1.jsonl",
      "gate.log",
      "e2e.aaa.gate.a1.log",
      "e2e.aaa.builder.a1.jsonl",
      "e2e.aaa.investigator.a1.jsonl",
      "e2e.aaa.reviewer.a1.jsonl",
      "e2e.aaa.builder.a2.jsonl",
      "e2e.bbb.gate.a1.log",
      "daemon.log",
      "zzz.log",
    ]);
    const e2eEntry = entries.find((entry) => entry.filename === "e2e.bbb.gate.a1.log");
    expect(e2eEntry).toMatchObject({ scope: "e2e", repoKey: "bbb", role: "gate", attempt: 1 });
    expect(e2eEntry && "taskId" in e2eEntry).toBe(false);
    const taskEntry = entries.find((entry) => entry.filename === "e2e.builder.1.jsonl");
    expect(taskEntry && ("scope" in taskEntry || "repoKey" in taskEntry)).toBe(false);
  });
});

describe("selectFollowLogs for E2E gates", () => {
  const api = getE2eRepoKey("api");
  const web = getE2eRepoKey("web");

  function select(
    files: Record<string, number>,
    status: StateFile["status"],
    stage: StateFile["stage"],
    e2eGates: E2eGatesState,
  ): string[] {
    const runDir = createRunDir();
    writeLogs(
      runDir,
      Object.fromEntries(Object.entries(files).map(([name, mtime]) => [name, { mtime }])),
    );
    const state = { ...makeState(status, { t1: "merged" }), stage, e2e_gates: e2eGates };
    return names(selectFollowLogs(discoverRunLogs(runDir), state));
  }

  const singleRepoFiles = {
    "e2e.aaa.gate.a1.log": 100,
    "e2e.aaa.builder.a1.jsonl": 200,
    "t1.builder.1.jsonl": 800,
    "daemon.log": 900,
  };

  test("running E2E stage prefers last_log over newer logs", () => {
    const selected = select(singleRepoFiles, "running", "e2e_gates", {
      status: "running",
      results: [],
      last_log: "e2e.aaa.gate.a1.log",
    });
    expect(selected).toEqual(["e2e.aaa.gate.a1.log"]);
  });

  test("single-repo failure selects last_log, else the latest E2E log", () => {
    const failed: E2eGatesState = { status: "failed", results: [] };
    expect(
      select(singleRepoFiles, "partial_failure", "done", {
        ...failed,
        last_log: "e2e.aaa.gate.a1.log",
      }),
    ).toEqual(["e2e.aaa.gate.a1.log"]);
    expect(
      select(singleRepoFiles, "partial_failure", "done", { ...failed, last_log: "gone.log" }),
    ).toEqual(["e2e.aaa.builder.a1.jsonl"]);
  });

  test("falls back to a run-level gate log, then daemon.log", () => {
    const failed: E2eGatesState = { status: "failed", results: [] };
    expect(
      select({ "e2e-gates.log": 100, "daemon.log": 900 }, "partial_failure", "done", failed),
    ).toEqual(["e2e-gates.log"]);
    expect(
      select({ "e2e.gate.jsonl": 900, "daemon.log": 100 }, "partial_failure", "done", failed),
    ).toEqual(["daemon.log"]);
  });

  const multiRepoFiles = {
    [`e2e.${api}.gate.a1.log`]: 100,
    [`e2e.${api}.builder.a1.jsonl`]: 200,
    [`e2e.${web}.gate.a1.log`]: 300,
    [`e2e.${web}.reviewer.a1.jsonl`]: 400,
    "daemon.log": 900,
  };

  test("multi-repo failure selects each failed repo's last_log or newest own log", () => {
    const selected = select(multiRepoFiles, "partial_failure", "done", {
      status: "failed",
      results: [],
      repos: {
        api: { status: "failed", results: [], last_log: `e2e.${api}.gate.a1.log` },
        web: { status: "failed", results: [] },
        docs: { status: "passed", results: [] },
      },
    });
    expect(selected.sort()).toEqual(
      [`e2e.${api}.gate.a1.log`, `e2e.${web}.reviewer.a1.jsonl`].sort(),
    );
  });

  test("multi-repo run follows the running repo rather than an earlier failed one", () => {
    const selected = select(multiRepoFiles, "running", "e2e_gates", {
      status: "running",
      results: [],
      repos: {
        api: { status: "running", results: [], last_log: `e2e.${api}.builder.a1.jsonl` },
        web: { status: "failed", results: [], last_log: `e2e.${web}.gate.a1.log` },
      },
    });
    expect(selected).toEqual([`e2e.${api}.builder.a1.jsonl`]);
  });
});

// ============================================================================
// formatLogHeader
// ============================================================================

describe("formatLogHeader model badges", () => {
  const entry = makeEntry({
    filename: "t3.builder.1.jsonl",
    role: "builder",
    taskId: "t3",
    attempt: 1,
    format: "jsonl",
  });
  const retry = makeEntry({
    filename: "t3.builder.2.jsonl",
    role: "builder",
    taskId: "t3",
    attempt: 2,
    format: "jsonl",
  });
  const model = "openrouter/~google/gemini-neon-latest";
  const modelResult = { status: "detected" as const, model };
  const plain = "=== builder: t3 (attempt 1) ===";
  const badged = `=== builder: t3 (attempt 1) [${model}] ===`;

  test("renders detected and missing models", () => {
    expect(formatLogHeader(entry, [entry, retry], { modelResult })).toBe(badged);
    expect(
      formatLogHeader(entry, [entry, retry], {
        modelResult: { status: "no_model_response", model: null },
        requestedModel: model,
      }),
    ).toBe("=== builder: t3 (attempt 1) [no model response] ===");
  });

  test("flags a mismatch only when the requested model differs", () => {
    const header = (requestedModel: string) =>
      formatLogHeader(entry, [entry, retry], { modelResult, requestedModel });
    expect(header("other/model")).toBe(
      `=== builder: t3 (attempt 1) [actual: ${model} != requested: other/model] ===`,
    );
    expect(header(` ${model} `)).toBe(badged);
    expect(header("  ")).toBe(badged);
  });

  test("leaves headers unchanged without an applicable result", () => {
    const all = [entry, retry];
    expect(formatLogHeader(entry, all)).toBe(plain);
    expect(formatLogHeader(entry, all, { requestedModel: "other/model" })).toBe(plain);
    expect(
      formatLogHeader(entry, all, { modelResult: { status: "not_applicable", model: null } }),
    ).toBe(plain);
    const daemon = makeEntry({ filename: "daemon.log", role: "daemon" });
    expect(formatLogHeader(daemon, undefined, { modelResult })).toBe("=== daemon ===");
  });
});

describe("formatLogHeader", () => {
  test("renders run-level and task-scoped headers", () => {
    expect(formatLogHeader(makeEntry({ filename: "planner.jsonl", role: "planner" }))).toBe(
      "=== planner ===",
    );
    expect(formatLogHeader(makeEntry({ filename: "daemon.log", role: "daemon" }))).toBe(
      "=== daemon ===",
    );
    expect(
      formatLogHeader(
        makeEntry({ filename: "t1.builder.1.jsonl", role: "builder", taskId: "t1", attempt: 1 }),
      ),
    ).toBe("=== builder: t1 ===");
    expect(
      formatLogHeader(
        makeEntry({ filename: "t1.reviewer.1.jsonl", role: "reviewer", taskId: "t1" }),
      ),
    ).toBe("=== reviewer: t1 ===");
    expect(formatLogHeader(makeEntry({ filename: "gate.log", role: "gate" }))).toBe("=== gate ===");
    expect(
      formatLogHeader(makeEntry({ filename: "t2.gate.log", role: "gate", taskId: "t2" })),
    ).toBe("=== gate: t2 ===");
  });

  test("appends attempt when multiple entries share role+task with distinct attempts", () => {
    const first = makeEntry({
      filename: "t1.builder.1.jsonl",
      role: "builder",
      taskId: "t1",
      attempt: 1,
    });
    const second = makeEntry({
      filename: "t1.builder.2.jsonl",
      role: "builder",
      taskId: "t1",
      attempt: 2,
    });
    const all = [first, second];
    expect(formatLogHeader(first, all)).toBe("=== builder: t1 (attempt 1) ===");
    expect(formatLogHeader(second, all)).toBe("=== builder: t1 (attempt 2) ===");
  });

  test("appends filename when plan.log and planner.jsonl share the planner role", () => {
    const planLog = makeEntry({ filename: "plan.log", role: "planner" });
    const plannerJsonl = makeEntry({ filename: "planner.jsonl", role: "planner", format: "jsonl" });
    const all = [planLog, plannerJsonl];
    expect(formatLogHeader(planLog, all)).toBe("=== planner (plan.log) ===");
    expect(formatLogHeader(plannerJsonl, all)).toBe("=== planner (planner.jsonl) ===");
  });

  test("uses filename when attempts are not distinct", () => {
    const a = makeEntry({ filename: "t1.gate.1.jsonl", role: "gate", taskId: "t1", attempt: 1 });
    const b = makeEntry({ filename: "t1.gate.1.log", role: "gate", taskId: "t1", attempt: 1 });
    expect(formatLogHeader(a, [a, b])).toBe("=== gate: t1 (t1.gate.1.jsonl) ===");
  });

  test("no suffix when the entry is alone for its role+task", () => {
    const a = makeEntry({
      filename: "t1.builder.1.jsonl",
      role: "builder",
      taskId: "t1",
      attempt: 1,
    });
    const b = makeEntry({
      filename: "t2.builder.1.jsonl",
      role: "builder",
      taskId: "t2",
      attempt: 1,
    });
    expect(formatLogHeader(a, [a, b])).toBe("=== builder: t1 ===");
  });

  test("no suffix when allEntries is omitted", () => {
    const a = makeEntry({
      filename: "t1.builder.1.jsonl",
      role: "builder",
      taskId: "t1",
      attempt: 1,
    });
    const b = makeEntry({
      filename: "t1.builder.2.jsonl",
      role: "builder",
      taskId: "t1",
      attempt: 2,
    });
    expect(formatLogHeader(a)).toBe("=== builder: t1 ===");
    expect(formatLogHeader(b)).toBe("=== builder: t1 ===");
  });
});

// ============================================================================
// formatFileSize
// ============================================================================

describe("formatFileSize", () => {
  test.each([
    [0, "0 B"],
    [512, "512 B"],
    [1023, "1023 B"],
    [1024, "1.0 KB"],
    [1229, "1.2 KB"],
    [1024 * 1024 * 3.4, "3.4 MB"],
    [1024 * 1024 * 1024 * 2, "2.0 GB"],
  ])("formats %d bytes as %s", (bytes, expected) => {
    expect(formatFileSize(bytes)).toBe(expected);
  });
});

// ============================================================================
// formatLogListTable
// ============================================================================

describe("formatLogListTable", () => {
  test("renders aligned ROLE / TASK / FORMAT / SIZE / MODIFIED / PATH columns", () => {
    const entries: LogFileEntry[] = [
      makeEntry({
        filename: "planner.jsonl",
        path: "/runs/abc/logs/planner.jsonl",
        role: "planner",
        format: "jsonl",
        size: 2048,
        mtime: new Date("2026-12-28T18:23:09.000Z"),
        mtimeMs: Date.parse("2026-12-28T18:23:09.000Z"),
      }),
      makeEntry({
        filename: "t10.builder.1.jsonl",
        path: "/runs/abc/logs/t10.builder.1.jsonl",
        role: "builder",
        taskId: "t10",
        attempt: 1,
        format: "jsonl",
        size: 3 * 1024 * 1024 + 400 * 1024,
        mtime: new Date("2026-12-28T18:24:00.000Z"),
        mtimeMs: Date.parse("2026-12-28T18:24:00.000Z"),
      }),
      makeEntry({
        filename: "daemon.log",
        path: "/runs/abc/logs/daemon.log",
        role: "daemon",
        format: "text",
        size: 0,
        mtime: new Date("2026-12-28T18:25:00.000Z"),
        mtimeMs: Date.parse("2026-12-28T18:25:00.000Z"),
      }),
    ];

    const table = formatLogListTable(entries, { timeZone: "UTC" });
    const lines = table.split("\n");
    expect(lines[lines.length - 1]).toBe("");
    const [header, planner, builder, daemon] = lines;

    // Columns are padded to their widest cell (SIZE: "3.4 MB"; MODIFIED: "2026-12-28 18:23:09 UTC")
    // and separated by two spaces; PATH is the unpadded final column.
    expect(header).toBe("ROLE     TASK  FORMAT  SIZE    MODIFIED                 PATH");
    expect(planner).toBe(
      "planner  -     jsonl   2.0 KB  2026-12-28 18:23:09 UTC  /runs/abc/logs/planner.jsonl",
    );
    expect(builder).toBe(
      "builder  t10   jsonl   3.4 MB  2026-12-28 18:24:00 UTC  /runs/abc/logs/t10.builder.1.jsonl",
    );
    expect(daemon).toBe(
      "daemon   -     text    0 B     2026-12-28 18:25:00 UTC  /runs/abc/logs/daemon.log",
    );
  });

  test("formats MODIFIED in the requested time zone", () => {
    const entry = makeEntry({
      filename: "daemon.log",
      path: "/runs/abc/logs/daemon.log",
      role: "daemon",
      mtime: new Date("2026-12-28T18:23:09.000Z"),
      mtimeMs: Date.parse("2026-12-28T18:23:09.000Z"),
    });
    const table = formatLogListTable([entry], { timeZone: "America/New_York" });
    expect(table).toContain("2026-12-28 13:23:09 EST");
  });

  test("returns a friendly message for an empty list", () => {
    expect(formatLogListTable([])).toBe("No log files found.\n");
  });

  test("renders discovered entries with headers in the table", () => {
    const runDir = createRunDir();
    writeLogs(runDir, { "planner.jsonl": { body: "{}\n" }, "daemon.log": { body: "x" } });
    const table = formatLogListTable(discoverRunLogs(runDir));
    const [header] = table.split("\n");
    expect(header?.split(/\s{2,}/)).toEqual(["ROLE", "TASK", "FORMAT", "SIZE", "MODIFIED", "PATH"]);
    expect(table).toContain(join(runDir, "logs", "planner.jsonl"));
  });
});

// ============================================================================
// formatLogPaths
// ============================================================================

describe("formatLogPaths", () => {
  test("renders one absolute path per line, each terminated by a newline", () => {
    const runDir = createRunDir();
    writeLogs(runDir, {
      "planner.jsonl": {},
      "t1.builder.1.jsonl": {},
      "daemon.log": {},
    });
    const output = formatLogPaths(discoverRunLogs(runDir));
    expect(output).toBe(
      [
        join(runDir, "logs", "planner.jsonl"),
        join(runDir, "logs", "t1.builder.1.jsonl"),
        join(runDir, "logs", "daemon.log"),
      ]
        .map((path) => `${path}\n`)
        .join(""),
    );
    for (const line of output.split("\n").slice(0, -1)) {
      expect(line.startsWith("/")).toBe(true);
    }
  });

  test("returns an empty string when there are no entries", () => {
    expect(formatLogPaths([])).toBe("");
  });
});
