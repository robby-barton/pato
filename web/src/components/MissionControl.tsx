import { XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { NewPlanDialog } from "@/components/NewPlanDialog";
import { PrLinkBadge, PrSummaryBadge } from "@/components/PrBadge";
import { PruneRunsDialog } from "@/components/PruneRunsDialog";
import { StatusBadge } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { extractRecentRepoPaths } from "@/lib/actions-utils";
import { fetchRuns } from "@/lib/api";
import { mergeRunSummary } from "@/lib/events-utils";
import { formatStatusLabel, formatTimestamp } from "@/lib/format";
import { runRouteHash } from "@/lib/router";
import {
  extractRepoBadges,
  formatTaskProgress,
  groupRunsByStatus,
  RUN_GROUP_LABELS,
  RUN_GROUP_ORDER,
  type RunGroupKey,
} from "@/lib/runs-utils";
import type { PlanRunResponse, PruneRunsResponse, UiRunSummary } from "@/lib/types";
import type { SubscribeEvents } from "@/lib/use-event-stream";

type Filter = "all" | RunGroupKey;

function StatusStageBadges({ run }: { run: UiRunSummary }) {
  return (
    <>
      <StatusBadge status={run.display_status} />
      {run.sync_status === "running" && (
        <Badge variant="outline" className="border-sky-500/30 bg-sky-500/10 text-sky-300">
          Syncing
        </Badge>
      )}
      <Badge variant="secondary" title="Stage">
        {formatStatusLabel(run.stage)}
      </Badge>
    </>
  );
}

function RepoBadges({ run }: { run: UiRunSummary }) {
  return (
    <div className="flex flex-wrap gap-1">
      {extractRepoBadges(run).map((repo) => (
        <Badge key={repo} variant="outline" className="max-w-full font-mono" title={repo}>
          <span className="truncate">{repo}</span>
        </Badge>
      ))}
    </div>
  );
}

function TaskProgress({ run }: { run: UiRunSummary }) {
  const progress = formatTaskProgress(run.task_counts);
  return (
    <div>
      <div data-mono className="text-xs" title={`${progress.percent}% merged`}>
        {run.wave_count} {run.wave_count === 1 ? "wave" : "waves"} · {progress.completed}/
        {progress.total} tasks
      </div>
      <div className="mt-1 flex flex-wrap gap-1 empty:hidden">
        {progress.active > 0 && <Badge variant="secondary">{progress.active} active</Badge>}
        {progress.blocked > 0 && <Badge variant="destructive">{progress.blocked} blocked</Badge>}
      </div>
    </div>
  );
}

function Timestamp({ value }: { value: string }) {
  return <time dateTime={value}>{formatTimestamp(value)}</time>;
}

/** The whole card is one link, so middle- and modified clicks behave natively. */
export function RunCard({ run }: { run: UiRunSummary }) {
  return (
    <a
      href={runRouteHash(run.id)}
      className="block rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <Card size="sm" className="transition-colors hover:bg-muted/50">
        <CardContent className="space-y-2">
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-auto font-mono font-semibold">{run.short_id}</span>
            <StatusStageBadges run={run} />
            {run.pr && <PrSummaryBadge pr={run.pr} />}
          </div>
          <p className="line-clamp-2 wrap-anywhere" title={run.goal}>
            {run.goal}
          </p>
          <div className="truncate font-mono text-xs text-muted-foreground" title={run.id}>
            {run.id}
          </div>
          <TaskProgress run={run} />
          <RepoBadges run={run} />
          <div className="flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
            <span>
              Started <Timestamp value={run.started_at} />
            </span>
            <span>
              Updated <Timestamp value={run.updated_at} />
            </span>
          </div>
        </CardContent>
      </Card>
    </a>
  );
}

function RunRow({ run }: { run: UiRunSummary }) {
  const href = runRouteHash(run.id);
  return (
    <TableRow
      className="cursor-pointer"
      onClick={() => {
        window.location.hash = href;
      }}
    >
      <TableCell>
        <a href={href} title={run.id} className="block font-mono hover:underline">
          <span className="font-semibold">{run.short_id}</span>
          <span className="block truncate text-xs text-muted-foreground">{run.id}</span>
        </a>
      </TableCell>
      <TableCell className="whitespace-normal">
        <span className="line-clamp-2 wrap-anywhere" title={run.goal}>
          {run.goal}
        </span>
      </TableCell>
      <TableCell>
        <div className="flex flex-col items-start gap-1">
          <StatusStageBadges run={run} />
          {/* The row navigates on click, which must not also happen when following the PR. */}
          {run.pr && <PrLinkBadge pr={run.pr} onClick={(event) => event.stopPropagation()} />}
        </div>
      </TableCell>
      <TableCell className="whitespace-normal">
        <RepoBadges run={run} />
      </TableCell>
      <TableCell className="whitespace-normal">
        <TaskProgress run={run} />
      </TableCell>
      <TableCell className="whitespace-normal text-xs text-muted-foreground">
        <div title="Started">
          <Timestamp value={run.started_at} />
        </div>
        <div title="Updated">
          <Timestamp value={run.updated_at} />
        </div>
      </TableCell>
    </TableRow>
  );
}

/** Desktop only; narrower viewports get the `RunCard` list. */
function RunsTable({ runs }: { runs: UiRunSummary[] }) {
  return (
    <div className="hidden lg:block">
      <Card className="py-0">
        <Table className="w-full table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead className="w-40 xl:w-48">Run</TableHead>
              <TableHead>Goal</TableHead>
              <TableHead className="w-36 xl:w-40">Status / Stage</TableHead>
              <TableHead className="w-28 xl:w-36">Repos</TableHead>
              <TableHead className="w-36 xl:w-44">Progress</TableHead>
              <TableHead className="w-36 xl:w-44">Started / Updated</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {runs.map((run) => (
              <RunRow key={run.id} run={run} />
            ))}
          </TableBody>
        </Table>
      </Card>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <Card>
      <CardContent className="text-center text-muted-foreground">{children}</CardContent>
    </Card>
  );
}

interface RunsListProps {
  runs: UiRunSummary[];
  onPruned: (result: PruneRunsResponse) => void;
  onPlanCreated: (result: PlanRunResponse) => void;
}

export function RunsList({ runs, onPruned, onPlanCreated }: RunsListProps) {
  const [filter, setFilter] = useState<Filter>("all");
  const groups = groupRunsByStatus(runs);
  const recentRepos = extractRecentRepoPaths(runs);
  const sections = (filter === "all" ? RUN_GROUP_ORDER : [filter]).filter(
    (key) => groups[key].length > 0,
  );

  return (
    <Tabs value={filter} onValueChange={(value) => setFilter(value as Filter)}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* `overflow-y-hidden`: the triggers' underline pseudo-element would add a y-scroll. */}
        <div className="max-w-full overflow-x-auto overflow-y-hidden">
          <TabsList className="w-max">
            {(["all", ...RUN_GROUP_ORDER] as const).map((key) => (
              <TabsTrigger key={key} value={key}>
                {key === "all" ? "All" : RUN_GROUP_LABELS[key]}
                <span data-mono className="text-xs text-muted-foreground">
                  {key === "all" ? runs.length : groups[key].length}
                </span>
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <NewPlanDialog recentRepos={recentRepos} onCreated={onPlanCreated} />
          <PruneRunsDialog onPruned={onPruned} />
        </div>
      </div>
      <TabsContent value={filter} className="space-y-4">
        {sections.map((key) => (
          <section key={key} className="space-y-2">
            <h2 className="text-xs font-semibold text-muted-foreground uppercase">
              {RUN_GROUP_LABELS[key]}
            </h2>
            <div className="flex flex-col gap-2.5 lg:hidden">
              {groups[key].map((run) => (
                <RunCard key={run.id} run={run} />
              ))}
            </div>
            <RunsTable runs={groups[key]} />
          </section>
        ))}
        {sections.length === 0 && (
          <Notice>
            {filter === "all" ? (
              <>
                No runs yet. Start one with <code>pato plan</code>.
              </>
            ) : (
              `No runs in ${RUN_GROUP_LABELS[filter]}.`
            )}
          </Notice>
        )}
      </TabsContent>
    </Tabs>
  );
}

interface MissionControlProps {
  refreshKey: number;
  onRefresh: () => void;
  subscribe: SubscribeEvents;
}

export function MissionControl({ refreshKey, onRefresh, subscribe }: MissionControlProps) {
  const [runs, setRuns] = useState<UiRunSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [liveKey, setLiveKey] = useState(0);
  const [pruned, setPruned] = useState<PruneRunsResponse | null>(null);

  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "run_updated") {
          setRuns((current) => current && mergeRunSummary(current, event.data.run));
        } else if (event.type === "runs_changed" || event.type === "connected") {
          // A (re)connect also re-fetches, to catch up on changes the stream never sent.
          setLiveKey((key) => key + 1);
        }
      }),
    [subscribe],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: the two keys trigger a re-fetch.
  useEffect(() => {
    const controller = new AbortController();
    fetchRuns(controller.signal)
      .then((data) => {
        setRuns(data.runs);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err));
      });
    return () => controller.abort();
  }, [refreshKey, liveKey]);

  const handlePruned = (result: PruneRunsResponse) => {
    setPruned(result);
    onRefresh();
  };

  const handlePlanCreated = (result: PlanRunResponse) => {
    if (result.run_id) window.location.hash = runRouteHash(result.run_id);
    else onRefresh();
  };

  return (
    <div className="space-y-4">
      {pruned && (
        <div
          role="status"
          className="flex items-start justify-between gap-2 rounded-md bg-emerald-500/10 p-2 text-xs text-emerald-300"
        >
          <span className="max-h-40 min-w-0 overflow-auto wrap-anywhere whitespace-pre-wrap">
            {[
              `Pruned ${pruned.summary.runs_pruned} run(s), reclaimed ${pruned.summary.reclaimed_human}.`,
              ...pruned.warnings,
            ].join("\n")}
          </span>
          <Button variant="ghost" size="icon-xs" onClick={() => setPruned(null)}>
            <XIcon />
            <span className="sr-only">Dismiss</span>
          </Button>
        </div>
      )}
      {error !== null && (
        <Card role="alert" className="ring-destructive/40">
          <CardContent className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 wrap-anywhere text-destructive">
              Failed to load runs: {error}
            </span>
            <Button variant="outline" size="sm" onClick={onRefresh}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}
      {runs ? (
        <RunsList runs={runs} onPruned={handlePruned} onPlanCreated={handlePlanCreated} />
      ) : (
        error === null && <Notice>Loading runs…</Notice>
      )}
    </div>
  );
}
