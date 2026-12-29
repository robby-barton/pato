import { describe, expect, test } from "bun:test";
import {
  createJsonlFormatter,
  extractActualModel,
  renderLogContent,
  shouldUseColor,
  styleLogHeader,
} from "../src/engine/logs-format.ts";

const ANSI_PATTERN = /\u001b\[[0-9;]*m/;
const SAMPLE_ISO = "2026-12-28T18:23:09.000Z";
const SAMPLE_EPOCH_MS = Date.parse(SAMPLE_ISO);

function jsonl(...events: unknown[]): string {
  return `${events.map((event) => (typeof event === "string" ? event : JSON.stringify(event))).join("\n")}\n`;
}

/** Feeds every line through a formatter and returns the flattened entries, flushing at EOF. */
function formatAll(
  content: string,
  options: Parameters<typeof createJsonlFormatter>[0] = {},
): string[] {
  const formatter = createJsonlFormatter(options);
  const out: string[] = [];
  for (const line of content.split("\n")) {
    out.push(...formatter.formatLine(line));
  }
  out.push(...formatter.flush());
  return out;
}

// Modeled on real `pi -p --mode json` output: a streamed assistant message with a text block,
// a thinking block, and a read tool call, followed by the tool result and a final turn_end.
const piReadTurn = (): unknown[] => [
  { type: "session", version: 3, id: "0f1e2d", timestamp: SAMPLE_ISO, cwd: "/work/repo" },
  { type: "agent_start" },
  { type: "turn_start" },
  {
    type: "message_start",
    message: {
      role: "user",
      content: [{ type: "text", text: "Review the change" }],
      timestamp: SAMPLE_EPOCH_MS,
    },
  },
  {
    type: "message_update",
    message: { role: "assistant", content: [], timestamp: SAMPLE_EPOCH_MS },
    assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
  },
  {
    type: "message_update",
    message: { role: "assistant", content: [], timestamp: SAMPLE_EPOCH_MS },
    assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Let me look" },
  },
  {
    type: "message_update",
    message: { role: "assistant", content: [], timestamp: SAMPLE_EPOCH_MS },
    assistantMessageEvent: { type: "text_start", contentIndex: 1 },
  },
  {
    type: "message_update",
    message: { role: "assistant", content: [], timestamp: SAMPLE_EPOCH_MS },
    assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "I'll read the file." },
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      timestamp: SAMPLE_EPOCH_MS,
      provider: "anthropic",
      model: "claude-sonnet",
      usage: {
        input: 1200,
        output: 80,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1280,
        cost: { total: 0.0042 },
      },
      stopReason: "toolUse",
      content: [
        { type: "thinking", thinking: "Need the source before judging." },
        { type: "text", text: "I'll read the file." },
        {
          type: "toolCall",
          id: "toolu_1",
          name: "read",
          arguments: { path: "src/engine/planner.ts", offset: 10, limit: 40 },
        },
      ],
    },
  },
  {
    type: "tool_execution_start",
    toolCallId: "toolu_1",
    toolName: "read",
    args: { path: "src/engine/planner.ts", offset: 10, limit: 40 },
  },
  {
    type: "tool_execution_end",
    toolCallId: "toolu_1",
    toolName: "read",
    result: { content: [{ type: "text", text: "export function plan() {}\n" }], details: {} },
    isError: false,
    durationMs: 12,
  },
  {
    type: "turn_end",
    message: { role: "assistant", content: [{ type: "text", text: "I'll read the file." }] },
    toolResults: [],
  },
  {
    type: "message_end",
    message: {
      role: "assistant",
      timestamp: SAMPLE_EPOCH_MS + 1000,
      stopReason: "stop",
      usage: { input: 1300, output: 42, totalTokens: 1342, cost: { total: 0.0011 } },
      content: [{ type: "text", text: "The plan function is empty. Looks fine." }],
    },
  },
  {
    type: "turn_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "The plan function is empty. Looks fine." }],
    },
    toolResults: [],
  },
  {
    type: "agent_end",
    messages: [
      { role: "user", content: [{ type: "text", text: "Review the change" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "The plan function is empty. Looks fine." }],
      },
    ],
  },
];

describe("shouldUseColor", () => {
  test("enables color for a TTY with no NO_COLOR and raw disabled", () => {
    expect(shouldUseColor({ isTTY: true, env: {} })).toBe(true);
  });

  test("disables color when stdout is not a TTY", () => {
    expect(shouldUseColor({ isTTY: false, env: {} })).toBe(false);
    expect(shouldUseColor({ env: {} })).toBe(false);
  });

  test("disables color when NO_COLOR is a non-empty string", () => {
    expect(shouldUseColor({ isTTY: true, env: { NO_COLOR: "1" } })).toBe(false);
    expect(shouldUseColor({ isTTY: true, env: { NO_COLOR: "yes" } })).toBe(false);
  });

  test("keeps color when NO_COLOR is set to an empty string", () => {
    expect(shouldUseColor({ isTTY: true, env: { NO_COLOR: "" } })).toBe(true);
  });

  test("disables color for --raw even on a TTY", () => {
    expect(shouldUseColor({ isTTY: true, raw: true, env: {} })).toBe(false);
    expect(shouldUseColor({ isTTY: true, raw: false, env: {} })).toBe(true);
  });

  test("falls back to process.env when env is omitted", () => {
    const previous = process.env.NO_COLOR;
    try {
      process.env.NO_COLOR = "1";
      expect(shouldUseColor({ isTTY: true })).toBe(false);
      delete process.env.NO_COLOR;
      expect(shouldUseColor({ isTTY: true })).toBe(true);
    } finally {
      if (previous === undefined) {
        delete process.env.NO_COLOR;
      } else {
        process.env.NO_COLOR = previous;
      }
    }
  });
});

