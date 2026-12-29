import { GitMerge, Loader2, type LucideIcon, OctagonX, Play, RefreshCw, XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { getAvailableRunActions, getErrorMessage } from "@/lib/actions-utils";
import { abortRun, approveRun, mergeRun, syncRunAction } from "@/lib/api";
import type { MergeRunResponse, SyncRunResponse, UiRunDetail } from "@/lib/types";

type RunAction = "approve" | "sync" | "merge" | "abort";

interface Feedback {
  variant: "success" | "error";
  message: string;
}

function syncFeedback({ ok, repos }: SyncRunResponse): Feedback {
  const lines = repos.map((repo) => {
    const details = [repo.error, repo.conflicted_files.join(", ")].filter(Boolean).join(" — ");
    return `${repo.alias}: ${repo.status}${details && ` (${details})`}`;
  });
  const title = ok ? "Sync finished" : "Sync finished with conflicts or failures";
  return { variant: ok ? "success" : "error", message: [title, ...lines].join("\n") };
}

function mergeFeedback({ merge_commit, repos, warnings }: MergeRunResponse): Feedback {
  const commits =
    repos.length > 1
      ? repos.map((repo) => `${repo.alias} ${repo.merge_commit.slice(0, 7)}`).join(", ")
      : merge_commit.slice(0, 7);
  return {
    variant: "success",
    message: [`Run merged — commit ${commits}`, ...warnings].join("\n"),
  };
}

function ActionIcon({ pending, icon: Icon }: { pending: boolean; icon: LucideIcon }) {
  return pending ? <Loader2 className="animate-spin" /> : <Icon />;
}

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  confirmLabel: string;
  confirmVariant?: "default" | "destructive";
  icon: LucideIcon;
  pending: boolean;
  error: string | null;
  onConfirm: () => void;
  children?: React.ReactNode;
}

/** Stays open while submitting and after a failure, so the server error can be read. */
function ConfirmDialog(props: ConfirmDialogProps) {
  const { pending, error } = props;
  return (
    <Dialog open={props.open} onOpenChange={(open) => !pending && props.onOpenChange(open)}>
      <DialogContent showCloseButton={!pending}>
        <DialogHeader>
          <DialogTitle>{props.title}</DialogTitle>
          <DialogDescription>{props.description}</DialogDescription>
        </DialogHeader>
        {props.children}
        {error !== null && (
          <p
            role="alert"
            className="rounded-md bg-destructive/10 p-2 text-xs wrap-anywhere whitespace-pre-wrap text-destructive"
          >
            {error}
          </p>
        )}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={pending}>
              Cancel
            </Button>
          </DialogClose>
          <Button variant={props.confirmVariant} disabled={pending} onClick={props.onConfirm}>
            <ActionIcon pending={pending} icon={props.icon} />
            {props.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface RunActionBarProps {
  detail: UiRunDetail;
  onActionComplete: () => void;
}

/** Renders into a wrapping flex row: buttons (own line on phones, else right), then feedback. */
export function RunActionBar({ detail, onActionComplete }: RunActionBarProps) {
  const [inFlightAction, setInFlightAction] = useState<RunAction | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [abortOpen, setAbortOpen] = useState(false);
  const [squash, setSquash] = useState(false);
  const [resolve, setResolve] = useState(false);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const actions = getAvailableRunActions(detail.display_status);
  const busy = inFlightAction !== null;
  const dialogError = feedback?.variant === "error" ? feedback.message : null;

  async function runAction(action: RunAction, submit: () => Promise<Feedback>) {
    setInFlightAction(action);
    setFeedback(null);
    try {
      setFeedback(await submit());
    } catch (err) {
      setFeedback({ variant: "error", message: getErrorMessage(err) });
    } finally {
      setInFlightAction(null);
      onActionComplete();
    }
  }

  const approve = () =>
    runAction("approve", async () => {
      await approveRun(detail.id);
      return { variant: "success", message: "Run approved — execution started" };
    });

  const sync = () => runAction("sync", async () => syncFeedback(await syncRunAction(detail.id)));

  const merge = () =>
    runAction("merge", async () => {
      const res = await mergeRun(detail.id, { squash, resolve });
      setMergeOpen(false);
      return mergeFeedback(res);
    });

  const abort = () =>
    runAction("abort", async () => {
      const res = await abortRun(detail.id);
      setAbortOpen(false);
      return { variant: "success", message: ["Run aborted", ...res.warnings].join("\n") };
    });

  // Clears earlier feedback so that a dialog only ever shows its own errors.
  const openDialog = (setOpen: (open: boolean) => void) => {
    setFeedback(null);
    setOpen(true);
  };

  return (
    <>
      <div className="flex w-full flex-wrap items-center gap-2 empty:hidden sm:ml-auto sm:w-auto">
        {actions.approve && (
          <Button disabled={busy} onClick={approve}>
            <ActionIcon pending={inFlightAction === "approve"} icon={Play} />
            Approve
          </Button>
        )}
        {actions.sync && (
          <Button variant="outline" disabled={busy} onClick={sync}>
            <ActionIcon pending={inFlightAction === "sync"} icon={RefreshCw} />
            Sync
          </Button>
        )}
        {actions.merge && (
          <Button disabled={busy} onClick={() => openDialog(setMergeOpen)}>
            <ActionIcon pending={inFlightAction === "merge"} icon={GitMerge} />
            Merge
          </Button>
        )}
        {actions.abort && (
          <Button variant="destructive" disabled={busy} onClick={() => openDialog(setAbortOpen)}>
            <ActionIcon pending={inFlightAction === "abort"} icon={OctagonX} />
            Abort
          </Button>
        )}
      </div>
      {feedback && (
        <div
          role={feedback.variant === "error" ? "alert" : "status"}
          className={`flex w-full items-start justify-between gap-2 rounded-md p-2 text-xs ${
            feedback.variant === "error"
              ? "bg-destructive/10 text-destructive"
              : "bg-emerald-500/10 text-emerald-300"
          }`}
        >
          <span className="max-h-40 overflow-auto wrap-anywhere whitespace-pre-wrap">
            {feedback.message}
          </span>
          <Button variant="ghost" size="icon-xs" onClick={() => setFeedback(null)}>
            <XIcon />
            <span className="sr-only">Dismiss</span>
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={mergeOpen}
        onOpenChange={setMergeOpen}
        title={`Merge run ${detail.short_id}`}
        description="Merge the run's feature branch into its base branch."
        confirmLabel="Merge"
        icon={GitMerge}
        pending={inFlightAction === "merge"}
        error={dialogError}
        onConfirm={merge}
      >
        <div className="space-y-2">
          {[
            { label: "Squash commits (--squash)", checked: squash, set: setSquash },
            {
              label: "Attempt automatic conflict resolution (--resolve)",
              checked: resolve,
              set: setResolve,
            },
          ].map(({ label, checked, set }) => (
            <label key={label} className="flex items-center gap-2">
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={checked}
                disabled={busy}
                onChange={(event) => set(event.target.checked)}
              />
              {label}
            </label>
          ))}
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={abortOpen}
        onOpenChange={setAbortOpen}
        title={`Abort run ${detail.short_id}?`}
        description="Aborting will stop the active run, clean up its worktrees, and mark the run state as aborted."
        confirmLabel="Abort run"
        confirmVariant="destructive"
        icon={OctagonX}
        pending={inFlightAction === "abort"}
        error={dialogError}
        onConfirm={abort}
      />
    </>
  );
}
