import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateFileSchema } from "../src/schemas.ts";
import { getUiE2eLog, getUiTaskLogs, listUiRunLogs } from "../src/ui/logs.ts";
import { UiApiError } from "../src/ui/runs.ts";

const RUN_ID = "20260101-000000-logs-fixture";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function jsonl(...events: unknown[]): string {
  return events.map((e) => `${typeof e === "string" ? e : JSON.stringify(e)}\n`).join("");
}

function assistantEnd(text: string, extra: Record<string, unknown> = {}) {
  return {
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text }], ...extra },
  };
}

/** Writes a run whose tasks.json order (t2, t1, t3) differs from natural order. */
function writeRun(logs: Record<string, string>): string {
  const runsRoot = mkdtempSync(join(tmpdir(), "pato-ui-logs-"));
  tempDirs.push(runsRoot);
  const runDir = join(runsRoot, RUN_ID);
  mkdirSync(join(runDir, "logs"), { recursive: true });
  const state = StateFileSchema.parse({
    run_id: RUN_ID,
    status: "awaiting_approval",
    pid: null,
    started_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    tasks: {},
  });
  writeFileSync(join(runDir, "state.json"), JSON.stringify(state));
  const tasks = ["t2", "t1", "t3"].map((id) => ({ id, title: id, instructions: `Do ${id}` }));
  writeFileSync(
    join(runDir, "tasks.json"),
    JSON.stringify({ run_id: RUN_ID, base_branch: "main", feature_branch: "feat/x", tasks }),
  );
  for (const [filename, content] of Object.entries(logs)) {
    writeFileSync(join(runDir, "logs", filename), content);
  }
  return runsRoot;
}

function apiError(fn: () => unknown): { status: number; code: string } {
  try {
    fn();
  } catch (err) {
    if (err instanceof UiApiError) return { status: err.status, code: err.code };
    throw err;
  }
  throw new Error("Expected UiApiError");
}

describe("listUiRunLogs", () => {
  test("lists run-level and task logs in discovery order with model detection", () => {
    const builder = jsonl(assistantEnd("hi", { provider: "acme", model: "builder-model" }));
    const runsRoot = writeRun({
      "daemon.log": "daemon up\n",
      "t1.builder.1.jsonl": builder,
      "t2.builder.2.jsonl": jsonl({ type: "agent_start" }),
      "t2.gate.1.log": "gate output\n",
      "planner.jsonl": jsonl(assistantEnd("plan", { model: "planner-model" })),
    });
    const mtime = new Date("2026-02-03T04:05:06.000Z");
    utimesSync(join(runsRoot, RUN_ID, "logs", "t1.builder.1.jsonl"), mtime, mtime);

    const result = listUiRunLogs(runsRoot, RUN_ID);

    expect(result.run_id).toBe(RUN_ID);
    expect(result.logs.map((log) => log.filename)).toEqual([
      "planner.jsonl",
      "t2.gate.1.log",
      "t2.builder.2.jsonl",
      "t1.builder.1.jsonl",
      "daemon.log",
    ]);
    expect(result.logs[3]).toEqual({
      filename: "t1.builder.1.jsonl",
      task: "t1",
      role: "builder",
      attempt: 1,
      format: "jsonl",
      size: Buffer.byteLength(builder),
      mtime: mtime.toISOString(),
      actual_model: "acme/builder-model",
      model_status: "detected",
    });
    expect(result.logs[0]).toMatchObject({ task: null, role: "planner", attempt: null });
    expect(result.logs[1]).toMatchObject({ actual_model: null, model_status: "not_applicable" });
    expect(result.logs[2]).toMatchObject({ actual_model: null, model_status: "no_model_response" });
    expect(JSON.stringify(result)).not.toContain(runsRoot);
  });

  test("adds scope and repo_key to E2E logs only", () => {
    const runsRoot = writeRun({
      "e2e.aaa111.builder.a2.jsonl": "",
      "e2e.bbb222.gate.a3.log": "",
      "e2e.builder.1.jsonl": "",
      "gate.1.log": "",
    });

    const { logs } = listUiRunLogs(runsRoot, RUN_ID);
    const byName = Object.fromEntries(logs.map((log) => [log.filename, log]));

    expect(byName["e2e.aaa111.builder.a2.jsonl"]).toMatchObject({
      task: null,
      role: "builder",
      attempt: 2,
      scope: "e2e",
      repo_key: "aaa111",
    });
    expect(byName["e2e.bbb222.gate.a3.log"]).toMatchObject({
      task: null,
      role: "gate",
      attempt: 3,
      scope: "e2e",
      repo_key: "bbb222",
    });
    // The first belongs to a user task named `e2e`.
    for (const filename of ["e2e.builder.1.jsonl", "gate.1.log"]) {
      expect(byName[filename]).toBeDefined();
      expect(byName[filename]).not.toHaveProperty("scope");
      expect(byName[filename]).not.toHaveProperty("repo_key");
    }
  });

  test("returns 404 for an unknown run", () => {
    const runsRoot = writeRun({});
    expect(apiError(() => listUiRunLogs(runsRoot, "nope-run")).status).toBe(404);
  });
});

