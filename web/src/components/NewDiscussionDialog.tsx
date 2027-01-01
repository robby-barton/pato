import { Loader2, MessageSquarePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { FIELD_CLASSES } from "@/components/NewPlanDialog";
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
import { getErrorMessage, validatePlanRepo } from "@/lib/actions-utils";
import { createDiscussion, type DiscoveredRepo, fetchRepos } from "@/lib/api";
import { fallbackRecentRepos, getDefaultSelectedRepo } from "@/lib/repo-picker-utils";
import type { CreateDiscussionRequest, Discussion } from "@/lib/types";

export function buildDiscussionRequest(input: {
  repo: string;
  title: string;
  prompt: string;
}): CreateDiscussionRequest {
  return {
    scope: "repo",
    repoPath: input.repo.trim(),
    title: input.title.trim() || undefined,
    initialMessage: input.prompt.trim(),
  };
}

export function NewDiscussionForm({
  repos,
  reposLoading,
  repo,
  title,
  prompt,
  submitting,
  submitError,
  onRepoChange,
  onTitleChange,
  onPromptChange,
  onSubmit,
}: {
  repos: readonly DiscoveredRepo[];
  reposLoading: boolean;
  repo: string;
  title: string;
  prompt: string;
  submitting: boolean;
  submitError: string | null;
  onRepoChange: (repo: string) => void;
  onTitleChange: (title: string) => void;
  onPromptChange: (prompt: string) => void;
  onSubmit: (event: React.FormEvent) => void;
}) {
  const [promptTouched, setPromptTouched] = useState(false);
  const repoError = validatePlanRepo(repo);
  const promptBlank = !prompt.trim();
  const showPromptError = promptTouched && promptBlank;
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
        <label className="block space-y-1">
          <span>Title (optional)</span>
          <input
            type="text"
            className={`${FIELD_CLASSES} h-8`}
            value={title}
            onChange={(event) => onTitleChange(event.target.value)}
          />
        </label>
        <div className="space-y-1">
          <label className="block space-y-1">
            <span>Initial prompt</span>
            <textarea
              className={`${FIELD_CLASSES} min-h-24 py-1.5 sm:min-h-28`}
              placeholder="What do you want to discuss?"
              required
              value={prompt}
              aria-invalid={showPromptError}
              onChange={(event) => onPromptChange(event.target.value)}
              onBlur={() => setPromptTouched(true)}
            />
          </label>
          {showPromptError && (
            <p className="text-xs text-destructive">Enter a prompt to start the discussion.</p>
          )}
        </div>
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
          <Button type="submit" disabled={submitting || repoError !== null || promptBlank}>
            {submitting ? <Loader2 className="animate-spin" /> : <MessageSquarePlus />}
            Start discussion
          </Button>
        </DialogFooter>
      </fieldset>
    </form>
  );
}

interface NewDiscussionDialogProps {
  recentRepos: string[];
  onCreated: (discussion: Discussion) => void;
}

export function NewDiscussionDialog({ recentRepos, onCreated }: NewDiscussionDialogProps) {
  const [open, setOpen] = useState(false);
  const [repo, setRepo] = useState("");
  const [fetchedRepos, setFetchedRepos] = useState<DiscoveredRepo[] | null>(null);
  const [reposLoading, setReposLoading] = useState(false);
  const repoTouched = useRef(false);
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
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
  }, [open]);

  const changeOpen = (next: boolean) => {
    if (submitting) return;
    if (next) {
      setRepo(getDefaultSelectedRepo(fallbackRecentRepos(recentRepos)));
      repoTouched.current = false;
    }
    setSubmitError(null);
    setOpen(next);
  };

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (validatePlanRepo(repo) || !prompt.trim()) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const discussion = await createDiscussion(buildDiscussionRequest({ repo, title, prompt }));
      setOpen(false);
      setTitle("");
      setPrompt("");
      onCreated(discussion);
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
          <MessageSquarePlus />
          New Discussion
        </Button>
      </DialogTrigger>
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
          <DialogTitle>New discussion</DialogTitle>
          <DialogDescription>Brainstorm about a repository before planning.</DialogDescription>
        </DialogHeader>
        <NewDiscussionForm
          repos={fetchedRepos ?? fallbackRecentRepos(recentRepos)}
          reposLoading={reposLoading}
          repo={repo}
          title={title}
          prompt={prompt}
          submitting={submitting}
          submitError={submitError}
          onRepoChange={(path) => {
            repoTouched.current = true;
            setRepo(path);
          }}
          onTitleChange={setTitle}
          onPromptChange={setPrompt}
          onSubmit={submit}
        />
      </DialogContent>
    </Dialog>
  );
}
