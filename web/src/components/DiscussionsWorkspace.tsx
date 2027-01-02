/** The top-level Discussions view: the filterable thread list beside the thread named by the URL. */
import { cn } from "cn";
import { ArrowLeft, Loader2, Pencil, Rocket, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { DiscussionChat } from "@/components/DiscussionChat";
import { NewDiscussionDialog } from "@/components/NewDiscussionDialog";
import { FIELD_CLASSES, NewPlanDialog } from "@/components/NewPlanDialog";
import { ConfirmDialog } from "@/components/RunActionBar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { getErrorMessage } from "@/lib/actions-utils";
import {
  type DiscoveredRepo,
  deleteDiscussion,
  fetchDiscussion,
  fetchDiscussions,
  fetchRepos,
  renameDiscussion,
  synthesizeDiscussion,
} from "@/lib/api";
import { mergeDiscussionListItem, repoNameFromPath } from "@/lib/discussions-utils";
import { formatRelativeTime } from "@/lib/format";
import { discussionsRouteHash, runRouteHash } from "@/lib/router";
import type { Discussion } from "@/lib/types";
import type { SubscribeEvents } from "@/lib/use-event-stream";

/** The repository filter value that selects the discussions without a repository. */
export const NO_REPO_FILTER = "__none__";

/** An empty `repoPath` matches every repository. */
export function filterDiscussions(
  discussions: readonly Discussion[],
  { repoPath, includeRuns }: { repoPath: string; includeRuns: boolean },
): Discussion[] {
  return discussions.filter(
    (discussion) =>
      (includeRuns || discussion.scope !== "run") &&
      (!repoPath || (discussion.repoPath ?? NO_REPO_FILTER) === repoPath),
  );
}

function RunLinks({ runIds }: { runIds: readonly string[] }) {
  return runIds.map((runId) => (
    <Badge key={runId} asChild variant="outline" className="max-w-full font-mono">
      <a href={runRouteHash(runId)} title={`Spawned run ${runId}`}>
        <span className="truncate">{runId}</span>
      </a>
    </Badge>
  ));
}

export function DiscussionListItem({
  discussion,
  active = false,
}: {
  discussion: Discussion;
  active?: boolean;
}) {
  const { id, title, status, scope, runId, repoPath, updatedAt, spawnedRunIds } = discussion;
  return (
    <li className={cn("rounded-lg border", active ? "bg-accent" : "hover:bg-muted/50")}>
      {/* The run links sit outside this one, as links cannot nest. */}
      <a
        href={discussionsRouteHash(id)}
        aria-current={active ? "page" : undefined}
        className="block space-y-1 rounded-lg p-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate font-medium">{title}</span>
          {status === "running" && (
            <Loader2 role="img" aria-label="Running" className="size-3.5 shrink-0 animate-spin" />
          )}
          {status === "error" && (
            <span
              role="img"
              aria-label="Error"
              className="size-2 shrink-0 rounded-full bg-destructive"
            />
          )}
        </span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {repoPath ? (
            <Badge variant="secondary" title={repoPath}>
              {repoNameFromPath(repoPath)}
            </Badge>
          ) : (
            <Badge variant="secondary">General</Badge>
          )}
          {scope === "run" && (
            <Badge variant="outline" title={runId}>
              Run discussion
            </Badge>
          )}
          <time dateTime={updatedAt} className="ml-auto">
            {formatRelativeTime(updatedAt)}
          </time>
        </span>
      </a>
      {spawnedRunIds.length > 0 && (
        <div className="flex flex-wrap gap-1 px-2 pb-2">
          <RunLinks runIds={spawnedRunIds} />
        </div>
      )}
    </li>
  );
}

export function DiscussionDetailHeader({
  discussion,
  recentRepos,
  onRenamed,
  onDeleted,
}: {
  discussion: Discussion;
  recentRepos: string[];
  onRenamed: (discussion: Discussion) => void;
  onDeleted: (id: string) => void;
}) {
  const { id, title, status, repoPath, messages, spawnedRunIds } = discussion;
  /** The edited title; `null` while not renaming. */
  const [draft, setDraft] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  /** The synthesized prompt; the New Plan dialog is open while it is set. */
  const [planPrompt, setPlanPrompt] = useState<string | null>(null);
  const [pending, setPending] = useState<"rename" | "delete" | "promote" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(action: NonNullable<typeof pending>, submit: () => Promise<void>) {
    setPending(action);
    setError(null);
    try {
      await submit();
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setPending(null);
    }
  }

  const rename = (event: React.FormEvent) => {
    event.preventDefault();
    const next = draft?.trim();
    if (!next) return;
    return run("rename", async () => {
      onRenamed(await renameDiscussion(id, next));
      setDraft(null);
    });
  };

  const remove = () =>
    run("delete", async () => {
      await deleteDiscussion(id);
      onDeleted(id);
    });

  const promote = () =>
    run("promote", async () => {
      setPlanPrompt((await synthesizeDiscussion(id, "plan")).prompt);
    });

  return (
    <div className="space-y-2 border-b pb-2">
      <div className="flex flex-wrap items-center gap-2">
        {draft === null ? (
          <>
            <h2 className="min-w-0 flex-1 truncate font-semibold" title={title}>
              {title}
            </h2>
            <Button variant="ghost" size="icon-sm" title="Rename" onClick={() => setDraft(title)}>
              <Pencil />
              <span className="sr-only">Rename</span>
            </Button>
          </>
        ) : (
          <form className="flex min-w-0 flex-1 basis-full items-center gap-2" onSubmit={rename}>
            <input
              // biome-ignore lint/a11y/noAutofocus: the field appears because the user asked to edit.
              autoFocus
              aria-label="Title"
              className={`${FIELD_CLASSES} h-8 min-w-0`}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => event.key === "Escape" && setDraft(null)}
            />
            <Button type="submit" size="sm" disabled={pending === "rename" || !draft.trim()}>
              Save
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </form>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          title="Delete"
          onClick={() => {
            setError(null);
            setConfirmingDelete(true);
          }}
        >
          <Trash2 />
          <span className="sr-only">Delete</span>
        </Button>
        <Button
          size="sm"
          disabled={status === "running" || messages.length === 0 || pending !== null}
          onClick={promote}
        >
          {pending === "promote" ? <Loader2 className="animate-spin" /> : <Rocket />}
          Promote to Plan
        </Button>
      </div>
      {spawnedRunIds.length > 0 && (
        <div className="flex max-h-16 flex-wrap items-center gap-1 overflow-y-auto">
          <span className="text-xs text-muted-foreground">Spawned Runs</span>
          <RunLinks runIds={spawnedRunIds} />
        </div>
      )}
      {error !== null && !confirmingDelete && (
        <p role="alert" className="text-xs wrap-anywhere text-destructive">
          {error}
        </p>
      )}
      <ConfirmDialog
        open={confirmingDelete}
        onOpenChange={(open) => {
          setError(null);
          setConfirmingDelete(open);
        }}
        title="Delete discussion?"
        description={`“${title}” and its messages will be permanently deleted.`}
        confirmLabel="Delete"
        confirmVariant="destructive"
        icon={Trash2}
        pending={pending === "delete"}
        error={error}
        onConfirm={remove}
      />
      <NewPlanDialog
        hideTrigger
        open={planPrompt !== null}
        onOpenChange={(open) => !open && setPlanPrompt(null)}
        initialPrompt={planPrompt ?? undefined}
        initialRepo={repoPath}
        discussionId={id}
        recentRepos={recentRepos}
        onCreated={(result) => {
          if (result.run_id) window.location.hash = runRouteHash(result.run_id);
        }}
      />
    </div>
  );
}

/** The viewport minus the app header and page padding, so that the panes scroll on their own. */
const PANE_HEIGHT =
  "h-[calc(100dvh-5.5rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))]";
const SIDEBAR_HEIGHT =
  "lg:h-[calc(100dvh-5.5rem-env(safe-area-inset-top,0px)-env(safe-area-inset-bottom,0px))]";

export function DiscussionsWorkspace({
  discussionId,
  refreshKey,
  subscribe,
}: {
  discussionId?: string;
  refreshKey: number;
  subscribe: SubscribeEvents;
}) {
  const [discussions, setDiscussions] = useState<Discussion[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  // Held apart from the list, which need not include the thread that a deep link names.
  const [selected, setSelected] = useState<Discussion | null>(null);
  const [selectedError, setSelectedError] = useState<string | null>(null);
  const [repos, setRepos] = useState<DiscoveredRepo[]>([]);
  const [repoFilter, setRepoFilter] = useState("");
  const [includeRuns, setIncludeRuns] = useState(false);
  const [liveKey, setLiveKey] = useState(0);

  const update = useCallback((updated: Discussion) => {
    setDiscussions((current) => current && mergeDiscussionListItem(current, updated));
    setSelected((current) => (current?.id === updated.id ? updated : current));
  }, []);

  useEffect(
    () =>
      subscribe((event) => {
        if (event.type === "discussion.updated") update(event.data.discussion);
        else if (event.type === "connected") setLiveKey((key) => key + 1);
      }),
    [subscribe, update],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: the two keys trigger a re-fetch.
  useEffect(() => {
    const controller = new AbortController();
    fetchDiscussions({}, controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        setDiscussions(data.discussions);
        setListError(null);
      },
      (err: unknown) => {
        if (!controller.signal.aborted) setListError(getErrorMessage(err));
      },
    );
    return () => controller.abort();
  }, [refreshKey, liveKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `refreshKey` triggers a re-fetch.
  useEffect(() => {
    setSelectedError(null);
    if (discussionId === undefined) return;
    const controller = new AbortController();
    fetchDiscussion(discussionId, controller.signal).then(
      (discussion) => {
        if (!controller.signal.aborted) setSelected(discussion);
      },
      (err: unknown) => {
        if (!controller.signal.aborted) setSelectedError(getErrorMessage(err));
      },
    );
    return () => controller.abort();
  }, [discussionId, refreshKey]);

  useEffect(() => {
    const controller = new AbortController();
    fetchRepos(controller.signal).then(
      (data) => setRepos(data.repos),
      () => {}, // The filter still offers the repositories of the listed discussions.
    );
    return () => controller.abort();
  }, []);

  const open = discussionId !== undefined;
  const active = selected?.id === discussionId ? selected : null;
  const scoped = filterDiscussions(discussions ?? [], { repoPath: "", includeRuns });
  const visible = filterDiscussions(scoped, { repoPath: repoFilter, includeRuns });
  const recentRepos = [...new Set(scoped.flatMap((discussion) => discussion.repoPath ?? []))];
  const repoOptions = [...new Set([...repos.map((repo) => repo.path), ...recentRepos, repoFilter])]
    .filter((path) => path && path !== NO_REPO_FILTER)
    .sort();

  const created = (discussion: Discussion) => {
    update(discussion);
    setSelected(discussion);
    window.location.hash = discussionsRouteHash(discussion.id);
  };

  const deleted = (id: string) => {
    setDiscussions((current) => current?.filter((discussion) => discussion.id !== id) ?? null);
    setSelected(null);
    window.location.hash = discussionsRouteHash();
  };

  return (
    <div className="lg:grid lg:grid-cols-[20rem_minmax(0,1fr)] lg:gap-4">
      <aside
        className={cn("min-w-0 flex-col gap-2 lg:flex", SIDEBAR_HEIGHT, open ? "hidden" : "flex")}
      >
        <div className="flex items-center justify-between gap-2">
          <h1 className="font-semibold">Discussions</h1>
          <NewDiscussionDialog recentRepos={recentRepos} onCreated={created} />
        </div>
        <select
          aria-label="Filter by repository"
          className={`${FIELD_CLASSES} h-8`}
          value={repoFilter}
          onChange={(event) => setRepoFilter(event.target.value)}
        >
          <option value="">All repositories</option>
          <option value={NO_REPO_FILTER}>General (no repository)</option>
          {repoOptions.map((path) => (
            <option key={path} value={path}>
              {repos.find((repo) => repo.path === path)?.displayPath ?? path}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={includeRuns}
            onChange={(event) => setIncludeRuns(event.target.checked)}
          />
          Include run discussions
        </label>
        {listError !== null && (
          <p role="alert" className="text-sm wrap-anywhere text-destructive">
            Failed to load discussions: {listError}
          </p>
        )}
        {visible.length > 0 ? (
          <ul className="min-h-0 space-y-2 lg:overflow-y-auto">
            {visible.map((discussion) => (
              <DiscussionListItem
                key={discussion.id}
                discussion={discussion}
                active={discussion.id === discussionId}
              />
            ))}
          </ul>
        ) : (
          listError === null && (
            <p className="text-sm text-muted-foreground">
              {discussions ? "No discussions found." : "Loading discussions…"}
            </p>
          )
        )}
      </aside>
      <section
        className={cn("min-w-0 flex-col gap-2 lg:flex", PANE_HEIGHT, open ? "flex" : "hidden")}
      >
        {open && (
          <a
            href={discussionsRouteHash()}
            className="flex w-fit items-center gap-1 text-sm text-muted-foreground hover:text-foreground lg:hidden"
          >
            <ArrowLeft className="size-4" />
            All discussions
          </a>
        )}
        {active ? (
          <div className="min-h-0 flex-1">
            <DiscussionChat
              discussion={active}
              subscribe={subscribe}
              onDiscussionChange={update}
              headerSlot={
                <DiscussionDetailHeader
                  discussion={active}
                  recentRepos={recentRepos}
                  onRenamed={update}
                  onDeleted={deleted}
                />
              }
            />
          </div>
        ) : open && selectedError !== null ? (
          <p role="alert" className="text-sm wrap-anywhere text-destructive">
            Failed to load discussion: {selectedError}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            {open ? "Loading discussion…" : "Select a discussion or start a new one."}
          </p>
        )}
      </section>
    </div>
  );
}
