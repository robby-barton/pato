import {
  GitMerge,
  GitPullRequest,
  Loader2,
  type LucideIcon,
  OctagonX,
  Play,
  RefreshCw,
  XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { FIELD_CLASSES } from "@/components/NewPlanDialog";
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
import {
  buildCreatePrRequest,
  buildMergePrRequest,
  getAvailableRunActions,
  getErrorMessage,
  getPrMergeAvailability,
  getSyncStateKey,
  isRunSyncing,
  type LocalActionFeedback,
  PR_MERGE_METHODS,
  resolveActionBarFeedback,
  resolveRunPr,
} from "@/lib/actions-utils";
import {
  abortRun,
  approveRun,
  createRunPr,
  fetchRunPrCapabilities,
  mergeRun,
  mergeRunPr,
  syncRunAction,
} from "@/lib/api";
import type {
  CreateRunPrResponse,
  MergeRunPrResponse,
  MergeRunResponse,
  PrMergeMethod,
  RunPrChecksResponse,
  SyncRunResponse,
  UiRunDetail,
} from "@/lib/types";

type RunAction = "approve" | "sync" | "merge" | "abort" | "createPr" | "mergePr";

type Feedback = Pick<LocalActionFeedback, "variant" | "message">;

const BANNER_CLASSES = {
  info: "bg-sky-500/10 text-sky-300",
  success: "bg-emerald-500/10 text-emerald-300",
  error: "bg-destructive/10 text-destructive",
};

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

function createPrFeedback({ outcomes }: CreateRunPrResponse): Feedback {
  const lines = outcomes.map(({ alias, status, url }) => `${alias}: ${status} ${url}`);
  return { variant: "success", message: ["Pull request ready", ...lines].join("\n") };
}

function mergePrFeedback(res: MergeRunPrResponse): Feedback {
  const title = res.reconciled
    ? `PR #${res.pr.number} was already merged on GitHub — run reconciled`
    : `PR #${res.pr.number} merged`;
  return {
    variant: "success",
    message: [`${title} — commit ${res.merge_commit.slice(0, 7)}`, ...res.warnings].join("\n"),
  };
}

function ActionIcon({ pending, icon: Icon }: { pending: boolean; icon: LucideIcon }) {
  return pending ? <Loader2 className="animate-spin" /> : <Icon />;
}

interface CheckboxFieldProps {
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}

function CheckboxField({ label, checked, disabled, onChange }: CheckboxFieldProps) {
  return (
    <label className="flex items-center gap-2">
      <input
        type="checkbox"
        className="size-4 accent-primary"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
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
  confirmDisabled?: boolean;
  onOpenAutoFocus?: React.ComponentProps<typeof DialogContent>["onOpenAutoFocus"];
  children?: React.ReactNode;
}

/** Stays open while submitting and after a failure, so the server error can be read. */
export function ConfirmDialog(props: ConfirmDialogProps) {
  const { pending, error } = props;
  return (
    <Dialog open={props.open} onOpenChange={(open) => !pending && props.onOpenChange(open)}>
      <DialogContent showCloseButton={!pending} onOpenAutoFocus={props.onOpenAutoFocus}>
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
          <Button
            variant={props.confirmVariant}
            disabled={pending || props.confirmDisabled}
            onClick={props.onConfirm}
          >
            <ActionIcon pending={pending} icon={props.icon} />
            {props.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Focuses the dialog itself on open, instead of its first field. */
function focusDialogContent(event: Event) {
  event.preventDefault();
  const content = event.currentTarget as Partial<HTMLElement> | null;
  if (typeof content?.focus === "function") content.focus({ preventScroll: true });
}

/** Asks whether the Admin bypass may be offered; any failure means no. Returns the cleanup. */
export function loadPrCapabilities(
  runId: string,
  onResult: (canAdmin: boolean) => void,
): () => void {
  const controller = new AbortController();
  fetchRunPrCapabilities(runId, controller.signal)
    .then((res) => Boolean(res.canAdmin))
    .catch(() => false)
    .then((canAdmin) => {
      if (!controller.signal.aborted) onResult(canAdmin);
    });
  return () => controller.abort();
}

interface MergePrDialogProps
  extends Pick<
    ConfirmDialogProps,
    "open" | "onOpenChange" | "pending" | "error" | "onConfirm" | "confirmDisabled"
  > {
  shortId: string;
  disabled: boolean;
  method: PrMergeMethod;
  onMethodChange: (method: PrMergeMethod) => void;
  deleteBranch: boolean;
  onDeleteBranchChange: (deleteBranch: boolean) => void;
  canAdmin?: boolean;
  admin?: boolean;
  onAdminChange?: (admin: boolean) => void;
}

export function MergePrDialog(props: MergePrDialogProps) {
  return (
    <ConfirmDialog
      open={props.open}
      onOpenChange={props.onOpenChange}
      title={`Merge PR for run ${props.shortId}`}
      description="Merge the run's pull request on GitHub and clean up its worktrees."
      confirmLabel="Merge PR"
      icon={GitMerge}
      pending={props.pending}
      error={props.error}
      onConfirm={props.onConfirm}
      confirmDisabled={props.confirmDisabled}
      onOpenAutoFocus={focusDialogContent}
    >
      <label className="block space-y-1">
        <span>Merge strategy</span>
        <select
          className={`${FIELD_CLASSES} h-8`}
          value={props.method}
          disabled={props.disabled}
          onChange={(event) => props.onMethodChange(event.target.value as PrMergeMethod)}
        >
          {PR_MERGE_METHODS.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <CheckboxField
        label="Delete remote branch (--delete-branch)"
        checked={props.deleteBranch}
        disabled={props.disabled}
        onChange={props.onDeleteBranchChange}
      />
      {props.canAdmin === true && (
        <div className="space-y-1">
          <CheckboxField
            label="Admin bypass (--admin)"
            checked={props.admin ?? false}
            disabled={props.disabled}
            onChange={(admin) => props.onAdminChange?.(admin)}
          />
          <p className="text-xs text-muted-foreground">
            Bypass review rulesets once required CI checks pass.
          </p>
        </div>
      )}
    </ConfirmDialog>
  );
}

interface RunActionBarProps {
  detail: UiRunDetail;
  onActionComplete: () => void;
  prChecks?: RunPrChecksResponse | null;
  prChecksLoading?: boolean;
}

/** Renders into a wrapping flex row: buttons (own line on phones, else right), then feedback. */
export function RunActionBar({
  detail,
  onActionComplete,
  prChecks,
  prChecksLoading,
}: RunActionBarProps) {
  const [inFlightAction, setInFlightAction] = useState<RunAction | null>(null);
  const [mergeOpen, setMergeOpen] = useState(false);
  const [abortOpen, setAbortOpen] = useState(false);
  const [squash, setSquash] = useState(false);
  const [resolve, setResolve] = useState(false);
  const [createPrOpen, setCreatePrOpen] = useState(false);
  const [draft, setDraft] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [mergePrOpen, setMergePrOpen] = useState(false);
  const [method, setMethod] = useState<PrMergeMethod>("squash");
  const [deleteBranch, setDeleteBranch] = useState(true);
  const [admin, setAdmin] = useState(false);
  const [canAdmin, setCanAdmin] = useState(false);
  const [localFeedback, setLocalFeedback] = useState<LocalActionFeedback | null>(null);
  const [dismissedSyncKey, setDismissedSyncKey] = useState<string | null>(null);
  const actions = getAvailableRunActions(detail.display_status, resolveRunPr(detail));
  const syncRunning = isRunSyncing(detail);
  const syncPending = inFlightAction === "sync" || syncRunning;
  const busy = inFlightAction !== null || syncRunning;
  const mergeAvailability = getPrMergeAvailability(prChecks, prChecksLoading);
  // Sync failures belong to the banner, never to a dialog.
  const dialogError =
    localFeedback?.variant === "error" && localFeedback.syncKeyAtSubmit === undefined
      ? localFeedback.message
      : null;
  const banner = resolveActionBarFeedback({
    detail,
    inFlightAction,
    localFeedback,
    dismissedSyncKey,
  });

  useEffect(() => {
    setAdmin(false);
    setCanAdmin(false);
    if (mergePrOpen) return loadPrCapabilities(detail.id, setCanAdmin);
  }, [mergePrOpen, detail.id]);

  async function runAction(
    action: RunAction,
    submit: () => Promise<Feedback>,
    tag?: Pick<LocalActionFeedback, "syncKeyAtSubmit">,
  ) {
    setInFlightAction(action);
    setLocalFeedback(null);
    try {
      setLocalFeedback({ ...(await submit()), ...tag });
    } catch (err) {
      setLocalFeedback({ variant: "error", message: getErrorMessage(err), ...tag });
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

  const sync = () => {
    const syncKeyAtSubmit = getSyncStateKey(detail.state.sync);
    return runAction("sync", async () => syncFeedback(await syncRunAction(detail.id)), {
      syncKeyAtSubmit,
    });
  };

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

  const createPr = () =>
    runAction("createPr", async () => {
      const res = await createRunPr(detail.id, buildCreatePrRequest(draft, prTitle));
      setCreatePrOpen(false);
      return createPrFeedback(res);
    });

  const mergePr = () =>
    runAction("mergePr", async () => {
      const res = await mergeRunPr(detail.id, buildMergePrRequest(method, deleteBranch, admin));
      setMergePrOpen(false);
      return mergePrFeedback(res);
    });

  // Clears earlier feedback so that a dialog only ever shows its own errors.
  const openDialog = (setOpen: (open: boolean) => void) => {
    setLocalFeedback(null);
    setOpen(true);
  };

  const dismissBanner = () => {
    if (banner?.message === localFeedback?.message) setLocalFeedback(null);
    else setDismissedSyncKey(getSyncStateKey(detail.state.sync));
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
            <ActionIcon pending={syncPending} icon={RefreshCw} />
            {syncPending ? "Syncing…" : "Sync"}
          </Button>
        )}
        {actions.merge && (
          <Button disabled={busy} onClick={() => openDialog(setMergeOpen)}>
            <ActionIcon pending={inFlightAction === "merge"} icon={GitMerge} />
            Merge
          </Button>
        )}
        {actions.createPr && (
          <Button variant="outline" disabled={busy} onClick={() => openDialog(setCreatePrOpen)}>
            <ActionIcon pending={inFlightAction === "createPr"} icon={GitPullRequest} />
            Create PR
          </Button>
        )}
        {/* A disabled button keeps pointer events so that its reason shows on hover. */}
        {actions.mergePr && (
          <Button
            className="disabled:pointer-events-auto disabled:cursor-not-allowed"
            disabled={busy || !mergeAvailability.mergeable}
            title={mergeAvailability.reason ?? undefined}
            onClick={() => openDialog(setMergePrOpen)}
          >
            <ActionIcon pending={inFlightAction === "mergePr"} icon={GitMerge} />
            Merge PR
          </Button>
        )}
        {actions.abort && (
          <Button variant="destructive" disabled={busy} onClick={() => openDialog(setAbortOpen)}>
            <ActionIcon pending={inFlightAction === "abort"} icon={OctagonX} />
            Abort
          </Button>
        )}
      </div>
      {banner && (
        <div
          role={banner.variant === "error" ? "alert" : "status"}
          className={`flex w-full items-start gap-2 rounded-md p-2 text-xs ${BANNER_CLASSES[banner.variant]}`}
        >
          {banner.variant === "info" && (
            <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin" />
          )}
          <span className="mr-auto max-h-40 min-w-0 overflow-auto wrap-anywhere whitespace-pre-wrap">
            {banner.message}
          </span>
          {banner.dismissible && (
            <Button variant="ghost" size="icon-xs" onClick={dismissBanner}>
              <XIcon />
              <span className="sr-only">Dismiss</span>
            </Button>
          )}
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
            <CheckboxField
              key={label}
              label={label}
              checked={checked}
              disabled={busy}
              onChange={set}
            />
          ))}
        </div>
      </ConfirmDialog>
      <ConfirmDialog
        open={createPrOpen}
        onOpenChange={setCreatePrOpen}
        title={`Create PR for run ${detail.short_id}`}
        description="Push the run's feature branch and open a pull request on GitHub."
        confirmLabel="Create PR"
        icon={GitPullRequest}
        pending={inFlightAction === "createPr"}
        error={dialogError}
        onConfirm={createPr}
      >
        <CheckboxField
          label="Open as draft (--draft)"
          checked={draft}
          disabled={busy}
          onChange={setDraft}
        />
        <label className="block space-y-1">
          <span>Title (optional)</span>
          <input
            type="text"
            className={`${FIELD_CLASSES} h-8`}
            placeholder="Leave blank to generate one"
            value={prTitle}
            disabled={busy}
            onChange={(event) => setPrTitle(event.target.value)}
          />
        </label>
      </ConfirmDialog>
      <MergePrDialog
        open={mergePrOpen}
        onOpenChange={setMergePrOpen}
        shortId={detail.short_id}
        pending={inFlightAction === "mergePr"}
        disabled={busy}
        error={dialogError}
        onConfirm={mergePr}
        confirmDisabled={!mergeAvailability.mergeable}
        method={method}
        onMethodChange={setMethod}
        deleteBranch={deleteBranch}
        onDeleteBranchChange={setDeleteBranch}
        canAdmin={canAdmin}
        admin={admin}
        onAdminChange={setAdmin}
      />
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
