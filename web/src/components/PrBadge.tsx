import { GitPullRequest } from "lucide-react";
import type { MouseEventHandler } from "react";
import { Badge } from "@/components/ui/badge";
import { formatStatusLabel } from "@/lib/format";
import type { PrMetadata, PrState } from "@/lib/types";

const PR_STATE_CLASSES: Record<PrState, string> = {
  open: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
  draft: "border-slate-500/30 bg-slate-500/10 text-slate-300",
  merged: "border-violet-500/30 bg-violet-500/10 text-violet-300",
  closed: "border-red-500/30 bg-red-500/10 text-red-300",
};

const PR_BADGE_CLASSES = "inline-flex items-center gap-1 text-xs whitespace-nowrap";

function PrLabel({ pr }: { pr: PrMetadata }) {
  return (
    <>
      <GitPullRequest aria-hidden className="size-3.5 shrink-0" />
      <span className="font-mono">{`PR #${pr.number}`}</span>
      <Badge variant="outline" className={PR_STATE_CLASSES[pr.state]}>
        {formatStatusLabel(pr.state)}
      </Badge>
    </>
  );
}

interface PrLinkBadgeProps {
  pr: PrMetadata;
  onClick?: MouseEventHandler<HTMLAnchorElement>;
}

export function PrLinkBadge({ pr, onClick }: PrLinkBadgeProps) {
  return (
    <a
      href={pr.url}
      target="_blank"
      rel="noopener noreferrer"
      onClick={onClick}
      className={`${PR_BADGE_CLASSES} rounded-md outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50`}
    >
      <PrLabel pr={pr} />
    </a>
  );
}

/** Non-interactive, for use inside an element that is already a link. */
export function PrSummaryBadge({ pr }: { pr: PrMetadata }) {
  return (
    <span className={PR_BADGE_CLASSES}>
      <PrLabel pr={pr} />
    </span>
  );
}
