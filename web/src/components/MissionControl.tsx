import { useEffect, useState } from "react";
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
import type { UiRunSummary } from "@/lib/types";
import type { SubscribeEvents } from "@/lib/use-event-stream";

type Filter = "all" | RunGroupKey;

function RunRow({ run }: { run: UiRunSummary }) {
  const href = runRouteHash(run.id);
  const progress = formatTaskProgress(run.task_counts);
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
        <span className="line-clamp-2" title={run.goal}>
          {run.goal}
        </span>
      </TableCell>
      <TableCell>
        <div className="flex flex-col items-start gap-1">
          <StatusBadge status={run.display_status} />
          <Badge variant="secondary" title="Stage">
            {formatStatusLabel(run.stage)}
          </Badge>
        </div>
      </TableCell>
      <TableCell className="whitespace-normal">
        <div className="flex flex-wrap gap-1">
          {extractRepoBadges(run).map((repo) => (
            <Badge key={repo} variant="outline" className="font-mono">
              {repo}
            </Badge>
          ))}
        </div>
      </TableCell>
      <TableCell className="whitespace-normal">
        <div data-mono className="text-xs" title={`${progress.percent}% merged`}>
          {run.wave_count} {run.wave_count === 1 ? "wave" : "waves"} · {progress.completed}/
          {progress.total} tasks
        </div>
        <div className="mt-1 flex flex-wrap gap-1">
          {progress.active > 0 && <Badge variant="secondary">{progress.active} active</Badge>}
          {progress.blocked > 0 && <Badge variant="destructive">{progress.blocked} blocked</Badge>}
        </div>
      </TableCell>
      <TableCell className="text-xs text-muted-foreground">
        <div title="Started">
          <time dateTime={run.started_at}>{formatTimestamp(run.started_at)}</time>
        </div>
        <div title="Updated">
          <time dateTime={run.updated_at}>{formatTimestamp(run.updated_at)}</time>
        </div>
      </TableCell>
    </TableRow>
  );
}

function RunsTable({ runs }: { runs: UiRunSummary[] }) {
  return (
    <Card className="py-0">
      <Table className="min-w-5xl table-fixed">
        <TableHeader>
          <TableRow>
            <TableHead className="w-48">Run</TableHead>
            <TableHead>Goal</TableHead>
            <TableHead className="w-40">Status / Stage</TableHead>
            <TableHead className="w-36">Repos</TableHead>
            <TableHead className="w-44">Progress</TableHead>
            <TableHead className="w-44">Started / Updated</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {runs.map((run) => (
            <RunRow key={run.id} run={run} />
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return (
    <Card>
      <CardContent className="text-center text-muted-foreground">{children}</CardContent>
    </Card>
  );
}

function RunsList({ runs }: { runs: UiRunSummary[] }) {
  const [filter, setFilter] = useState<Filter>("all");
  const groups = groupRunsByStatus(runs);
  const sections = (filter === "all" ? RUN_GROUP_ORDER : [filter]).filter(
    (key) => groups[key].length > 0,
  );

  return (
    <Tabs value={filter} onValueChange={(value) => setFilter(value as Filter)}>
      <TabsList>
        {(["all", ...RUN_GROUP_ORDER] as const).map((key) => (
          <TabsTrigger key={key} value={key}>
            {key === "all" ? "All" : RUN_GROUP_LABELS[key]}
            <span data-mono className="text-xs text-muted-foreground">
              {key === "all" ? runs.length : groups[key].length}
            </span>
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={filter} className="space-y-4">
        {sections.map((key) => (
          <section key={key} className="space-y-2">
            <h2 className="text-xs font-semibold text-muted-foreground uppercase">
              {RUN_GROUP_LABELS[key]}
            </h2>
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

  return (
    <div className="space-y-4">
      {error !== null && (
        <Card role="alert" className="ring-destructive/40">
          <CardContent className="flex items-center justify-between gap-4">
            <span className="text-destructive">Failed to load runs: {error}</span>
            <Button variant="outline" size="sm" onClick={onRefresh}>
              Retry
            </Button>
          </CardContent>
        </Card>
      )}
      {runs ? <RunsList runs={runs} /> : error === null && <Notice>Loading runs…</Notice>}
    </div>
  );
}
