import { ArrowLeft, ChevronRight, MessagesSquare } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import { PrLinkBadge } from "@/components/PrBadge";
import { RunActionBar } from "@/components/RunActionBar";
import { RunDiffView } from "@/components/RunDiffView";
import { RunDiscussTab } from "@/components/RunDiscussTab";
import { StatusBadge } from "@/components/StatusBadge";
import { TaskCard } from "@/components/TaskCard";
import { TaskInspectorDrawer } from "@/components/TaskInspectorDrawer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  getAvailableRunActions,
  getErrorMessage,
  getPrMergeAvailability,
  isRunSyncing,
  type PrMergeAvailability,
  resolveRunPr,
} from "@/lib/actions-utils";
import { fetchE2eLog, fetchRunDetail, fetchRunLogs, fetchRunPrChecks } from "@/lib/api";
import { formatStatusLabel, formatTimestamp } from "@/lib/format";
import { discussionsRouteHash } from "@/lib/router";
import type {
  E2eGatesState,
  RepoE2eGatesState,
  ReposMap,
  RunPrChecksResponse,
  UiE2eLogDetail,
  UiLogSummary,
  UiRunDetail,
} from "@/lib/types";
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

const CHECKS_BADGE_CLASSES: Record<NonNullable<PrMergeAvailability["badgeTone"]>, string> = {
  pending: "border-amber-500/30 bg-amber-500/10 text-amber-300",
  failing: "border-red-500/30 bg-red-500/10 text-red-300",
  passed: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  unavailable: "border-slate-500/30 bg-slate-500/10 text-slate-300",
};

const PR_CHECKS_POLL_MS = 15_000;

/** Fetches a run's PR checks, again every 15s while they are pending. Returns the cleanup. */
export function watchPrChecks(
  runId: string,
  onResult: (result: RunPrChecksResponse) => void,
): () => void {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const load = async () => {
    const result = await fetchRunPrChecks(runId, controller.signal).catch(
      (err: unknown): RunPrChecksResponse => ({
        run_id: runId,
        mergeable: false,
        status: "unavailable",
        reason: getErrorMessage(err),
        repos: [],
      }),
    );
    if (controller.signal.aborted) return;
    onResult(result);
    if (result.status === "pending") timer = setTimeout(load, PR_CHECKS_POLL_MS);
  };
  load();
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}

interface RunHeaderProps {
  detail: UiRunDetail;
  logs: UiLogSummary[];
  onRefresh: () => void;
  prChecks?: RunPrChecksResponse | null;
  prChecksLoading?: boolean;
}