describe("styleLogHeader", () => {
  test("returns the plain header when color is off", () => {
    expect(styleLogHeader("=== planner ===", false)).toBe("=== planner ===");
  });

  test("wraps the header in ANSI styling when color is on", () => {
    const styled = styleLogHeader("=== planner ===", true);
    expect(styled).toContain("=== planner ===");
    expect(styled).toMatch(ANSI_PATTERN);
    expect(styled.endsWith("\u001b[0m")).toBe(true);
  });
});

describe("createJsonlFormatter: real Pi event timeline", () => {
  test("renders a concise default timeline from a streamed read turn", () => {
    const lines = formatAll(jsonl(...piReadTurn()), { timeZone: "UTC" });
    expect(lines).toEqual([
      "[18:23:09] session started",
      "[18:23:09] assistant: I'll read the file.",
      "[18:23:09] tool read src/engine/planner.ts offset=10 limit=40",
      "[18:23:10] assistant: The plan function is empty. Looks fine.",
    ]);
  });

  test("skips agent_start, turn_start, message_start, and user prompts in default mode", () => {
    const lines = formatAll(
      jsonl(
        { type: "agent_start" },
        { type: "turn_start" },
        {
          type: "message_start",
          message: { role: "user", content: [{ type: "text", text: "hi" }] },
        },
        { type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }] } },
        {
          type: "message_end",
          message: { role: "system", content: [{ type: "text", text: "system prompt" }] },
        },
      ),
    );
    expect(lines).toEqual([]);
  });

  test("does not duplicate assistant text already rendered by message_end via turn_end and agent_end", () => {
    const lines = formatAll(jsonl(...piReadTurn()), { timeZone: "UTC" });
    const occurrences = lines.filter((line) => line.includes("The plan function is empty")).length;
    expect(occurrences).toBe(1);
    const readOccurrences = lines.filter((line) => line.includes("I'll read the file.")).length;
    expect(readOccurrences).toBe(1);
  });

  test("renders session cwd only in verbose mode", () => {
    const event = JSON.stringify({ type: "session", timestamp: SAMPLE_ISO, cwd: "/work/repo" });
    expect(formatAll(`${event}\n`, { timeZone: "UTC" })).toEqual(["[18:23:09] session started"]);
    expect(formatAll(`${event}\n`, { timeZone: "UTC", verbose: true })).toEqual([
      "[18:23:09] session started cwd=/work/repo",
    ]);
  });
});

describe("streaming delta suppression", () => {
  test("token-by-token deltas are skipped when message_end arrives", () => {
    const deltas = Array.from({ length: 200 }, (_, i) => ({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `tok${i} ` },
    }));
    const lines = formatAll(
      jsonl(...deltas, {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "final answer" }] },
      }),
    );
    expect(lines).toEqual(["assistant: final answer"]);
  });

  test("collapses an unterminated stream into one partial entry on flush()", () => {
    const content = jsonl(
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Partial " } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "answer" } },
    );
    const lines = formatAll(content);
    expect(lines).toEqual(["assistant (partial): Partial answer"]);
  });

  test("a message_end after deltas clears the fallback buffer so flush() emits nothing extra", () => {
    const lines = formatAll(
      jsonl(
        { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "stale" } },
        {
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "fresh" }] },
        },
      ),
    );
    expect(lines).toEqual(["assistant: fresh"]);
  });

  test("agent_end renders final assistant text when no message_end was ever seen", () => {
    const lines = formatAll(
      jsonl(
        {
          type: "message_update",
          assistantMessageEvent: { type: "text_delta", delta: "streamed" },
        },
        {
          type: "agent_end",
          messages: [
            { role: "user", content: [{ type: "text", text: "go" }] },
            { role: "assistant", content: [{ type: "text", text: "final from agent_end" }] },
          ],
        },
      ),
    );
    expect(lines).toEqual(["assistant: final from agent_end"]);
  });

  test("message_update events carrying timestamps prefix the collapsed partial entry", () => {
    const lines = formatAll(
      jsonl({
        type: "message_update",
        message: { role: "assistant", timestamp: SAMPLE_EPOCH_MS },
        assistantMessageEvent: { type: "text_delta", delta: "half" },
      }),
      { timeZone: "UTC" },
    );
    expect(lines).toEqual(["[18:23:09] assistant (partial): half"]);
  });
});

