import { Badge } from "@/components/ui/badge";
import { formatStatusLabel } from "@/lib/format";
import type { E2eGateStatus, TaskStatus, UiDisplayStatus } from "@/lib/types";

const SLATE = "border-slate-500/30 bg-slate-500/10 text-slate-300";
const SKY = "border-sky-500/30 bg-sky-500/10 text-sky-300";
const AMBER = "border-amber-500/30 bg-amber-500/10 text-amber-300";
const EMERALD = "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
const VIOLET = "border-violet-500/30 bg-violet-500/10 text-violet-300";
const ORANGE = "border-orange-500/30 bg-orange-500/10 text-orange-300";
const RED = "border-red-500/30 bg-red-500/10 text-red-300";

type Status = UiDisplayStatus | TaskStatus | E2eGateStatus;

const STATUS_CLASSES: Record<Status, string> = {
  pending: SLATE,
  planning: SKY,
  running: SKY,
  verifying: SKY,
  investigating: ORANGE,
  reviewing: VIOLET,
  awaiting_approval: AMBER,
  completed: EMERALD,
  passed: EMERALD,
  merged: VIOLET,
  partial_failure: ORANGE,
  planning_failed: RED,
  failed: RED,
  blocked: RED,
  aborted: SLATE,
  skipped: SLATE,
};

export function StatusBadge({ status }: { status: Status }) {
  return (
    <Badge variant="outline" className={STATUS_CLASSES[status]}>
      {formatStatusLabel(status)}
    </Badge>
  );
}