export function RunHeader({ detail, logs, onRefresh, prChecks, prChecksLoading }: RunHeaderProps) {
  const { state } = detail;
  const plannerModel = extractPlannerModel(logs);
  const pr = resolveRunPr(detail);
  const { mergePr } = getAvailableRunActions(detail.display_status, pr);
  const { badgeLabel, badgeTone, reason } = getPrMergeAvailability(prChecks, prChecksLoading);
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
          <span
            data-mono
            className="min-w-0 text-xs break-all text-muted-foreground sm:truncate"
            title={detail.id}
          >
            {detail.id}
          </span>
          <StatusBadge status={detail.display_status} />
          {isRunSyncing(detail) && (
            <Badge variant="outline" className="border-sky-500/30 bg-sky-500/10 text-sky-300">
              Syncing
            </Badge>
          )}
          <Badge variant="secondary" title="Stage">
            {formatStatusLabel(state.stage)}
          </Badge>
          {pr && <PrLinkBadge pr={pr} />}
          {state.discussion_id && (
            <Badge variant="outline" asChild>
              <a href={discussionsRouteHash(state.discussion_id)}>
                <MessagesSquare />
                Chat
              </a>
            </Badge>
          )}
          {mergePr && badgeLabel && badgeTone && (
            <Badge
              variant="outline"
              className={CHECKS_BADGE_CLASSES[badgeTone]}
              title={reason ?? undefined}
            >
              {badgeLabel}
            </Badge>
          )}
          {plannerModel && (
            <Badge variant="outline" className="max-w-full font-mono" title={plannerModel}>
              <span className="truncate">planner: {plannerModel}</span>
            </Badge>
          )}
          <RunActionBar
            detail={detail}
            onActionComplete={onRefresh}
            prChecks={prChecks}
            prChecksLoading={prChecksLoading}
          />
        </div>
        <p>{detail.goal}</p>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {Object.entries(resolveRepos(detail)).map(([alias, repo]) => (
            <span key={alias} data-mono className="min-w-0 break-all" title={repo.path}>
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

/** Healing progress and gate results of one repo, laid out by the wrapping flex row. */
function E2eRepoProgress({ repoKey, state }: { repoKey: string; state: RepoE2eGatesState }) {
  const { healing, verified_head } = state;
  const failed = state.status === "failed" || healing?.phase === "exhausted";
  const commits = [
    ["Fix", healing?.fix_commit],
    ["Verified", verified_head],
  ] as const;

  return (
    <>
      {healing && (
        <Badge variant="secondary">
          Healing: {formatStatusLabel(healing.phase)} · Attempts: {healing.attempts}
        </Badge>
      )}
      {commits.map(
        ([label, sha]) =>
          sha && (
            <span key={label} className="text-xs text-muted-foreground">
              {label} <code title={sha}>{sha.slice(0, 8)}</code>
            </span>
          ),
      )}
      {state.results.map((result, index) => (
        <Badge
          // biome-ignore lint/suspicious/noArrayIndexKey: commands may repeat; results never reorder.
          key={`${repoKey}:${index}:${result.command}`}
          variant={result.exit_code === 0 ? "outline" : "destructive"}
          className="max-w-full font-mono sm:max-w-md"
          title={result.output}
        >
          <span className="truncate">
            {result.repo && result.repo !== repoKey && `${result.repo}: `}
            {result.command}
          </span>
          <span className={result.exit_code === 0 ? "text-emerald-300" : undefined}>
            exit {result.exit_code}
          </span>
        </Badge>
      ))}
      {failed && healing?.last_error && (
        <p
          className="line-clamp-3 w-full text-xs whitespace-pre-wrap wrap-anywhere text-destructive"
          title={healing.last_error}
        >
          {healing.last_error}
        </p>
      )}
    </>
  );
}

interface E2eLogViewerProps {
  runId: string;
  logs: UiLogSummary[];
  /** Filenames recorded as a repo's `last_log`. */
  latest: Set<string | undefined>;
}

/** Read-only selector for E2E logs; the selected one is fetched once, on selection. */
function E2eLogViewer({ runId, logs, latest }: E2eLogViewerProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<UiE2eLogDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setLoaded(null);
    setError(null);
    if (selected === null) return;
    const controller = new AbortController();
    fetchE2eLog(runId, selected, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setLoaded(res.log);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(getErrorMessage(err));
      });
    return () => controller.abort();
  }, [runId, selected]);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1">
        {logs.map(({ filename }) => (
          <Button
            key={filename}
            variant={
              filename === selected ? "default" : latest.has(filename) ? "secondary" : "outline"
            }
            size="xs"
            className="max-w-full font-mono"
            aria-pressed={filename === selected}
            title={latest.has(filename) ? `Latest log: ${filename}` : filename}
            onClick={() => setSelected(filename === selected ? null : filename)}
          >
            <span className="truncate">{filename}</span>
            {latest.has(filename) && <span>· latest</span>}
          </Button>
        ))}
      </div>
      {selected !== null &&
        (error !== null ? (
          <p role="alert" className="text-xs text-destructive">
            Failed to load log: {error}
          </p>
        ) : (
          <pre className="max-h-80 overflow-auto rounded-md bg-black/40 p-2 text-xs whitespace-pre-wrap wrap-anywhere">
            {loaded?.filename === selected
              ? loaded.entries.map((entry) => entry.text).join("\n")
              : "Loading log…"}
          </pre>
        ))}
    </div>
  );
}

interface E2eGatesProps {
  gates: E2eGatesState;
  runId?: string;
  logs?: UiLogSummary[];
}