describe("getUiTaskLogs", () => {
  test("parses JSONL into plain structured entries, including malformed and partial output", () => {
    const runsRoot = writeRun({
      "t1.builder.1.jsonl": jsonl(
        { type: "session", timestamp: "2026-03-04T05:06:07.000Z" },
        { type: "agent_start" },
        "not json \u001b[31mred",
        assistantEnd("done\u001b[0m", { timestamp: Date.UTC(2026, 2, 4, 5, 7, 0) }),
        { type: "tool_execution_start", toolName: "bash", args: { command: "ls -la" } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "cut off" } },
      ),
    });

    const { logs } = getUiTaskLogs(runsRoot, RUN_ID, "t1");
    const entries = logs[0]?.entries ?? [];

    expect(entries.map(({ index, type, timestamp }) => [index, type, timestamp])).toEqual([
      [0, "session", "2026-03-04T05:06:07.000Z"],
      [1, "text", null],
      [2, "message_end", "2026-03-04T05:07:00.000Z"],
      [3, "tool_execution_start", null],
      [4, "partial", null],
    ]);
    expect(entries[0]?.text).toEndWith("session started");
    expect(entries[1]?.text).toBe("not json \\x1b[31mred");
    expect(entries[2]?.text).toContain("assistant: done");
    expect(entries[3]?.text).toEndWith("tool bash ls -la");
    expect(entries[4]?.text).toContain("assistant (partial): cut off");
    for (const entry of entries) {
      expect(entry.text).not.toContain("\u001b");
      expect(entry.text).not.toContain('"type"');
    }
  });

  test("splits text logs into one entry per line", () => {
    const runsRoot = writeRun({ "t1.gate.1.log": "lint ok\r\n\ntests failed\n" });

    const { logs } = getUiTaskLogs(runsRoot, RUN_ID, "t1");

    expect(logs[0]).toMatchObject({ task: "t1", role: "gate", model_status: "not_applicable" });
    expect(logs[0]?.entries).toEqual([
      { index: 0, type: "text", timestamp: null, text: "lint ok" },
      { index: 1, type: "text", timestamp: null, text: "" },
      { index: 2, type: "text", timestamp: null, text: "tests failed" },
    ]);
  });

  test("filters by task, role and attempt", () => {
    const runsRoot = writeRun({
      "t1.builder.1.jsonl": "",
      "t1.builder.2.jsonl": "",
      "t1.reviewer.2.jsonl": "",
      "t2.builder.2.jsonl": "",
    });
    const names = (filter?: { role?: string; attempt?: string }) =>
      getUiTaskLogs(runsRoot, RUN_ID, "t1", filter).logs.map((log) => log.filename);

    expect(names()).toEqual(["t1.builder.1.jsonl", "t1.builder.2.jsonl", "t1.reviewer.2.jsonl"]);
    expect(names({ role: "Builder" })).toEqual(["t1.builder.1.jsonl", "t1.builder.2.jsonl"]);
    expect(names({ attempt: "2" })).toEqual(["t1.builder.2.jsonl", "t1.reviewer.2.jsonl"]);
    expect(names({ role: "reviewer", attempt: "2" })).toEqual(["t1.reviewer.2.jsonl"]);
    expect(names({ role: "reviewer", attempt: "1" })).toEqual([]);
  });

  test("returns no logs for a known task without log files", () => {
    const runsRoot = writeRun({ "t1.builder.1.jsonl": "" });
    expect(getUiTaskLogs(runsRoot, RUN_ID, "t3")).toEqual({
      run_id: RUN_ID,
      task: "t3",
      logs: [],
    });
  });

  test("rejects invalid role and attempt filters with 400", () => {
    const runsRoot = writeRun({});
    for (const role of ["other", "nope", ""]) {
      expect(apiError(() => getUiTaskLogs(runsRoot, RUN_ID, "t1", { role }))).toEqual({
        status: 400,
        code: "INVALID_ROLE",
      });
    }
    for (const attempt of ["0", "-1", "abc", "1.5", ""]) {
      expect(apiError(() => getUiTaskLogs(runsRoot, RUN_ID, "t1", { attempt }))).toEqual({
        status: 400,
        code: "INVALID_ATTEMPT",
      });
    }
  });

  test("rejects traversal task IDs with 400 and unknown tasks with 404", () => {
    const runsRoot = writeRun({ "t9.builder.1.jsonl": "" });
    for (const taskId of ["..", "../t1", "a/b", "a\\b"]) {
      expect(apiError(() => getUiTaskLogs(runsRoot, RUN_ID, taskId)).status).toBe(400);
    }
    // A stray log file does not make its task known.
    expect(apiError(() => getUiTaskLogs(runsRoot, RUN_ID, "t9"))).toEqual({
      status: 404,
      code: "TASK_NOT_FOUND",
    });
  });
});

