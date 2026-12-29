import { ArrowLeft, ChevronRight } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import { RunActionBar } from "@/components/RunActionBar";
import { RunDiffView } from "@/components/RunDiffView";
import { StatusBadge } from "@/components/StatusBadge";
import { TaskCard } from "@/components/TaskCard";
import { TaskInspectorDrawer } from "@/components/TaskInspectorDrawer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { fetchRunDetail, fetchRunLogs } from "@/lib/api";
import { formatStatusLabel, formatTimestamp } from "@/lib/format";
import type { E2eGatesState, ReposMap, UiLogSummary, UiRunDetail } from "@/lib/types";
import type { SubscribeEvents } from "@/lib/use-event-stream";
import { buildWaveColumns, extractPlannerModel, extractTaskModels } from "@/lib/waves-utils";

/** Branch targets per repo; legacy single-repo runs record them only in tasks.json. */
function resolveRepos({ state, tasks_file }: UiRunDetail): ReposMap {
  const recorded = tasks_file?.repos ?? state.repos;
  if (recorded) return recorded;
  if (!tasks_file) return {};
  const { base_branch, feature_branch, repo_root = "" } = tasks_file;
  return { default: { path: repo_root, base_branch, feature_branch } };
}

interface RunHeaderProps {
  detail: UiRunDetail;
  logs: UiLogSummary[];
  onRefresh: () => void;
}

function RunHeader({ detail, logs, onRefresh }: RunHeaderProps) {
  const { state } = detail;
  const plannerModel = extractPlannerModel(logs);
  const errors = new Set([state.planning_error, state.error].filter(Boolean));
  const times = [
    ["Started", state.started_at],
    ["Updated", state.updated_at],
    ["Merged", state.merged_at],
  ] as const;

  return (
    <Card size="sm">
      <CardContent className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 data-mono className="text-base font-semibold">
            {detail.short_id}
          </h1>
          <span data-mono className="text-xs text-muted-foreground">
            {detail.id}
          </span>
          <StatusBadge status={detail.display_status} />
          <Badge variant="secondary" title="Stage">
            {formatStatusLabel(state.stage)}
          </Badge>
          {plannerModel && (
            <Badge variant="outline" className="font-mono">
              planner: {plannerModel}
            </Badge>
          )}
          <RunActionBar detail={detail} onActionComplete={onRefresh} />
        </div>
        <p>{detail.goal}</p>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {Object.entries(resolveRepos(detail)).map(([alias, repo]) => (
            <span key={alias} data-mono title={repo.path}>
              {alias !== "default" && `${alias}: `}
              {repo.base_branch} → {repo.feature_branch}
            </span>
          ))}
          {times.map(
            ([label, value]) =>
              value && (
                <span key={label}>
                  {label} <time dateTime={value}>{formatTimestamp(value)}</time>
                </span>
              ),
          )}
        </div>
        {[...errors].map((error) => (
          <pre
            key={error}
            role="alert"
            className="max-h-40 overflow-auto rounded-md bg-destructive/10 p-2 text-xs whitespace-pre-wrap text-destructive"
          >
            {error}
          </pre>
        ))}
      </CardContent>
    </Card>
  );
}

function E2eGates({ gates }: { gates: E2eGatesState }) {
  if (gates.status === "pending" && gates.results.length === 0) return null;
  return (
    <section aria-label="E2E gates" className="flex flex-wrap items-center gap-2">
      <h2 className="text-xs font-semibold text-muted-foreground uppercase">E2E Gates</h2>
      <StatusBadge status={gates.status} />
      {gates.results.map((result) => (
        <Badge
          key={`${result.repo}:${result.command}`}
          variant={result.exit_code === 0 ? "outline" : "destructive"}
          className="max-w-md font-mono"
          title={result.output}
        >
          <span className="truncate">
            {result.repo && `${result.repo}: `}
            {result.command}
          </span>
          <span className={result.exit_code === 0 ? "text-emerald-300" : undefined}>
            exit {result.exit_code}
          </span>
        </Badge>
      ))}
    </section>
  );
}

interface PipelineProps {
  detail: UiRunDetail;
  logs: UiLogSummary[];
  subscribe: SubscribeEvents;
}