describe("tool call summaries", () => {
  const toolStart = (toolName: string, args: unknown) =>
    JSON.stringify({ type: "tool_execution_start", toolCallId: "x", toolName, args });

  test("read shows path with offset and limit", () => {
    expect(formatAll(`${toolStart("read", { path: "a.ts", offset: 5, limit: 9 })}\n`)).toEqual([
      "tool read a.ts offset=5 limit=9",
    ]);
  });

  test("write and edit show the path only", () => {
    expect(formatAll(`${toolStart("write", { path: "out.md", content: "lots" })}\n`)).toEqual([
      "tool write out.md",
    ]);
    expect(
      formatAll(`${toolStart("edit", { path: "src/x.ts", oldText: "a", newText: "b" })}\n`),
    ).toEqual(["tool edit src/x.ts"]);
  });

  test("bash shows the command with whitespace normalized", () => {
    expect(formatAll(`${toolStart("bash", { command: "bun   test\n  tests/x.ts" })}\n`)).toEqual([
      "tool bash bun test tests/x.ts",
    ]);
  });

  test("grep shows pattern plus path and glob", () => {
    expect(
      formatAll(`${toolStart("grep", { pattern: "TODO", path: "src", glob: "*.ts" })}\n`),
    ).toEqual(['tool grep "TODO" src glob=*.ts']);
  });

  test("find shows pattern plus path", () => {
    expect(formatAll(`${toolStart("find", { pattern: "*.md", path: "docs" })}\n`)).toEqual([
      'tool find "*.md" docs',
    ]);
  });

  test("unknown tools fall back to compact JSON", () => {
    expect(formatAll(`${toolStart("mystery", { alpha: 1, beta: [2, 3] })}\n`)).toEqual([
      'tool mystery {"alpha":1,"beta":[2,3]}',
    ]);
  });

  test("huge payloads are truncated in default mode", () => {
    const huge = "x".repeat(5_000);
    const [line] = formatAll(`${toolStart("bash", { command: `echo ${huge}` })}\n`);
    expect(line).toBeDefined();
    expect(line!.length).toBeLessThanOrEqual("tool bash ".length + 120);
    expect(line!.endsWith("...")).toBe(true);
    expect(line!.startsWith("tool bash echo xxx")).toBe(true);
  });

  test("huge fallback JSON is truncated in default mode", () => {
    const [line] = formatAll(`${toolStart("mystery", { blob: "y".repeat(2_000) })}\n`);
    expect(line!.length).toBeLessThanOrEqual("tool mystery ".length + 120);
    expect(line!.endsWith("...")).toBe(true);
  });

  test("message_end toolCall blocks are not duplicated when tool_execution_start follows", () => {
    const lines = formatAll(
      jsonl(
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "call_9", name: "bash", arguments: { command: "ls" } },
            ],
          },
        },
        {
          type: "tool_execution_start",
          toolCallId: "call_9",
          toolName: "bash",
          args: { command: "ls" },
        },
        { type: "turn_end", message: { role: "assistant", content: [] } },
      ),
    );
    expect(lines).toEqual(["tool bash ls"]);
  });

  test("synthetic toolCall without tool_execution_start is flushed on the next turn", () => {
    const lines = formatAll(
      jsonl(
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "orphan", name: "read", arguments: { path: "z.md" } },
            ],
          },
        },
        { type: "turn_start" },
        {
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "next" }] },
        },
      ),
    );
    expect(lines).toEqual(["tool read z.md", "assistant: next"]);
  });

  test("synthetic toolCall without tool_execution_start is flushed on flush()", () => {
    const lines = formatAll(
      jsonl({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "orphan2",
              name: "grep",
              arguments: { pattern: "foo", path: "src" },
            },
          ],
        },
      }),
    );
    expect(lines).toEqual(['tool grep "foo" src']);
  });
});

describe("tool results", () => {
  test("successful tool output is hidden in default mode", () => {
    const lines = formatAll(
      jsonl({
        type: "tool_execution_end",
        toolName: "read",
        result: { content: [{ type: "text", text: "secret file body" }] },
        isError: false,
      }),
    );
    expect(lines).toEqual([]);
  });

  test("errored tool output is always rendered, truncated in default mode", () => {
    const longError = `ENOENT ${"detail ".repeat(200)}`;
    const [header, body] = formatAll(
      jsonl({
        type: "tool_execution_end",
        toolName: "read",
        result: { content: [{ type: "text", text: longError }] },
        isError: true,
      }),
    )
      .join("\n")
      .split("\n");
    expect(header).toBe("error: tool read failed");
    expect(body).toBeDefined();
    expect(body!.trim().length).toBeLessThanOrEqual(300);
    expect(body!.trim().endsWith("...")).toBe(true);
  });

  test("errored tool output with a short message is rendered in default mode", () => {
    const lines = formatAll(
      jsonl({
        type: "tool_execution_end",
        toolName: "bash",
        result: { content: [{ type: "text", text: "exit status 2" }] },
        isError: true,
      }),
    );
    expect(lines.join("\n")).toContain("error: tool bash failed");
    expect(lines.join("\n")).toContain("exit status 2");
  });
});

describe("agent_end and error events", () => {
  test("agent_end with an error renders an error line", () => {
    const lines = formatAll(jsonl({ type: "agent_end", messages: [], error: "rate limited" }));
    expect(lines).toEqual(["error: rate limited"]);
  });

  test("assistant message with stopReason error renders a highlighted error line", () => {
    const lines = formatAll(
      jsonl({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "Overloaded",
          content: [],
        },
      }),
    );
    expect(lines).toEqual(["error: Overloaded"]);
  });

  test("generic type=error events render clear error lines", () => {
    expect(formatAll(jsonl({ type: "error", message: "bad things" }))).toEqual([
      "error: bad things",
    ]);
  });
});

describe("Pato synthetic events", () => {
  test("stderr text is rendered as a status line", () => {
    expect(formatAll(jsonl({ type: "stderr", text: "warning: deprecated flag\n" }))).toEqual([
      "stderr: warning: deprecated flag",
    ]);
  });

  test("empty stderr chunks are skipped", () => {
    expect(formatAll(jsonl({ type: "stderr", text: "   \n" }))).toEqual([]);
  });

  test("pato_idle_timeout renders the timeout", () => {
    expect(
      formatAll(jsonl({ type: "pato_idle_timeout", idleTimeoutSec: 120, timestamp: SAMPLE_ISO }), {
        timeZone: "UTC",
      }),
    ).toEqual(["[18:23:09] pato: idle timeout after 120s; agent terminated"]);
  });

  test("pato_max_turns_exceeded renders turns against the limit", () => {
    expect(formatAll(jsonl({ type: "pato_max_turns_exceeded", turns: 40, maxTurns: 40 }))).toEqual([
      "pato: max turns reached (40/40); agent terminated",
    ]);
  });

  test("pato_aborted renders an abort line", () => {
    expect(formatAll(jsonl({ type: "pato_aborted" }))).toEqual([
      "pato: run aborted; agent terminated",
    ]);
  });
});

