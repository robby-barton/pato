import { cn } from "cn";
import { useEffect, useState } from "react";
import { StatusBadge } from "@/components/StatusBadge";
import { PreviewList } from "@/components/TaskCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchTaskLogs } from "@/lib/api";
import { mergeLogAppended } from "@/lib/events-utils";
import { formatBytes, formatStatusLabel, formatTimestamp } from "@/lib/format";
import {
  classifyLogEntry,
  extractLogAttempts,
  extractLogRoles,
  extractReviewVerdicts,
  filterTaskLogs,
  type StructuredLogEntry,
} from "@/lib/logs-utils";
import type { LogRole, SseLogAppendedEvent, UiTaskItem, UiTaskLogDetail } from "@/lib/types";
import type { SubscribeEvents } from "@/lib/use-event-stream";

export const TASK_INSPECTOR_SHEET_CLASS =
  "gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl data-[side=right]:lg:max-w-2xl data-[side=right]:xl:max-w-3xl";

const BLOCK = "rounded-md p-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere";
const ERROR = "bg-red-500/10 text-red-300";
const BANNERS: Partial<Record<StructuredLogEntry["kind"], string>> = {
  tool_error: ERROR,
  error: ERROR,
  stderr: "bg-amber-500/10 text-amber-300",
  pato: "bg-orange-500/10 text-orange-300",
};

function LogEntry({ entry }: { entry: StructuredLogEntry }) {
  const { kind, summary, detail, toolName } = entry;
  const full = detail === null ? summary : `${summary}\n${detail}`;
  const time = entry.timestamp ? formatTimestamp(entry.timestamp) : undefined;

  if (kind === "tool_call") {
    return (
      <details
        className="min-w-0 max-w-full overflow-hidden rounded-md border px-2 py-1 font-mono text-xs"
        title={time}
      >
        <summary className="truncate">
          <span className="font-semibold text-sky-300">{toolName}</span> {summary}
        </summary>
        <pre className={cn(BLOCK, "mt-1 bg-black/30")}>{full}</pre>
      </details>
    );
  }
  if (kind === "assistant" || kind === "partial") {
    return (
      <div className="rounded-md border bg-card p-2" title={time}>
        <p className="text-xs font-semibold text-muted-foreground uppercase">
          {kind === "partial" ? "Assistant (partial)" : "Assistant"}
        </p>
        <p className="whitespace-pre-wrap wrap-anywhere">{full}</p>
      </div>
    );
  }
  const banner = BANNERS[kind];
  return (
    <pre className={cn(BLOCK, banner ?? "py-0 text-muted-foreground")} title={time}>
      {banner && <strong>{formatStatusLabel(kind)}: </strong>}
      {full}
    </pre>
  );
}

export function LogFile({ log }: { log: UiTaskLogDetail }) {
  return (
    <article className="space-y-1.5">
      <header className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <h4 data-mono className="break-all font-semibold text-foreground">
          {log.filename}
        </h4>
        <span>{log.format}</span>
        <span data-mono>{formatBytes(log.size)}</span>
        {log.model_status === "detected" && (
          <Badge variant="secondary" className="font-mono" title="Model served">
            {log.actual_model}
          </Badge>
        )}
        {log.model_status === "no_model_response" && (
          <span className="italic">no model response</span>
        )}
      </header>
      {log.format === "text" || log.role === "gate" ? (
        <pre className={cn(BLOCK, "bg-black/40")}>
          {log.entries.map((entry) => entry.text).join("\n")}
        </pre>
      ) : (
        log.entries.map((entry) => <LogEntry key={entry.index} entry={classifyLogEntry(entry)} />)
      )}
    </article>
  );
}

interface FilterTabsProps {
  label: string;
  value: string;
  options: Array<[value: string, label: string]>;
  onChange: (value: string) => void;
}

