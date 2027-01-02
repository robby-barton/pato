/** The run view's Discuss tab: run-scoped discussion threads and their plan handoffs. */
import { cn } from "cn";
import { ListPlus, Loader2, PencilLine, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { DiscussionChat, DiscussionComposer } from "@/components/DiscussionChat";
import { FIELD_CLASSES, NewPlanDialog } from "@/components/NewPlanDialog";
import { RevisePlanDialog } from "@/components/RevisePlanDialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getErrorMessage } from "@/lib/actions-utils";
import { createDiscussion, fetchDiscussions, synthesizeDiscussion } from "@/lib/api";
import { mergeDiscussionListItem } from "@/lib/discussions-utils";
import { runRouteHash } from "@/lib/router";
import type { Discussion, SynthesisTarget, UiRunDetail } from "@/lib/types";
import type { SubscribeEvents } from "@/lib/use-event-stream";

export const QUICK_START_PROMPTS = [
  "Why did the latest gate/review fail?",
  "Summarize what this run changed",
  "Draft follow-up tasks",
] as const;

/** Starts a thread from a quick-start chip or the composer. */
export function RunDiscussEmptyState({
  sending,
  failure,
  onSend,
}: {
  sending: boolean;
  /** The last failed start; its prompt goes back into the composer. */
  failure: { message: string; draft: string } | null;
  onSend: (content: string) => void;
}) {
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">Ask about this run to start a discussion.</p>
      <div className="flex flex-wrap gap-2">
        {QUICK_START_PROMPTS.map((prompt) => (
          <Button
            key={prompt}
            variant="outline"
            size="sm"
            className="h-auto max-w-full py-1 whitespace-normal"
            disabled={sending}
            onClick={() => onSend(prompt)}
          >
            {prompt}
          </Button>
        ))}
      </div>
      {sending && (
        <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" />
          Starting discussion…
        </p>
      )}
      {failure && (
        <p role="alert" className="text-xs wrap-anywhere text-destructive">
          Failed to start discussion: {failure.message}
        </p>
      )}
      {/* The composer clears itself on send, so a failure remounts it with the prompt. */}
      <DiscussionComposer
        key={failure?.draft}
        defaultValue={failure?.draft}
        disabled={sending}
        onSend={onSend}
      />
    </div>
  );
}