describe("--verbose", () => {
  test("includes full tool args, full tool output with duration, thinking, and metadata", () => {
    const longOutput = `line-${"z".repeat(400)}`;
    const content = jsonl(
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-sonnet",
          usage: { input: 1200, output: 80, totalTokens: 1280, cost: { total: 0.0042 } },
          stopReason: "toolUse",
          content: [
            { type: "thinking", thinking: "reasoning here" },
            { type: "text", text: "doing it" },
            {
              type: "toolCall",
              id: "v1",
              name: "write",
              arguments: { path: "out.txt", content: "payload" },
            },
          ],
        },
      },
      {
        type: "tool_execution_start",
        toolCallId: "v1",
        toolName: "write",
        args: { path: "out.txt", content: "payload" },
      },
      {
        type: "tool_execution_end",
        toolCallId: "v1",
        toolName: "write",
        result: { content: [{ type: "text", text: longOutput }] },
        isError: false,
        durationMs: 77,
      },
    );
    const text = formatAll(content, { verbose: true }).join("\n");
    expect(text).toContain("thinking: reasoning here");
    expect(text).toContain("assistant: doing it");
    expect(text).toContain("model=claude-sonnet");
    expect(text).toContain("provider=anthropic");
    expect(text).toContain("in=1200");
    expect(text).toContain("out=80");
    expect(text).toContain("total=1280");
    expect(text).toContain("cost=$0.0042");
    expect(text).toContain("stopReason=toolUse");
    expect(text).toContain("tool write out.txt");
    expect(text).toContain('"content": "payload"');
    expect(text).toContain("tool write done in 77ms");
    expect(text).toContain(longOutput);
  });

  test("full tool args are not truncated in verbose mode", () => {
    const command = `echo ${"q".repeat(500)}`;
    const text = formatAll(
      `${JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command } })}\n`,
      { verbose: true },
    ).join("\n");
    expect(text).toContain(command);
  });

  test("errored tool output is full in verbose mode", () => {
    const longError = "E".repeat(800);
    const text = formatAll(
      jsonl({
        type: "tool_execution_end",
        toolName: "bash",
        result: { content: [{ type: "text", text: longError }] },
        isError: true,
      }),
      { verbose: true },
    ).join("\n");
    expect(text).toContain(longError);
  });

  test("user prompt summary is concise and omits system messages in verbose mode", () => {
    const lines = formatAll(
      jsonl(
        {
          type: "message_end",
          message: { role: "system", content: [{ type: "text", text: "TOOL SCHEMA DUMP" }] },
        },
        {
          type: "message_end",
          message: {
            role: "user",
            content: [{ type: "text", text: "Please   review\nthe change" }],
          },
        },
      ),
      { verbose: true },
    );
    expect(lines).toEqual(["user: Please review the change"]);
  });

  test("tool_execution_update text is rendered only in verbose mode", () => {
    const content = jsonl({
      type: "tool_execution_update",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: "partial output" }] },
    });
    expect(formatAll(content)).toEqual([]);
    expect(formatAll(content, { verbose: true }).join("\n")).toContain("partial output");
  });

  test("unknown event types are shown only in verbose mode", () => {
    const content = jsonl({ type: "queue_update", queued: 2 });
    expect(formatAll(content)).toEqual([]);
    expect(formatAll(content, { verbose: true })).toEqual(["event queue_update"]);
  });

  test("default mode hides thinking and metadata", () => {
    const text = formatAll(
      jsonl({
        type: "message_end",
        message: {
          role: "assistant",
          model: "m",
          usage: { input: 1, output: 2, totalTokens: 3 },
          content: [
            { type: "thinking", thinking: "secret thoughts" },
            { type: "text", text: "visible" },
          ],
        },
      }),
    ).join("\n");
    expect(text).not.toContain("secret thoughts");
    expect(text).not.toContain("model=");
    expect(text).toContain("assistant: visible");
  });
});

