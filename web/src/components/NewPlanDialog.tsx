import { Loader2, Plus } from "lucide-react";
import { useEffect, useState } from "react";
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
} from "@/lib/actions-utils";
import { fetchUiConfig, planRun } from "@/lib/api";
import type { PlanRunResponse, ThinkingLevel } from "@/lib/types";

export const FIELD_CLASSES =
  "w-full rounded-lg border border-input bg-transparent px-2.5 text-base sm:text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive disabled:opacity-50";

const MAX_REPO_SUGGESTIONS = 5;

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

interface NewPlanDialogProps {
  recentRepos: string[];
  onCreated: (result: PlanRunResponse) => void;
}

export function NewPlanDialog({ recentRepos, onCreated }: NewPlanDialogProps) {
  const [open, setOpen] = useState(false);
  const [repo, setRepo] = useState("");
  const [prompt, setPrompt] = useState("");
  const [base, setBase] = useState("");
  const [thinking, setThinking] = useState<ThinkingLevel | "">("");
  const [promptTouched, setPromptTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [globalAutoApprove, setGlobalAutoApprove] = useState(false);
  const [autoApproveOverride, setAutoApproveOverride] = useState<boolean>();
  const autoApprove = autoApproveOverride ?? globalAutoApprove;
  const promptError = promptTouched ? validatePlanPrompt(prompt) : null;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setGlobalAutoApprove(false);
    fetchUiConfig(controller.signal).then(
      (config) => setGlobalAutoApprove(config.auto_approve),
      () => {}, // The default only pre-fills the checkbox, so a failure never blocks planning.
    );
    return () => controller.abort();
  }, [open]);

  const changeOpen = (next: boolean) => {
    if (submitting) return;
    if (next) {
      setRepo(recentRepos[0] ?? "");
      setAutoApproveOverride(undefined);
    }
    setPromptTouched(false);
    setSubmitError(null);
    setOpen(next);
  };

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setPromptTouched(true);
    if (validatePlanPrompt(prompt)) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await planRun(
        buildPlanRequest({ prompt, repo, base, thinking, autoApprove: autoApproveOverride }),
      );
      setOpen(false);
      setPrompt("");
      setBase("");
      setThinking("");
      setAutoApproveOverride(undefined);
      onCreated(result);
    } catch (err) {
      setSubmitError(getErrorMessage(err));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger asChild>
        <Button size="sm">
          <Plus />
          New Plan
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg" showCloseButton={!submitting}>
        <DialogHeader>
          <DialogTitle>New plan</DialogTitle>
          <DialogDescription>{planDescription(autoApprove)}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit}>
          <fieldset disabled={submitting} className="flex min-w-0 flex-col gap-4">
            <div className="space-y-1">
              <label className="block space-y-1">
                <span>Repository path</span>
                <input
                  type="text"
                  className={`${FIELD_CLASSES} h-8 font-mono`}
                  placeholder="Leave blank to use the server's directory"
                  value={repo}
                  onChange={(event) => setRepo(event.target.value)}
                />
              </label>
              <div className="flex flex-wrap gap-1 empty:hidden">
                {recentRepos.slice(0, MAX_REPO_SUGGESTIONS).map((path) => (
                  <Button
                    key={path}
                    type="button"
                    variant="outline"
                    size="xs"
                    className="max-w-full font-mono"
                    title={path}
                    onClick={() => setRepo(path)}
                  >
                    <span className="truncate">{path}</span>
                  </Button>
                ))}
              </div>
            </div>
            <div className="space-y-1">
              <label className="block space-y-1">
                <span>Prompt</span>
                <textarea
                  className={`${FIELD_CLASSES} min-h-24 py-1.5 sm:min-h-28`}
                  placeholder="What should be built or changed?"
                  value={prompt}
                  aria-invalid={promptError !== null}
                  onChange={(event) => setPrompt(event.target.value)}
                  onBlur={() => setPromptTouched(true)}
                />
              </label>
              {promptError !== null && <p className="text-xs text-destructive">{promptError}</p>}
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
            {submitError !== null && (
              <p
                role="alert"
                className="rounded-md bg-destructive/10 p-2 text-xs wrap-anywhere whitespace-pre-wrap text-destructive"
              >
                {submitError}
              </p>
            )}
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline">Cancel</Button>
              </DialogClose>
              <Button type="submit">
                {submitting ? <Loader2 className="animate-spin" /> : <Plus />}
                Create plan
              </Button>
            </DialogFooter>
          </fieldset>
        </form>
      </DialogContent>
    </Dialog>
  );
}
