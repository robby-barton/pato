import { cn } from "cn";
import { TriangleAlert } from "lucide-react";
import { StatusBadge } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { formatStatusLabel } from "@/lib/format";
import type { UiLogSummary, UiTaskItem } from "@/lib/types";
import { summarizeGateIndicator, summarizeTaskReview } from "@/lib/waves-utils";

const PASS = "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
const FAIL = "border-red-500/30 bg-red-500/10 text-red-300";

const INDICATOR_CLASSES: Record<string, string> = {
  passed: PASS,
  approved: PASS,
  failed: FAIL,
  changes_requested: FAIL,
  running: "border-sky-500/30 bg-sky-500/10 text-sky-300",
};

function Indicator({ name, value, title }: { name: string; value: string; title?: string }) {
  if (value === "none") return null;
  return (
    <Badge variant="outline" className={INDICATOR_CLASSES[value]} title={title}>
      {name}: {formatStatusLabel(value)}
    </Badge>
  );
}

export function PreviewList({ heading, items = [] }: { heading: string; items?: string[] }) {
  if (items.length === 0) return null;
  return (
    <section className="mt-2">
      <h4 className="font-semibold">{heading}</h4>
      <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
        {items.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static list whose items may repeat.
          <li key={index}>{item}</li>
        ))}
      </ul>
    </section>
  );
}

interface TaskCardProps {
  task: UiTaskItem;
  /** This task's logs only. */
  logs: UiLogSummary[];
  model?: string;
  multiRepo: boolean;
  selected: boolean;
  onSelect: (task: UiTaskItem) => void;
}

export function TaskCard({ task, logs, model, multiRepo, selected, onSelect }: TaskCardProps) {
  const repo = task.repo ?? task.state?.repo ?? "default";
  const attempts = task.state?.attempts ?? 0;
  const review = summarizeTaskReview(task.state);
  const hasPreview = !!task.approach_and_constraints?.length || task.acceptance_criteria.length > 0;

  return (
    <Card
      size="sm"
      className={cn("cursor-pointer hover:ring-foreground/30", selected && "ring-2 ring-sky-400")}
      onClick={() => onSelect(task)}
    >
      <CardContent className="space-y-2">
        {/* Keyboard access: activating the button bubbles to the card's click handler. */}
        <button type="button" aria-pressed={selected} className="block w-full text-left">
          <span className="flex items-center justify-between gap-2">
            <span data-mono className="truncate font-semibold">
              {task.id}
            </span>
            <StatusBadge status={task.state?.status ?? "pending"} />
          </span>
          <span className="mt-1 block min-w-0 wrap-anywhere">{task.title}</span>
        </button>
        <div className="flex flex-wrap items-center gap-1">
          {(multiRepo || repo !== "default") && (
            <Badge variant="outline" className="font-mono">
              {repo}
            </Badge>
          )}
          <span data-mono className="text-xs text-muted-foreground">
            {attempts} {attempts === 1 ? "attempt" : "attempts"}
          </span>
          {model && (
            <Badge variant="secondary" className="max-w-full font-mono" title={model}>
              <span className="truncate">{model}</span>
            </Badge>
          )}
          <Indicator name="Gates" value={summarizeGateIndicator(task.state, logs)} />
          <Indicator
            name="Review"
            value={review.status}
            title={`${review.attempts} review(s), ${review.issueCount} open issue(s)`}
          />
          {task.state?.last_error != null && (
            <span
              className="flex items-center gap-1 text-xs text-destructive"
              title={task.state.last_error}
            >
              <TriangleAlert className="size-3" />
              Error
            </span>
          )}
        </div>
        {hasPreview && (
          // biome-ignore lint/a11y/useKeyWithClickEvents: only stops the card's click handler.
          <details className="text-xs wrap-anywhere" onClick={(event) => event.stopPropagation()}>
            <summary className="cursor-pointer py-1 text-muted-foreground select-none hover:text-foreground">
              Details
            </summary>
            <PreviewList heading="Approach & Constraints" items={task.approach_and_constraints} />
            <PreviewList heading="Acceptance Criteria" items={task.acceptance_criteria} />
          </details>
        )}
      </CardContent>
    </Card>
  );
}