describe("timestamps", () => {
  test("ISO timestamps render as [HH:MM:SS] in the requested time zone", () => {
    const content = jsonl({ type: "pato_aborted", timestamp: SAMPLE_ISO });
    expect(formatAll(content, { timeZone: "America/New_York" })).toEqual([
      "[13:23:09] pato: run aborted; agent terminated",
    ]);
  });

  test("epoch-millisecond message timestamps render as [HH:MM:SS]", () => {
    const content = jsonl({
      type: "message_end",
      message: {
        role: "assistant",
        timestamp: SAMPLE_EPOCH_MS,
        content: [{ type: "text", text: "hi" }],
      },
    });
    expect(formatAll(content, { timeZone: "UTC" })).toEqual(["[18:23:09] assistant: hi"]);
  });

  test("events without timestamps render without a prefix", () => {
    expect(formatAll(jsonl({ type: "pato_aborted" }), { timeZone: "UTC" })).toEqual([
      "pato: run aborted; agent terminated",
    ]);
  });

  test("an invalid time zone falls back to local time instead of throwing", () => {
    const lines = formatAll(jsonl({ type: "pato_aborted", timestamp: SAMPLE_ISO }), {
      timeZone: "Not/AZone",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[\d{2}:\d{2}:\d{2}\] pato: run aborted/);
  });
});

describe("resilience", () => {
  test("empty and whitespace-only lines return nothing", () => {
    const formatter = createJsonlFormatter();
    expect(formatter.formatLine("")).toEqual([]);
    expect(formatter.formatLine("   \t ")).toEqual([]);
  });

  test("malformed JSON falls back to the raw line", () => {
    const formatter = createJsonlFormatter();
    expect(formatter.formatLine("{not json at all")).toEqual(["{not json at all"]);
  });

  test("truncated partial JSON falls back to the raw line", () => {
    const formatter = createJsonlFormatter();
    const partial = '{"type":"message_end","message":{"role":"assistant","content":[{"type":"te';
    expect(formatter.formatLine(partial)).toEqual([partial]);
  });

  test("non-object JSON lines fall back to the raw line", () => {
    const formatter = createJsonlFormatter();
    expect(formatter.formatLine("42")).toEqual(["42"]);
    expect(formatter.formatLine('"just a string"')).toEqual(['"just a string"']);
    expect(formatter.formatLine("[1,2,3]")).toEqual(["[1,2,3]"]);
    expect(formatter.formatLine("null")).toEqual(["null"]);
  });

  test("objects without a string type fall back to the raw line", () => {
    const formatter = createJsonlFormatter();
    expect(formatter.formatLine('{"hello":"world"}')).toEqual(['{"hello":"world"}']);
    expect(formatter.formatLine('{"type":5}')).toEqual(['{"type":5}']);
  });

  test("plain text lines inside a jsonl file are passed through", () => {
    const lines = formatAll('some daemon text\n{"type":"pato_aborted"}\n');
    expect(lines).toEqual(["some daemon text", "pato: run aborted; agent terminated"]);
  });

  test("odd values never throw", () => {
    const formatter = createJsonlFormatter({ verbose: true, color: true });
    const weird = [
      '{"type":"message_end","message":null}',
      '{"type":"message_end","message":{"role":"assistant","content":"plain string content"}}',
      '{"type":"tool_execution_end","result":null,"isError":true}',
      '{"type":"agent_end","messages":"nope","error":{"message":"nested"}}',
      '{"type":"message_update","assistantMessageEvent":null}',
      '{"type":"turn_end","message":{"role":"assistant","content":[null,{"type":"text"}]}}',
      '{"type":"session","timestamp":"not a date"}',
      '{"type":"session","timestamp":1e400}',
    ];
    for (const line of weird) {
      expect(() => formatter.formatLine(line)).not.toThrow();
    }
    expect(() => formatter.flush()).not.toThrow();
  });

  test("plain string assistant content is rendered", () => {
    expect(
      formatAll(
        jsonl({
          type: "message_end",
          message: { role: "assistant", content: "plain string content" },
        }),
      ),
    ).toEqual(["assistant: plain string content"]);
  });
});

describe("color", () => {
  test("color on emits ANSI styling for rendered entries", () => {
    const colored = formatAll(jsonl(...piReadTurn()), { color: true, timeZone: "UTC" }).join("\n");
    expect(colored).toMatch(ANSI_PATTERN);
  });

  test("color off emits no ANSI styling", () => {
    const plain = formatAll(jsonl(...piReadTurn()), { color: false, timeZone: "UTC" }).join("\n");
    expect(plain).not.toMatch(ANSI_PATTERN);
  });

  test("renderLogContent with color honours the color flag", () => {
    const content = jsonl({ type: "pato_aborted" });
    expect(renderLogContent(content, { format: "jsonl", color: true })).toMatch(ANSI_PATTERN);
    expect(renderLogContent(content, { format: "jsonl", color: false })).not.toMatch(ANSI_PATTERN);
  });

  test("--raw never carries ANSI even when color is requested", () => {
    const content = jsonl({ type: "pato_aborted" }, "plain line");
    const output = renderLogContent(content, { format: "jsonl", raw: true, color: true });
    expect(output).toBe(content);
    expect(output).not.toMatch(ANSI_PATTERN);
  });
});

describe("renderLogContent: --raw", () => {
  test("returns content byte-for-byte unmodified", () => {
    const content = `${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } })}\r\n\n  trailing  \n{broken`;
    expect(renderLogContent(content, { format: "jsonl", raw: true })).toBe(content);
    expect(renderLogContent(content, { format: "text", raw: true })).toBe(content);
  });

  test("raw ignores verbose and timeZone options", () => {
    const content = jsonl(...piReadTurn());
    expect(
      renderLogContent(content, { format: "jsonl", raw: true, verbose: true, timeZone: "UTC" }),
    ).toBe(content);
  });

  test("empty raw content stays empty", () => {
    expect(renderLogContent("", { format: "jsonl", raw: true })).toBe("");
    expect(renderLogContent("", { format: "text", raw: true })).toBe("");
  });
});

describe("renderLogContent: plain-text .log files", () => {
  test("passes plain-text lines through unchanged", () => {
    const content = "2026-12-28 10:00:00 daemon started\nERROR something\n";
    expect(renderLogContent(content, { format: "text" })).toBe(content);
  });

  test("does not add headers or ANSI styling to plain text", () => {
    const content = "line one\nline two\n";
    const output = renderLogContent(content, { format: "text", color: true, verbose: true });
    expect(output).toBe(content);
    expect(output).not.toMatch(ANSI_PATTERN);
  });

  test("empty plain-text content is handled cleanly", () => {
    expect(renderLogContent("", { format: "text" })).toBe("");
  });
});

describe("renderLogContent: --tail", () => {
  test("jsonl tail keeps the last N rendered entries even after hundreds of deltas", () => {
    const events: unknown[] = [];
    for (let i = 1; i <= 3; i++) {
      events.push({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: `answer ${i}` }] },
      });
    }
    for (let i = 0; i < 500; i++) {
      events.push({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: `d${i}` },
      });
    }
    events.push({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "answer 4" }] },
    });
    const output = renderLogContent(jsonl(...events), { format: "jsonl", tail: 2 });
    expect(output).toBe("assistant: answer 3\nassistant: answer 4\n");
  });

  test("jsonl tail of an unterminated stream ends with the single collapsed partial entry", () => {
    const events: unknown[] = [
      {
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "answer 1" }] },
      },
    ];
    for (let i = 0; i < 500; i++) {
      events.push({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "x" },
      });
    }
    const output = renderLogContent(jsonl(...events), { format: "jsonl", tail: 5 });
    expect(output).toBe(`assistant: answer 1\nassistant (partial): ${"x".repeat(500)}\n`);
  });

  test("jsonl tail counts entries and not raw lines", () => {
    const events: unknown[] = [
      { type: "pato_aborted" },
      { type: "pato_idle_timeout", idleTimeoutSec: 5 },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "a" } },
      { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "b" } },
    ];
    // Entries: aborted, idle timeout, then the collapsed partial text from flush().
    expect(renderLogContent(jsonl(...events), { format: "jsonl", tail: 1 })).toBe(
      "assistant (partial): ab\n",
    );
    expect(renderLogContent(jsonl(...events), { format: "jsonl", tail: 2 })).toBe(
      "pato: idle timeout after 5s; agent terminated\nassistant (partial): ab\n",
    );
  });

  test("jsonl tail of 0 returns empty output", () => {
    expect(renderLogContent(jsonl({ type: "pato_aborted" }), { format: "jsonl", tail: 0 })).toBe(
      "",
    );
  });

  test("jsonl tail larger than the entry count returns everything", () => {
    expect(renderLogContent(jsonl({ type: "pato_aborted" }), { format: "jsonl", tail: 50 })).toBe(
      "pato: run aborted; agent terminated\n",
    );
  });

  test("raw tail keeps the last N raw lines with original content", () => {
    const content = 'one\ntwo\n{"type":"x"}\nfour\n';
    expect(renderLogContent(content, { format: "jsonl", raw: true, tail: 2 })).toBe(
      '{"type":"x"}\nfour\n',
    );
  });

  test("raw tail of 0 returns an empty string", () => {
    expect(renderLogContent("one\ntwo\n", { format: "jsonl", raw: true, tail: 0 })).toBe("");
    expect(renderLogContent("one\ntwo\n", { format: "text", tail: 0 })).toBe("");
  });

  test("raw tail without a trailing newline keeps the final line as-is", () => {
    expect(renderLogContent("one\ntwo\nthree", { format: "text", tail: 2 })).toBe("two\nthree");
  });

  test("plain-text tail returns only the last N lines", () => {
    const content = "a\nb\nc\nd\n";
    expect(renderLogContent(content, { format: "text", tail: 2 })).toBe("c\nd\n");
    expect(renderLogContent(content, { format: "text", tail: 10 })).toBe(content);
  });

  test("tail on empty content returns empty output in every mode", () => {
    expect(renderLogContent("", { format: "jsonl", tail: 5 })).toBe("");
    expect(renderLogContent("", { format: "text", tail: 5 })).toBe("");
    expect(renderLogContent("", { format: "jsonl", raw: true, tail: 5 })).toBe("");
  });
});