export function E2eGates({ gates, runId, logs = [] }: E2eGatesProps) {
  const e2eLogs = logs.filter((log) => log.scope === "e2e");
  if (gates.status === "pending" && gates.results.length === 0 && e2eLogs.length === 0) return null;
  const repos = Object.entries(gates.repos ?? {});
  const latest = new Set([gates.last_log, ...repos.map(([, repo]) => repo.last_log)]);

  return (
    <section aria-label="E2E gates" className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-xs font-semibold text-muted-foreground uppercase">E2E Gates</h2>
        <StatusBadge status={gates.status} />
        {repos.length === 0 && <E2eRepoProgress repoKey="default" state={gates} />}
      </div>
      {repos.map(([alias, repo]) => (
        <Card key={alias} size="sm">
          <CardContent className="flex flex-wrap items-center gap-2">
            <h3 data-mono className="min-w-0 text-xs font-semibold break-all">
              {alias}
            </h3>
            <StatusBadge status={repo.status} />
            <E2eRepoProgress repoKey={alias} state={repo} />
          </CardContent>
        </Card>
      ))}
      {runId !== undefined && e2eLogs.length > 0 && (
        <E2eLogViewer runId={runId} logs={e2eLogs} latest={latest} />
      )}
    </section>
  );
}

interface PipelineProps {
  detail: UiRunDetail;
  logs: UiLogSummary[];
  subscribe: SubscribeEvents;
}

export function Pipeline({ detail, logs, subscribe }: PipelineProps) {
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
    // Waves stack vertically on narrow panes and become snap-scrolling Kanban columns from `md`.
    <section
      aria-label="Task pipeline"
      className="flex flex-col gap-4 md:snap-x md:snap-mandatory md:scroll-px-1 md:flex-row md:items-start md:gap-2 md:overflow-x-auto md:p-1 md:pb-3"
    >
      {columns.map((column) => (
        <Fragment key={column.waveIndex}>
          {column.waveIndex > 0 && (
            <ChevronRight
              aria-hidden
              className="mt-8 hidden size-5 shrink-0 text-muted-foreground md:block"
            />
          )}
          <div className="w-full space-y-2 md:w-72 md:shrink-0 md:snap-start lg:w-80">
            <h2 className="text-xs font-semibold text-muted-foreground uppercase">
              {column.label} · {column.tasks.length}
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

  const pr = data && resolveRunPr(data.detail);
  const checkedPrUrl =
    pr && getAvailableRunActions(data.detail.display_status, pr).mergePr ? pr.url : null;
  // Keyed by PR URL: a re-fetch keeps the last result, but never one for another PR.
  const [checks, setChecks] = useState<{ url: string; result: RunPrChecksResponse } | null>(null);
  const prChecks = checks && checks.url === checkedPrUrl ? checks.result : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: the two keys trigger a re-fetch.
  useEffect(() => {
    if (checkedPrUrl === null) return;
    return watchPrChecks(runId, (result) => setChecks({ url: checkedPrUrl, result }));
  }, [runId, checkedPrUrl, refreshKey, liveKey]);

  return (
    <div className="space-y-4">
      <Button variant="ghost" size="sm" asChild>
        <a href="#/">
          <ArrowLeft />
          All tasks
        </a>
      </Button>
      {error !== null && (
        <Card role="alert" className="ring-destructive/40">
          <CardContent className="flex flex-wrap items-center justify-between gap-4">
            <span className="min-w-0 wrap-anywhere text-destructive">
              Failed to load run: {error}
            </span>
            <Button variant="outline" size="sm" onClick={onRefresh}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}
      {data ? (
        <>
          <RunHeader
            detail={data.detail}
            logs={data.logs}
            onRefresh={onRefresh}
            prChecks={prChecks}
            prChecksLoading={checkedPrUrl !== null && prChecks === null}
          />
          <E2eGates gates={data.detail.state.e2e_gates} runId={data.detail.id} logs={data.logs} />
          <Tabs defaultValue="pipeline">
            <TabsList aria-label="Run view">
              <TabsTrigger value="pipeline">Pipeline</TabsTrigger>
              <TabsTrigger value="diff">Diff</TabsTrigger>
              <TabsTrigger value="chat">Chat</TabsTrigger>
            </TabsList>
            <TabsContent value="pipeline">
              <Pipeline detail={data.detail} logs={data.logs} subscribe={subscribe} />
            </TabsContent>
            <TabsContent value="diff">
              <RunDiffView runId={runId} refreshKey={refreshKey} />
            </TabsContent>
            <TabsContent value="chat">
              <RunDiscussTab detail={data.detail} subscribe={subscribe} />
            </TabsContent>
          </Tabs>
        </>
      ) : (
        error === null && <p className="text-center text-muted-foreground">Loading run…</p>
      )}
    </div>
  );
}
