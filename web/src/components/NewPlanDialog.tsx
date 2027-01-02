import { Loader2, Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { RepoPicker } from "@/components/RepoPicker";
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
import {
  buildPlanRequest,
  getErrorMessage,
  THINKING_LEVELS,
  validatePlanPrompt,
  validatePlanRepo,
} from "@/lib/actions-utils";
import { type DiscoveredRepo, fetchRepos, fetchUiConfig, planRun } from "@/lib/api";
import { fallbackRecentRepos, getDefaultSelectedRepo } from "@/lib/repo-picker-utils";
import type { PlanRunResponse, SynthesisPhase, ThinkingLevel } from "@/lib/types";
import type { DiscussionSynthesisState } from "@/lib/use-discussion-synthesis";

export const FIELD_CLASSES =
  "w-full rounded-lg border border-input bg-transparent px-2.5 text-base pointer-fine:text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive disabled:opacity-50";

const SYNTHESIS_PHASE_LABELS: Record<SynthesisPhase, string> = {
  starting: "Starting...",
  thinking: "Thinking...",
  writing: "Drafting prompt...",
};

export function planDescription(autoApprove: boolean): string {
  return autoApprove
    ? "Describe a change to plan. Execution starts automatically once planning finishes."
    : "Describe a change to plan. The run waits for your approval before executing.";
}

export function AutoApproveField({
  checked,
  enabledGlobally,
  onChange,
}: {
  checked: boolean;
  enabledGlobally: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2">
      <input
        type="checkbox"
        className="size-4 accent-primary"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      Auto-approve plan
      {enabledGlobally && <span className="text-muted-foreground">(enabled globally)</span>}
    </label>
  );
}

export function AutoPrField({
  checked,
  enabledGlobally,
  onChange,
}: {
  checked: boolean;
  enabledGlobally: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div className="space-y-1">
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
        />
        Auto-create PRs
        {enabledGlobally && <span className="text-muted-foreground">(enabled globally)</span>}
      </label>
      <p className="text-xs text-muted-foreground">Applies to repos with valid remotes.</p>
    </div>
  );
}

/** The dialog's form; `children` are the fields between the repository picker and the footer. */
export function NewPlanForm({
  repos,
  reposLoading,
  repo,
  submitting,
  submitDisabled,
  onRepoChange,
  onSubmit,
  children,
}: {
  repos: readonly DiscoveredRepo[];
  reposLoading: boolean;
  repo: string;
  submitting: boolean;
  submitDisabled?: boolean;
  onRepoChange: (repo: string) => void;
  onSubmit: (event: React.FormEvent) => void;
  children?: React.ReactNode;
}) {
  const repoError = validatePlanRepo(repo);
  return (
    <form onSubmit={onSubmit}>
      <fieldset disabled={submitting} className="flex min-w-0 flex-col gap-4">
        <div className="space-y-1">
          <RepoPicker
            repos={repos}
            value={repo}
            loading={reposLoading}
            disabled={submitting}
            invalid={repoError !== null}
            onChange={onRepoChange}
          />
          {repoError !== null && <p className="text-xs text-destructive">{repoError}</p>}
        </div>
        {children}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">Cancel</Button>
          </DialogClose>
          <Button type="submit" disabled={submitting || submitDisabled || repoError !== null}>
            {submitting ? <Loader2 className="animate-spin" /> : <Plus />}
            Create plan
          </Button>
        </DialogFooter>
      </fieldset>
    </form>
  );
}

interface NewPlanDialogProps {
  recentRepos: string[];
  onCreated: (result: PlanRunResponse) => void;
  /** Controls the dialog when set; otherwise its trigger does. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** `initialPrompt` and `initialRepo` pre-fill the form each time the dialog opens. */
  initialPrompt?: string;
  initialRepo?: string;
  /** Links the created run to the discussion that it came from. */
  discussionId?: string;
  hideTrigger?: boolean;
  /** A prompt drafted from a discussion, streamed into the form. */
  synthesis?: DiscussionSynthesisState;
}

export function NewPlanDialog({
  recentRepos,
  onCreated,
  open,
  onOpenChange,
  initialPrompt,
  initialRepo,
  discussionId,
  hideTrigger,
  synthesis,
}: NewPlanDialogProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = open ?? internalOpen;
  const [repo, setRepo] = useState("");
  const [fetchedRepos, setFetchedRepos] = useState<DiscoveredRepo[] | null>(null);
  const [reposLoading, setReposLoading] = useState(false);
  const repoTouched = useRef(false);
  const [prompt, setPrompt] = useState("");
  const [base, setBase] = useState("");
  const [thinking, setThinking] = useState<ThinkingLevel | "">("");
  const [promptTouched, setPromptTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [globalAutoApprove, setGlobalAutoApprove] = useState(false);
  const [autoApproveOverride, setAutoApproveOverride] = useState<boolean>();
  const autoApprove = autoApproveOverride ?? globalAutoApprove;
  const [globalAutoPr, setGlobalAutoPr] = useState(false);
  const [autoPrOverride, setAutoPrOverride] = useState<boolean>();
  const autoPr = autoPrOverride ?? globalAutoPr;
  const streaming = Boolean(synthesis?.active);
  const promptError = promptTouched && !streaming ? validatePlanPrompt(prompt) : null;
  const lastSyncedSynthesisText = useRef<string | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the form is pre-filled once per opening, so later prop changes must not overwrite the user's edits.
  useEffect(() => {
    if (!isOpen) return;
    setRepo(initialRepo || getDefaultSelectedRepo(fallbackRecentRepos(recentRepos)));
    repoTouched.current = Boolean(initialRepo);
    if (initialPrompt !== undefined) setPrompt(initialPrompt);
    setAutoApproveOverride(undefined);
    setAutoPrOverride(undefined);
    setPromptTouched(false);
    setSubmitError(null);
    const controller = new AbortController();
    setGlobalAutoApprove(false);
    setGlobalAutoPr(false);
    fetchUiConfig(controller.signal).then(
      (config) => {
        setGlobalAutoApprove(config.auto_approve);
        setGlobalAutoPr(config.auto_pr);
      },
      () => {}, // The defaults only pre-fill the checkboxes, so a failure never blocks planning.
    );
    setFetchedRepos(null);
    setReposLoading(true);
    fetchRepos(controller.signal)
      .then(
        ({ repos }) => {
          if (controller.signal.aborted) return;
          setFetchedRepos(repos);
          if (!repoTouched.current) {
            setRepo((current) => current || getDefaultSelectedRepo(repos));
          }
        },
        () => {}, // The picker falls back to the recent repos.
      )
      .finally(() => {
        if (!controller.signal.aborted) setReposLoading(false);
      });
    return () => controller.abort();
  }, [isOpen]);

  // Copies the streamed draft into the prompt, including its final text once the stream ends. Later
  // renders leave the prompt alone, so edits made after that are kept.
  useEffect(() => {
    if (!isOpen) {
      lastSyncedSynthesisText.current = null;
      return;
    }
    const text = synthesis?.text;
    // A finished draft is only taken if this opening saw it streaming.
    if (text === undefined || (!synthesis?.active && lastSyncedSynthesisText.current === null)) {
      return;
    }
    if (text === lastSyncedSynthesisText.current) return;
    lastSyncedSynthesisText.current = text;
    setPrompt(text);
  }, [isOpen, synthesis?.active, synthesis?.text]);

  const setOpen = (next: boolean) => {
    setInternalOpen(next);
    onOpenChange?.(next);
  };

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (streaming) return;
    setPromptTouched(true);
    if (validatePlanPrompt(prompt)) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await planRun(
        buildPlanRequest({
          prompt,
          repo,
          base,
          thinking,
          autoApprove: autoApproveOverride,
          autoPr: autoPrOverride,
          discussionId,
        }),
      );
      setOpen(false);
      setPrompt("");
      setBase("");
      setThinking("");
      setAutoApproveOverride(undefined);
      setAutoPrOverride(undefined);
      onCreated(result);
    } catch (err) {
      setSubmitError(getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={isOpen} onOpenChange={(next) => !submitting && setOpen(next)}>
      {!hideTrigger && (
        <DialogTrigger asChild>
          <Button size="sm">
            <Plus />
            New Plan
          </Button>
        </DialogTrigger>
      )}
      <DialogContent
        className="sm:max-w-lg"
        showCloseButton={!submitting}
        onOpenAutoFocus={(event) => {
          // Avoid auto-focusing the repository input on open (which pops the mobile keyboard).
          event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          // An open repository list takes Escape first, leaving the dialog open.
          const target = event.target as Element;
          if (target.matches('[role="combobox"][aria-expanded="true"]')) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>New plan</DialogTitle>
          <DialogDescription>{planDescription(autoApprove)}</DialogDescription>
        </DialogHeader>
        <NewPlanForm
          repos={fetchedRepos ?? fallbackRecentRepos(recentRepos)}
          reposLoading={reposLoading}
          repo={repo}
          submitting={submitting}
          submitDisabled={streaming}
          onRepoChange={(path) => {
            repoTouched.current = true;
            setRepo(path);
          }}
          onSubmit={submit}
        >
          <div className="space-y-1">
            <label className="block space-y-1">
              <span>Prompt</span>
              <textarea
                className={`${FIELD_CLASSES} min-h-24 py-1.5 sm:min-h-28`}
                placeholder="What should be built or changed?"
                value={synthesis?.active ? synthesis.text : prompt}
                readOnly={streaming}
                aria-invalid={promptError !== null}
                onChange={(event) => setPrompt(event.target.value)}
                onBlur={() => setPromptTouched(true)}
              />
            </label>
            {promptError !== null && <p className="text-xs text-destructive">{promptError}</p>}
            {synthesis?.active && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="size-3 animate-spin" />
                <span className="flex-1">
                  {SYNTHESIS_PHASE_LABELS[synthesis.phase ?? "starting"]}
                </span>
                <Button type="button" variant="outline" size="xs" onClick={synthesis.stop}>
                  Stop
                </Button>
              </div>
            )}
            {!synthesis?.active && synthesis?.error && (
              <div
                role="alert"
                className="flex items-center gap-2 rounded-md bg-destructive/10 p-2 text-xs text-destructive"
              >
                <p className="min-w-0 flex-1 wrap-anywhere whitespace-pre-wrap">
                  {synthesis.error}
                </p>
                <Button type="button" variant="outline" size="xs" onClick={synthesis.retry}>
                  Retry
                </Button>
              </div>
            )}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="min-w-0 space-y-1">
              <span>Base branch (optional)</span>
              <input
                type="text"
                className={`${FIELD_CLASSES} h-8 font-mono`}
                placeholder="Current branch"
                value={base}
                onChange={(event) => setBase(event.target.value)}
              />
            </label>
            <label className="min-w-0 space-y-1">
              <span>Thinking level</span>
              <select
                className={`${FIELD_CLASSES} h-8`}
                value={thinking}
                onChange={(event) => setThinking(event.target.value as ThinkingLevel | "")}
              >
                <option value="">Default</option>
                {THINKING_LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <AutoApproveField
            checked={autoApprove}
            enabledGlobally={globalAutoApprove}
            onChange={setAutoApproveOverride}
          />
          <AutoPrField
            checked={autoPr}
            enabledGlobally={globalAutoPr}
            onChange={setAutoPrOverride}
          />
          {submitError !== null && (
            <p
              role="alert"
              className="rounded-md bg-destructive/10 p-2 text-xs wrap-anywhere whitespace-pre-wrap text-destructive"
            >
              {submitError}
            </p>
          )}
        </NewPlanForm>
      </DialogContent>
    </Dialog>
  );
}