describe("renderLogContent: JSONL pretty mode", () => {
  test("renders a full Pi run into a readable timeline with no crash on empty input", () => {
    expect(renderLogContent("", { format: "jsonl" })).toBe("");
    expect(renderLogContent("\n\n  \n", { format: "jsonl" })).toBe("");
  });

  test("renders real-looking Pi output including malformed and partial lines", () => {
    const content = `${jsonl(...piReadTurn())}{"type":"message_update","assistantMessageEvent":{"type":"text_del`;
    const output = renderLogContent(content, { format: "jsonl", timeZone: "UTC" });
    expect(output).toContain("[18:23:09] session started");
    expect(output).toContain("tool read src/engine/planner.ts offset=10 limit=40");
    expect(output).toContain('{"type":"message_update","assistantMessageEvent":{"type":"text_del');
    expect(output.endsWith("\n")).toBe(true);
  });

  test("verbose output keeps thinking blocks and metadata for every assistant message", () => {
    const output = renderLogContent(jsonl(...piReadTurn()), {
      format: "jsonl",
      verbose: true,
      timeZone: "UTC",
    });
    expect(output).toContain("thinking: Need the source before judging.");
    expect(output).toContain("meta: model=claude-sonnet provider=anthropic");
    expect(output).toContain("cost=$0.0042");
  });
});

describe("review fix: --tail keeps tool headings with their payloads", () => {
  test("tail 1 on an errored multi-line tool result keeps the failure heading", () => {
    const content = jsonl({
      type: "tool_execution_end",
      toolName: "bash",
      result: { content: [{ type: "text", text: "line1\nline2\nline3" }] },
      isError: true,
    });
    expect(renderLogContent(content, { format: "jsonl", tail: 1 })).toBe(
      "error: tool bash failed\n  line1\n  line2\n  line3\n",
    );
  });

  test("tail 2 counts the errored tool result as one entry alongside the previous entry", () => {
    const content = jsonl(
      { type: "pato_aborted" },
      {
        type: "tool_execution_end",
        toolName: "bash",
        result: { content: [{ type: "text", text: "a\nb" }] },
        isError: true,
      },
    );
    expect(renderLogContent(content, { format: "jsonl", tail: 2 })).toBe(
      "pato: run aborted; agent terminated\nerror: tool bash failed\n  a\n  b\n",
    );
  });

  test("verbose tool start keeps its heading and full args together under tail", () => {
    const content = jsonl({
      type: "tool_execution_start",
      toolCallId: "w1",
      toolName: "write",
      args: { path: "out.txt", content: "payload" },
    });
    const output = renderLogContent(content, { format: "jsonl", verbose: true, tail: 1 });
    expect(output.startsWith("tool write out.txt\n")).toBe(true);
    expect(output).toContain('"content": "payload"');
    expect(output.endsWith("\n")).toBe(true);
  });

  test("verbose tool result keeps its duration header and output together under tail", () => {
    const content = jsonl({
      type: "tool_execution_end",
      toolName: "read",
      result: { content: [{ type: "text", text: "one\ntwo" }] },
      isError: false,
      durationMs: 5,
    });
    expect(renderLogContent(content, { format: "jsonl", verbose: true, tail: 1 })).toBe(
      "tool read done in 5ms\n  one\n  two\n",
    );
  });
});