function Pipeline({ detail, logs, subscribe }: PipelineProps) {
  // Held as an ID so that the inspector always shows the latest fetched task.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const columns = buildWaveColumns(detail);
  const selectedTask = columns.flatMap((column) => column.tasks).find((t) => t.id === selectedId);
  const models = extractTaskModels(logs);
  const multiRepo = Object.keys(resolveRepos(detail)).length > 1;

  if (columns.length === 0) {
    return (
      <Card>
        <CardContent className="text-center text-muted-foreground">
          No tasks have been planned yet.
        </CardContent>
      </Card>
    );
  }

  return (
    <section aria-label="Task pipeline" className="flex items-start gap-2 overflow-x-auto p-1 pb-3">
      {columns.map((column) => (
        <Fragment key={column.waveIndex}>
          {column.waveIndex > 0 && (
            <ChevronRight aria-hidden className="mt-8 size-5 shrink-0 text-muted-foreground" />
          )}
          <div className="w-72 shrink-0 space-y-2">
            <h2 className="text-xs font-semibold text-muted-foreground uppercase">
              {column.label}
            </h2>
            {column.tasks.map((task) => (
              <TaskCard
                key={task.id}
                task={task}
                logs={logs.filter((log) => log.task === task.id)}
                model={models[task.id]}
                multiRepo={multiRepo}
                selected={selectedId === task.id}
                onSelect={(selected) => setSelectedId(selected.id)}
              />
            ))}
          </div>
        </Fragment>
      ))}
      <TaskInspectorDrawer
        runId={detail.id}
        task={selectedTask ?? null}
        onClose={() => setSelectedId(null)}
        subscribe={subscribe}
      />
    </section>
  );
}

interface RunControlRoomProps {
  runId: string;
  refreshKey: number;
  onRefresh: () => void;
  subscribe: SubscribeEvents;
}

export function RunControlRoom({ runId, refreshKey, onRefresh, subscribe }: RunControlRoomProps) {
  const [data, setData] = useState<{ detail: UiRunDetail; logs: UiLogSummary[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [liveKey, setLiveKey] = useState(0);

  // `log_appended` is left to the task inspector, so log lines never re-render the run or diff.
  useEffect(
    () =>
      subscribe((event) => {
        // A (re)connect also re-fetches, to catch up on changes the stream never sent.
        const updated =
          event.type === "run_updated" &&
          (event.data.run_id === runId || event.data.run.short_id === runId);
        if (updated || event.type === "connected") setLiveKey((key) => key + 1);
      }),
    [subscribe, runId],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: the two keys trigger a re-fetch.
  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      fetchRunDetail(runId, controller.signal),
      // Logs only add model and gate hints, so their failure must not hide the run.
      fetchRunLogs(runId, controller.signal)
        .then((res) => res.logs)
        .catch(() => []),
    ])
      .then(([detail, logs]) => {
        if (controller.signal.aborted) return;
        setData({ detail, logs });
        setError(null);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [runId, refreshKey, liveKey]);

  return (
    <div className="space-y-4">
      <Button variant="ghost" size="sm" asChild>
        <a href="#/">
          <ArrowLeft />
          All runs
        </a>
      </Button>
      {error !== null && (
        <Card role="alert" className="ring-destructive/40">
          <CardContent className="flex items-center justify-between gap-4">
            <span className="text-destructive">Failed to load run: {error}</span>
            <Button variant="outline" size="sm" onClick={onRefresh}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}
      {data ? (
        <>
          <RunHeader detail={data.detail} logs={data.logs} onRefresh={onRefresh} />
          <E2eGates gates={data.detail.state.e2e_gates} />
          <Tabs defaultValue="pipeline">
            <TabsList aria-label="Run view">
              <TabsTrigger value="pipeline">Pipeline</TabsTrigger>
              <TabsTrigger value="diff">Diff</TabsTrigger>
            </TabsList>
            <TabsContent value="pipeline">
              <Pipeline detail={data.detail} logs={data.logs} subscribe={subscribe} />
            </TabsContent>
            <TabsContent value="diff">
              <RunDiffView runId={runId} refreshKey={refreshKey} />
            </TabsContent>
          </Tabs>
        </>
      ) : (
        error === null && <p className="text-center text-muted-foreground">Loading run…</p>
      )}
    </div>
  );
}