/** Thread switcher, handoff actions, and spawned runs; without `active`, a new thread is open. */
export function RunDiscussToolbar({
  discussions,
  active,
  revisable,
  synthesizing,
  error,
  onSelect,
  onNew,
  onHandoff,
}: {
  discussions: readonly Discussion[];
  active?: Discussion;
  /** Whether `pato replan` accepts the run. */
  revisable: boolean;
  synthesizing: SynthesisTarget | null;
  error: string | null;
  onSelect: (id: string) => void;
  onNew: () => void;
  onHandoff: (target: SynthesisTarget) => void;
}) {
  const blocked =
    synthesizing !== null || active?.status === "running" || active?.messages.length === 0;
  const handoffButton = (target: SynthesisTarget, Icon: typeof ListPlus, label: string) => (
    <Button variant="outline" size="sm" disabled={blocked} onClick={() => onHandoff(target)}>
      {synthesizing === target ? <Loader2 className="animate-spin" /> : <Icon />}
      {label}
    </Button>
  );
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {(discussions.length > 1 || !active) && (
          <select
            aria-label="Thread"
            className={`${FIELD_CLASSES} h-8 min-w-0 flex-1 sm:max-w-xs`}
            value={active?.id ?? ""}
            onChange={(event) => onSelect(event.target.value)}
          >
            {!active && (
              <option value="" disabled>
                New thread
              </option>
            )}
            {discussions.map(({ id, title }) => (
              <option key={id} value={id}>
                {title}
              </option>
            ))}
          </select>
        )}
        {active && (
          <>
            <Button variant="ghost" size="sm" onClick={onNew}>
              <Plus />
              New thread
            </Button>
            {revisable && handoffButton("revise", PencilLine, "Send to Revise Plan")}
            {handoffButton("plan", ListPlus, "Create Follow-up Plan")}
          </>
        )}
      </div>
      {active && active.spawnedRunIds.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
          Spawned Runs
          {active.spawnedRunIds.map((runId) => (
            <Badge key={runId} variant="outline" className="max-w-full font-mono" asChild>
              <a href={runRouteHash(runId)} title={runId}>
                <span className="truncate">{runId}</span>
              </a>
            </Badge>
          ))}
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs wrap-anywhere text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

interface RunDiscussTabProps {
  detail: UiRunDetail;
  subscribe: SubscribeEvents;
}

export function RunDiscussTab({ detail, subscribe }: RunDiscussTabProps) {
  const runId = detail.id;
  const [discussions, setDiscussions] = useState<Discussion[] | null>(null);
  /** `null` is a new thread; `undefined` waits for the first load to pick the latest one. */
  const [selectedId, setSelectedId] = useState<string | null>();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadKey, setLoadKey] = useState(0);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ message: string; draft: string } | null>(null);
  const [synthesizing, setSynthesizing] = useState<SynthesisTarget | null>(null);
  const [handoffError, setHandoffError] = useState<string | null>(null);
  const [revision, setRevision] = useState<string | null>(null);
  const [followUp, setFollowUp] = useState<{
    prompt: string;
    repoPath: string | undefined;
    discussionId: string;
  } | null>(null);

  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "connected") setLoadKey((key) => key + 1);
        else if (event.type === "discussion.updated" && event.data.runId === runId) {
          setDiscussions((list) => list && mergeDiscussionListItem(list, event.data.discussion));
        }
      }),
    [subscribe, runId],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `loadKey` triggers a re-fetch.
  useEffect(() => {
    const controller = new AbortController();
    fetchDiscussions({ scope: "run", runId }, controller.signal).then(
      ({ discussions }) => {
        if (controller.signal.aborted) return;
        setDiscussions(discussions);
        setSelectedId((current) =>
          current === undefined ? (discussions[0]?.id ?? null) : current,
        );
        setLoadError(null);
      },
      (err: unknown) => {
        if (!controller.signal.aborted) setLoadError(getErrorMessage(err));
      },
    );
    return () => controller.abort();
  }, [runId, loadKey]);

  if (discussions === null) {
    if (loadError === null) return <p className="text-muted-foreground">Loading discussions…</p>;
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
        <span className="min-w-0 wrap-anywhere">Failed to load discussions: {loadError}</span>
        <Button variant="outline" size="sm" onClick={() => setLoadKey((key) => key + 1)}>
          Retry
        </Button>
      </div>
    );
  }

  const active = discussions.find((discussion) => discussion.id === selectedId);

  const select = (id: string | null) => {
    setSelectedId(id);
    setFailure(null);
    setHandoffError(null);
  };

  const start = async (initialMessage: string) => {
    setSending(true);
    setFailure(null);
    try {
      const created = await createDiscussion({ scope: "run", runId, initialMessage });
      setDiscussions((list) => mergeDiscussionListItem(list ?? [], created));
      select(created.id);
    } catch (err) {
      setFailure({ message: getErrorMessage(err), draft: initialMessage });
    } finally {
      setSending(false);
    }
  };

  const handoff = async (target: SynthesisTarget) => {
    if (!active) return;
    const { id: discussionId, repoPath } = active;
    setSynthesizing(target);
    setHandoffError(null);
    try {
      const { prompt } = await synthesizeDiscussion(discussionId, target);
      if (target === "revise") setRevision(prompt);
      else setFollowUp({ prompt, repoPath, discussionId });
    } catch (err) {
      setHandoffError(getErrorMessage(err));
    } finally {
      setSynthesizing(null);
    }
  };

  return (
    // A bounded height lets the chat scroll its transcript and keep the composer in view.
    <div className={cn("flex flex-col gap-3", active && "h-[75dvh] min-h-96")}>
      {discussions.length > 0 && (
        <RunDiscussToolbar
          discussions={discussions}
          active={active}
          revisable={detail.state.status === "awaiting_approval"}
          synthesizing={synthesizing}
          error={handoffError}
          onSelect={select}
          onNew={() => select(null)}
          onHandoff={handoff}
        />
      )}
      {active ? (
        <div className="min-h-0 flex-1">
          <DiscussionChat discussion={active} subscribe={subscribe} />
        </div>
      ) : (
        <RunDiscussEmptyState sending={sending} failure={failure} onSend={start} />
      )}
      <RevisePlanDialog
        open={revision !== null}
        onOpenChange={(open) => !open && setRevision(null)}
        shortId={detail.short_id}
        initialFeedback={revision ?? ""}
      />
      {followUp && (
        <NewPlanDialog
          open
          hideTrigger
          onOpenChange={(open) => !open && setFollowUp(null)}
          recentRepos={followUp.repoPath ? [followUp.repoPath] : []}
          initialPrompt={followUp.prompt}
          initialRepo={followUp.repoPath}
          discussionId={followUp.discussionId}
          onCreated={(created) => {
            window.location.hash = runRouteHash(created.run_id);
          }}
        />
      )}
    </div>
  );
}