describe("review fix: final assistant answer is deduplicated, not suppressed", () => {
  test("turn_end without message_end does not hide a different agent_end final answer", () => {
    const lines = formatAll(
      jsonl(
        {
          type: "turn_end",
          message: { role: "assistant", content: [{ type: "text", text: "A" }] },
        },
        {
          type: "agent_end",
          messages: [{ role: "assistant", content: [{ type: "text", text: "B final" }] }],
        },
      ),
    );
    expect(lines).toEqual(["assistant: A", "assistant: B final"]);
  });

  test("agent_end repeating the answer already rendered by turn_end shows it once", () => {
    const lines = formatAll(
      jsonl(
        {
          type: "turn_end",
          message: { role: "assistant", content: [{ type: "text", text: "same" }] },
        },
        {
          type: "agent_end",
          messages: [{ role: "assistant", content: [{ type: "text", text: "same" }] }],
        },
      ),
    );
    expect(lines).toEqual(["assistant: same"]);
  });

  test("multi-turn runs show each distinct answer once across message_end, turn_end, and agent_end", () => {
    const lines = formatAll(
      jsonl(
        {
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "first" }] },
        },
        {
          type: "turn_end",
          message: { role: "assistant", content: [{ type: "text", text: "first" }] },
        },
        {
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "second" }] },
        },
        {
          type: "turn_end",
          message: { role: "assistant", content: [{ type: "text", text: "second" }] },
        },
        {
          type: "agent_end",
          messages: [
            { role: "assistant", content: [{ type: "text", text: "first" }] },
            { role: "assistant", content: [{ type: "text", text: "second" }] },
          ],
        },
      ),
    );
    expect(lines).toEqual(["assistant: first", "assistant: second"]);
  });

  test("a tool-only turn_end does not hide a distinct agent_end error with empty content", () => {
    const lines = formatAll(
      jsonl(
        {
          type: "turn_end",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } }],
          },
        },
        {
          type: "agent_end",
          messages: [
            {
              role: "assistant",
              stopReason: "error",
              errorMessage: "upstream 503",
              content: [],
            },
          ],
        },
      ),
    );
    expect(lines.some((line) => line.includes("error: upstream 503"))).toBe(true);
  });

  test("an identical error repeated by turn_end and agent_end is shown once", () => {
    const errored = {
      role: "assistant",
      stopReason: "error",
      errorMessage: "upstream 503",
      content: [],
    };
    const lines = formatAll(
      jsonl({ type: "turn_end", message: errored }, { type: "agent_end", messages: [errored] }),
    );
    expect(lines.filter((line) => line.includes("upstream 503"))).toHaveLength(1);
  });
});

describe("review fix: terminal control sequences in pretty mode are escaped", () => {
  const ESC = "\u001b";

  test("ESC, OSC, and BEL in assistant text are shown as visible escapes", () => {
    const content = jsonl({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: `${ESC}[2J${ESC}]0;pwned\u0007hi` }],
      },
    });
    const output = formatAll(content).join("\n");
    expect(output).not.toContain(ESC);
    expect(output).not.toContain("\u0007");
    expect(output).toBe("assistant: \\x1b[2J\\x1b]0;pwned\\x07hi");
  });

  test("control sequences are escaped even when color is on, and colors still apply", () => {
    const content = jsonl({
      type: "stderr",
      text: `${ESC}[31mred${ESC}[0m\n`,
    });
    const output = formatAll(content, { color: true }).join("\n");
    expect(output).toMatch(ANSI_PATTERN);
    expect(output).toContain("\\x1b[31mred\\x1b[0m");
    // The only real ESC bytes left are the ones the formatter itself adds for styling.
    expect(output.replace(/\u001b\[[0-9;]*m/g, "")).not.toContain(ESC);
  });

  test("C1 control characters and carriage returns in stderr cannot manipulate the terminal", () => {
    const output = formatAll(
      jsonl({ type: "stderr", text: "progress 1\rprogress 2\u009b2K\n" }),
    ).join("\n");
    expect(output).not.toContain("\r");
    expect(output).not.toContain("\u009b");
    expect(output).toContain("\\x9b2K");
  });

  test("tool output and tool arguments are escaped", () => {
    const errored = formatAll(
      jsonl({
        type: "tool_execution_end",
        toolName: "bash",
        result: { content: [{ type: "text", text: `${ESC}]52;c;ZGV2\u0007boom` }] },
        isError: true,
      }),
    ).join("\n");
    expect(errored).not.toContain(ESC);
    expect(errored).toContain("\\x1b]52;c;ZGV2\\x07boom");

    const started = formatAll(
      jsonl({
        type: "tool_execution_start",
        toolName: "bash",
        args: { command: `echo ${ESC}[2J` },
      }),
    ).join("\n");
    expect(started).not.toContain(ESC);
    expect(started).toBe("tool bash echo \\x1b[2J");
  });

  test("malformed JSON fallback lines are escaped, not passed through raw", () => {
    const formatter = createJsonlFormatter();
    expect(formatter.formatLine(`{broken ${ESC}[2J`)).toEqual([`{broken \\x1b[2J`]);
  });

  test("decoded pretty-mode text containing ESC cannot be mistaken for a rendered entry", () => {
    const content = jsonl({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "line one\nline two" }] },
    });
    expect(renderLogContent(content, { format: "jsonl" })).toBe(
      "assistant: line one\n  line two\n",
    );
  });

  test("raw and plain-text passthrough leave control sequences unchanged", () => {
    const content = `${ESC}[2Jdaemon\r\n{"type":"stderr","text":"${ESC}[31m"}\n`;
    expect(renderLogContent(content, { format: "text" })).toBe(content);
    expect(renderLogContent(content, { format: "jsonl", raw: true })).toBe(content);
  });
});