export function FilterTabs({ label, value, options, onChange }: FilterTabsProps) {
  return (
    <Tabs value={value} onValueChange={onChange}>
      <TabsList aria-label={label} className="h-auto! flex-wrap">
        {options.map(([option, text]) => (
          <TabsTrigger key={option} value={option} className="flex-none">
            {text}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

interface InspectorProps {
  runId: string;
  task: UiTaskItem;
  subscribe: SubscribeEvents;
}

export function Inspector({ runId, task, subscribe }: InspectorProps) {
  const [logs, setLogs] = useState<UiTaskLogDetail[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [role, setRole] = useState("all");
  const [attempt, setAttempt] = useState("all");

  // biome-ignore lint/correctness/useExhaustiveDependencies: `reloadKey` triggers a re-fetch.
  useEffect(() => {
    const controller = new AbortController();
    // The response may predate appends received while it was in flight, so those are replayed.
    let pending: SseLogAppendedEvent[] | null = [];
    const unsubscribe = subscribe((event) => {
      // A (re)connect re-fetches, to catch up on lines the stream never sent.
      if (event.type === "connected") setReloadKey((key) => key + 1);
      if (event.type !== "log_appended") return;
      pending?.push(event.data);
      setLogs((current) => current && mergeLogAppended(current, task.id, event.data));
    });
    setError(null);
    fetchTaskLogs(runId, task.id, {}, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        const replay = pending ?? [];
        pending = null;
        setLogs(replay.reduce((logs, data) => mergeLogAppended(logs, task.id, data), res.logs));
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [runId, task.id, reloadKey, subscribe]);

  const { state } = task;
  const verdicts = extractReviewVerdicts(state, logs ?? []);
  const visible = filterTaskLogs(logs ?? [], {
    role: role === "all" ? undefined : (role as LogRole),
    attempt: attempt === "all" ? undefined : Number(attempt),
  });

  return (
    <>
      {/* Capped so that the logs below stay usable on a landscape phone. */}
      <SheetHeader className="max-h-[38dvh] shrink-0 overflow-y-auto border-b p-3 pr-12 sm:p-4 sm:pr-12">
        <SheetTitle data-mono>{task.id}</SheetTitle>
        <SheetDescription>{task.title}</SheetDescription>
        <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <StatusBadge status={state?.status ?? "pending"} />
          <Badge variant="outline" className="font-mono" title="Repo">
            {task.repo ?? state?.repo ?? "default"}
          </Badge>
          <span data-mono>Attempts: {state?.attempts ?? 0}</span>
          {state?.commit_sha && (
            <code title={state.commit_sha}>{state.commit_sha.slice(0, 8)}</code>
          )}
        </div>
        {state?.last_error != null && (
          <pre role="alert" className={cn(BLOCK, ERROR, "mt-1 max-h-32 shrink-0 overflow-auto")}>
            {state.last_error}
          </pre>
        )}
      </SheetHeader>
      <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:block!">
        <div className="space-y-4 p-3 sm:p-4">
          <details>
            <summary className="font-semibold">Task spec</summary>
            <p className="mt-2 whitespace-pre-wrap wrap-anywhere">{task.instructions}</p>
            <div className="mt-2 flex flex-wrap gap-1">
              {task.files.map((file) => (
                <Badge key={file} variant="outline" className="max-w-full font-mono" title={file}>
                  <span className="truncate">{file}</span>
                </Badge>
              ))}
            </div>
            <PreviewList heading="Approach & Constraints" items={task.approach_and_constraints} />
            <PreviewList heading="Acceptance Criteria" items={task.acceptance_criteria} />
          </details>

          {verdicts.length > 0 && (
            <section className="space-y-2">
              <h3 className="font-semibold">Reviewer Verdict</h3>
              {verdicts.map((verdict) => (
                <div key={verdict.attempt} className="rounded-md border p-2">
                  <div className="flex items-center gap-2">
                    <span data-mono>Attempt {verdict.attempt ?? "-"}</span>
                    <Badge
                      variant="outline"
                      className={verdict.approved ? "text-emerald-300" : "text-red-300"}
                    >
                      {verdict.approved ? "Approved" : "Changes Requested"}
                    </Badge>
                  </div>
                  <PreviewList heading="Issues" items={verdict.issues} />
                </div>
              ))}
            </section>
          )}

          <section className="space-y-3">
            <h3 className="font-semibold">Execution Logs</h3>
            {error !== null ? (
              <div role="alert" className="flex items-center justify-between gap-4">
                <span className="text-destructive">Failed to load logs: {error}</span>
                <Button variant="outline" size="sm" onClick={() => setReloadKey((key) => key + 1)}>
                  Retry
                </Button>
              </div>
            ) : logs === null ? (
              <p className="text-muted-foreground">Loading logs…</p>
            ) : logs.length === 0 ? (
              <p className="text-muted-foreground">No execution logs yet.</p>
            ) : (
              <>
                <FilterTabs
                  label="Role"
                  value={role}
                  onChange={setRole}
                  options={[
                    ["all", "All"],
                    ...extractLogRoles(logs).map((r): [string, string] => [r, r]),
                  ]}
                />
                <FilterTabs
                  label="Attempt"
                  value={attempt}
                  onChange={setAttempt}
                  options={[
                    ["all", "All"],
                    ...extractLogAttempts(logs).map((n): [string, string] => [
                      String(n),
                      `Attempt ${n}`,
                    ]),
                  ]}
                />
                {visible.length === 0 && (
                  <p className="text-muted-foreground">No logs match these filters.</p>
                )}
                {visible.map((log) => (
                  <LogFile key={log.filename} log={log} />
                ))}
              </>
            )}
          </section>
        </div>
      </ScrollArea>
    </>
  );
}

interface TaskInspectorDrawerProps {
  runId: string;
  /** The inspected task; `null` keeps the drawer closed. */
  task: UiTaskItem | null;
  onClose: () => void;
  subscribe: SubscribeEvents;
}

export function TaskInspectorDrawer({ runId, task, onClose, subscribe }: TaskInspectorDrawerProps) {
  return (
    <Sheet open={task !== null} onOpenChange={(open) => !open && onClose()}>
      <SheetContent className={TASK_INSPECTOR_SHEET_CLASS}>
        {task && <Inspector key={task.id} runId={runId} task={task} subscribe={subscribe} />}
      </SheetContent>
    </Sheet>
  );
}