describe("getUiE2eLog", () => {
  test("returns one discovered E2E log with parsed entries", () => {
    const runsRoot = writeRun({
      "e2e.aaa111.reviewer.a4.repair.jsonl": jsonl(assistantEnd("repaired", { model: "fixer" })),
      "e2e.aaa111.gate.a1.log": "other log\n",
    });

    const result = getUiE2eLog(runsRoot, RUN_ID, "e2e.aaa111.reviewer.a4.repair.jsonl");

    expect(result.run_id).toBe(RUN_ID);
    expect(result.log).toMatchObject({
      filename: "e2e.aaa111.reviewer.a4.repair.jsonl",
      task: null,
      role: "reviewer",
      attempt: 4,
      scope: "e2e",
      repo_key: "aaa111",
      actual_model: "fixer",
    });
    expect(result.log.entries).toHaveLength(1);
    expect(result.log.entries[0]?.text).toContain("assistant: repaired");
    expect(JSON.stringify(result)).not.toContain(runsRoot);
  });

  test("rejects unsafe filenames with 400 and non-E2E or missing files with 404", () => {
    const runsRoot = writeRun({
      "daemon.log": "daemon up\n",
      "planner.jsonl": "",
      "t1.builder.1.jsonl": "",
      "e2e.gate.jsonl": "",
    });

    for (const filename of ["", "..", "../state.json", "a/b", "a\\b", "-x", "a\0"]) {
      expect(apiError(() => getUiE2eLog(runsRoot, RUN_ID, filename))).toEqual({
        status: 400,
        code: "INVALID_ID",
      });
    }
    for (const filename of [
      "daemon.log",
      "planner.jsonl",
      "t1.builder.1.jsonl",
      "e2e.gate.jsonl",
      "e2e.aaa111.gate.a9.log",
      "state.json",
    ]) {
      expect(apiError(() => getUiE2eLog(runsRoot, RUN_ID, filename))).toEqual({
        status: 404,
        code: "LOG_NOT_FOUND",
      });
    }
  });
});