describe("extractActualModel", () => {
  const served = { provider: "openrouter", model: "~google/gemini-neon-latest" };
  const qualified = "openrouter/~google/gemini-neon-latest";
  const detected = (model: string) => ({ status: "detected" as const, model });
  const none = { status: "no_model_response" as const, model: null };
  const userEvents = [
    { type: "message_start", message: { role: "user", model: null } },
    { type: "message_end", message: { role: "user", model: null } },
  ];

  test("detects the assistant model after null-model user events", () => {
    for (const type of ["message_end", "turn_end"]) {
      const content = jsonl(...userEvents, { type, message: { role: "assistant", ...served } });
      expect(extractActualModel(content)).toEqual(detected(qualified));
    }
  });

  test("reads top-level fields and lets nested fields win", () => {
    expect(extractActualModel(jsonl({ type: "turn_end", role: "assistant", ...served }))).toEqual(
      detected(qualified),
    );
    const content = jsonl({
      type: "message_end",
      model: "outer",
      provider: "outer-provider",
      message: { role: "assistant", model: "inner", provider: "inner-provider" },
    });
    expect(extractActualModel(content)).toEqual(detected("inner-provider/inner"));
  });

  test("ignores non-assistant roles and other event types", () => {
    const content = jsonl(
      { type: "message_end", message: { role: "user", ...served } },
      { type: "message_end", message: { role: "system", ...served } },
      { type: "turn_end", role: "toolResult", ...served },
      { type: "message_update", message: { role: "assistant", ...served } },
      { type: "agent_end", ...served },
    );
    expect(extractActualModel(content)).toEqual(none);
  });

  test("does not duplicate the provider prefix or add a leading slash", () => {
    const end = (fields: object) => jsonl({ type: "message_end", ...fields });
    expect(extractActualModel(end({ provider: "openrouter", model: qualified }))).toEqual(
      detected(qualified),
    );
    for (const provider of [undefined, null, "", "  "]) {
      expect(extractActualModel(end({ provider, model: " solo " }))).toEqual(detected("solo"));
    }
  });

  test("keeps the provider when a later same-tier event omits it", () => {
    const content = jsonl(
      { type: "message_end", message: { role: "assistant", ...served } },
      { type: "turn_end", model: served.model },
    );
    expect(extractActualModel(content)).toEqual(detected(qualified));
  });

  test("remembers the provider across an exact qualified repeat", () => {
    const model = "google/gemini-2.5-pro";
    const content = jsonl(
      { type: "message_end", message: { role: "assistant", provider: "openrouter", model } },
      { type: "turn_end", model: `openrouter/${model}` },
      { type: "turn_end", model },
    );
    expect(extractActualModel(content)).toEqual(detected(`openrouter/${model}`));
  });

  test("does not treat a suffix of a slash-containing model ID as a repeat", () => {
    const full = {
      type: "message_end",
      message: { role: "assistant", provider: "openrouter", model: "google/gemini-2.5-pro" },
    };
    const content = jsonl(full, { type: "turn_end", model: "gemini-2.5-pro" });
    expect(extractActualModel(content)).toEqual(detected("gemini-2.5-pro"));
    const repeat = jsonl(full, { type: "turn_end", model: "google/gemini-2.5-pro" });
    expect(extractActualModel(repeat)).toEqual(detected("openrouter/google/gemini-2.5-pro"));
  });

  test("falls back to top-level values when nested values are unusable", () => {
    for (const unusable of [undefined, null, "", "  ", 42, {}]) {
      const content = jsonl({
        type: "message_end",
        ...served,
        message: { role: "assistant", provider: unusable, model: unusable },
      });
      expect(extractActualModel(content)).toEqual(detected(qualified));
    }
  });

  test("escapes terminal controls in extracted metadata", () => {
    const content = jsonl({
      type: "message_end",
      message: { role: "assistant", provider: "pro\u001bvider", model: "mod\u0007el\u009b2J\rx" },
    });
    expect(extractActualModel(content)).toEqual(detected("pro\\x1bvider/mod\\x07el\\x9b2J x"));
  });

  test("uses message_start only when no completed event has a model", () => {
    const start = { type: "message_start", message: { role: "assistant", ...served } };
    expect(extractActualModel(jsonl(...userEvents, start))).toEqual(detected(qualified));
    const end = { type: "message_end", message: { role: "assistant", model: "final" } };
    expect(extractActualModel(jsonl(end, start))).toEqual(detected("final"));
    expect(extractActualModel(jsonl(start, end))).toEqual(detected("final"));
  });

  test("reports no model response for empty, error, or non-model logs", () => {
    expect(extractActualModel("")).toEqual(none);
    const content = jsonl(
      ...userEvents,
      { type: "message_end", message: { role: "assistant", model: null, errorMessage: "boom" } },
      { type: "turn_end", model: 42 },
      { type: "message_start", model: "   " },
      { type: "error", message: "model failed to load" },
    );
    expect(extractActualModel(content)).toEqual(none);
  });

  test("skips malformed, truncated, and non-object lines", () => {
    const junk = ["not json", '{"type":"message_end","model":"trunc', "null", "[1]", "7", ""];
    expect(extractActualModel(junk.join("\n"))).toEqual(none);
    const content = [...junk, JSON.stringify({ type: "turn_end", ...served }), "{"].join("\r\n");
    expect(extractActualModel(content)).toEqual(detected(qualified));
  });

  test("is not applicable to plain-text logs", () => {
    const content = jsonl({ type: "message_end", ...served });
    expect(extractActualModel(content, "text")).toEqual({ status: "not_applicable", model: null });
  });
});
