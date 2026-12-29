/** Pure helpers that structure task log entries and reviewer verdicts for the task inspector. */
import type { LogRole, TaskState, UiLogEntry, UiTaskLogDetail } from "./types.ts";

export type ParsedLogKind =
  | "tool_call"
  | "tool_error"
  | "assistant"
  | "error"
  | "stderr"
  | "pato"
  | "session"
  | "partial"
  | "text";

export type StructuredLogEntry = {
  index: number;
  kind: ParsedLogKind;
  type: string;
  timestamp: string | null;
  summary: string;
  detail: string | null;
  toolName?: string;
};

export type ExtractedReviewVerdict = {
  attempt: number | null;
  approved: boolean;
  issues: string[];
  source: "state" | "log";
};

/** The line shapes written by `src/engine/logs-format.ts` without color. */
const TIMESTAMP = /^\[\d{2}:\d{2}:\d{2}\] /;
const TOOL_FAILURE = /^error: (tool (.+) failed)$/;
const TOOL_CALL = /^tool (\S+)(?: (.*))?$/;
const LABELS: Array<[RegExp, ParsedLogKind]> = [
  [/^assistant \(partial\): ?/, "partial"],
  [/^assistant: ?/, "assistant"],
  [/^error: ?/, "error"],
  [/^stderr: ?/, "stderr"],
  [/^pato: ?/, "pato"],
];

/** Kind of an entry whose text carries no recognized label. */
function kindFromType(type: string): ParsedLogKind {
  if (type.startsWith("pato_")) return "pato";
  return type === "stderr" || type === "session" || type === "partial" ? type : "text";
}

export function classifyLogEntry(entry: UiLogEntry): StructuredLogEntry {
  const raw: Partial<Record<keyof UiLogEntry, unknown>> = entry ?? {};
  const type = typeof raw.type === "string" ? raw.type : "text";
  const [first = "", ...rest] = (typeof raw.text === "string" ? raw.text : "").split("\n");
  const build = (
    kind: ParsedLogKind,
    summary: string,
    lines: string[],
    toolName?: string,
  ): StructuredLogEntry => ({
    index: typeof raw.index === "number" ? raw.index : 0,
    kind,
    type,
    timestamp: typeof raw.timestamp === "string" ? raw.timestamp : null,
    summary,
    detail: lines.length > 0 ? lines.join("\n") : null,
    ...(toolName !== undefined && { toolName }),
  });

  // `.log` files and lines the formatter passed through verbatim carry no labels.
  if (type === "text") return build("text", first, rest);

  const head = first.replace(TIMESTAMP, "");
  // The formatter indents continuation lines by two spaces.
  const body = rest.map((line) => line.replace(/^ {2}/, ""));
  const failure = type === "tool_execution_end" ? TOOL_FAILURE.exec(head) : null;
  if (failure) return build("tool_error", failure[1]!, body, failure[2]);
  const call = TOOL_CALL.exec(head);
  if (call) return build("tool_call", call[2] ?? "", body, call[1]);
  for (const [label, kind] of LABELS) {
    if (label.test(head)) return build(kind, head.replace(label, ""), body);
  }
  return build(kindFromType(type), head, body);
}

export function extractLogRoles(logs: UiTaskLogDetail[]): LogRole[] {
  return [...new Set(logs.map((log) => log.role))];
}

export function extractLogAttempts(logs: UiTaskLogDetail[]): number[] {
  return [...new Set(logs.flatMap((log) => log.attempt ?? []))].sort((a, b) => a - b);
}

export function filterTaskLogs(
  logs: UiTaskLogDetail[],
  { role, attempt }: { role?: LogRole; attempt?: number },
): UiTaskLogDetail[] {
  return logs.filter(
    (log) =>
      (role === undefined || log.role === role) &&
      (attempt === undefined || log.attempt === attempt),
  );
}

/** Reads `{ approved, issues }` from raw, fenced, or prose-wrapped JSON. */
function parseVerdict(text: string): Pick<ExtractedReviewVerdict, "approved" | "issues"> | null {
  const fenced = [...text.matchAll(/```[\w-]*\s*\n([\s\S]*?)```/g)].map((match) => match[1]!);
  const embedded = text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  for (const candidate of [...fenced.reverse(), embedded]) {
    try {
      const value = JSON.parse(candidate);
      const issues: unknown = value?.issues;
      if (
        typeof value?.approved === "boolean" &&
        Array.isArray(issues) &&
        issues.every((issue) => typeof issue === "string")
      ) {
        return { approved: value.approved, issues };
      }
    } catch {
      // Not JSON; try the next candidate.
    }
  }
  return null;
}

/** Recorded review history wins; otherwise each reviewer log's last verdict is used. */
export function extractReviewVerdicts(
  taskState: TaskState | null,
  logs: UiTaskLogDetail[],
): ExtractedReviewVerdict[] {
  const history = taskState?.review_history ?? [];
  if (history.length > 0) {
    return history.map(({ attempt, approved, issues }) => ({
      attempt,
      approved,
      issues,
      source: "state",
    }));
  }
  return filterTaskLogs(logs, { role: "reviewer" }).flatMap((log): ExtractedReviewVerdict | [] => {
    const verdict = log.entries
      .map(classifyLogEntry)
      .filter((entry) => entry.kind === "assistant")
      .flatMap((entry) => parseVerdict(`${entry.summary}\n${entry.detail ?? ""}`) ?? [])
      .at(-1);
    return verdict ? { attempt: log.attempt, ...verdict, source: "log" } : [];
  });
}
