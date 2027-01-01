import { Loader2, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { buildPruneRequest, getErrorMessage } from "@/lib/actions-utils";
import { pruneRuns } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import type { PruneRunsResponse } from "@/lib/types";

type Preview = { result: PruneRunsResponse } | { error: string };

const ERROR_CLASSES =
  "rounded-md bg-destructive/10 p-2 text-xs wrap-anywhere whitespace-pre-wrap text-destructive";

export const AGE_LABEL_CLASSES =
  "flex flex-col items-stretch gap-1 sm:flex-row sm:items-center sm:gap-2";
export const AGE_INPUT_CLASSES =
  "h-8 rounded-lg border border-input bg-transparent px-2.5 text-base pointer-fine:text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-50 sm:flex-1";

function isNothingToPrune(result: PruneRunsResponse): boolean {
  const { runs, worktrees_count, branches_count } = result;
  return result.nothing_to_prune || runs.length + worktrees_count + branches_count === 0;
}

export function PreviewPanel({ preview }: { preview: Preview | null }) {
  if (!preview) {
    return (
      <p role="status" className="flex items-center gap-2 text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Previewing…
      </p>
    );
  }
  if ("error" in preview) {
    return (
      <p role="alert" className={ERROR_CLASSES}>
        {preview.error}
      </p>
    );
  }
  const { result } = preview;
  if (isNothingToPrune(result)) {
    return <p className="text-muted-foreground">Nothing to prune with the current options</p>;
  }
  return (
    <div className="space-y-2">
      <ul className="max-h-48 space-y-1 overflow-y-auto empty:hidden sm:max-h-60">
        {result.runs.map((run) => (
          <li key={run.run_dir} className="flex items-center gap-2 text-xs">
            <span className="shrink-0 font-mono font-semibold">{run.short_id}</span>
            <StatusBadge status={run.status} />
            <span className="min-w-0 flex-1 truncate font-mono" title={run.run_id}>
              {run.run_id}
            </span>
            <span className="shrink-0 text-muted-foreground">{formatBytes(run.bytes)}</span>
          </li>
        ))}
      </ul>
      <p data-mono className="text-xs text-muted-foreground">
        Runs: {result.runs.length} · Worktrees: {result.worktrees_count} · Branches:{" "}
        {result.branches_count} · Reclaims {result.summary.reclaimed_human}
      </p>
    </div>
  );
}

export function PruneRunsDialog({ onPruned }: { onPruned: (result: PruneRunsResponse) => void }) {
  const [open, setOpen] = useState(false);
  const [includeFailed, setIncludeFailed] = useState(false);
  const [olderThan, setOlderThan] = useState("");
  const [debouncedAge, setDebouncedAge] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [executing, setExecuting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const age = olderThan.trim();
  // While the debounce is pending, the preview on screen no longer matches the inputs.
  const current = age === debouncedAge ? preview : null;
  const canConfirm =
    !executing && current !== null && "result" in current && !isNothingToPrune(current.result);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedAge(age), 250);
    return () => clearTimeout(timer);
  }, [age]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const settle = (next: Preview) => {
      if (!controller.signal.aborted) setPreview(next);
    };
    setPreview(null);
    pruneRuns(buildPruneRequest(true, includeFailed, debouncedAge), controller.signal)
      .then((result) => settle({ result }))
      .catch((err: unknown) => settle({ error: getErrorMessage(err) }));
    return () => controller.abort();
  }, [open, includeFailed, debouncedAge]);

  const changeOpen = (next: boolean) => {
    if (executing) return;
    setPreview(null);
    setSubmitError(null);
    setOpen(next);
  };

  async function prune() {
    setExecuting(true);
    setSubmitError(null);
    try {
      const result = await pruneRuns(buildPruneRequest(false, includeFailed, olderThan));
      setOpen(false);
      onPruned(result);
    } catch (err) {
      setSubmitError(getErrorMessage(err));
    } finally {
      setExecuting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Trash2 />
          Prune
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg" showCloseButton={!executing}>
        <DialogHeader>
          <DialogTitle>Prune runs</DialogTitle>
          <DialogDescription>
            Permanently remove finished runs, along with their leftover worktrees and branches.
          </DialogDescription>
        </DialogHeader>
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={includeFailed}
            disabled={executing}
            onChange={(event) => {
              setIncludeFailed(event.target.checked);
              setSubmitError(null);
            }}
          />
          Include failed runs
        </label>
        <label className={AGE_LABEL_CLASSES}>
          Older than
          <input
            type="text"
            className={AGE_INPUT_CLASSES}
            placeholder="e.g. 7d, 24h"
            value={olderThan}
            disabled={executing}
            onChange={(event) => {
              setOlderThan(event.target.value);
              setSubmitError(null);
            }}
          />
        </label>
        <PreviewPanel preview={current} />
        {submitError !== null && (
          <p role="alert" className={ERROR_CLASSES}>
            {submitError}
          </p>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={executing}>
              Cancel
            </Button>
          </DialogClose>
          <Button variant="destructive" disabled={!canConfirm} onClick={prune}>
            {executing ? <Loader2 className="animate-spin" /> : <Trash2 />}
            Prune runs
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
