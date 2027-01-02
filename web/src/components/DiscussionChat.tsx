/** The streaming chat of one discussion, shared by the Chats workspace and the run view. */
import { cn } from "cn";
import { ArrowDown, Check, Loader2, RotateCcw, Send, Square, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MarkdownContent } from "@/components/MarkdownContent";
import { Button } from "@/components/ui/button";
import { getErrorMessage } from "@/lib/actions-utils";
import { abortDiscussion, fetchDiscussion, sendDiscussionMessage } from "@/lib/api";
import {
  applyDiscussionStreamEvent,
  type DiscussionStreamState,
  EMPTY_STREAMING_TURN,
  formatToolBadgeSummary,
  type StreamingTurnState,
} from "@/lib/discussions-utils";
import { formatRelativeTime } from "@/lib/format";
import type {
  Discussion,
  DiscussionMessage,
  DiscussionToolCall,
  DiscussionToolCallStatus,
  UiSseEvent,
} from "@/lib/types";
import type { SubscribeEvents } from "@/lib/use-event-stream";

const MAX_COMPOSER_HEIGHT_PX = 160;
const NEAR_BOTTOM_PX = 64;

const TOOL_STATUS_ICONS: Record<DiscussionToolCallStatus, [typeof Check, string]> = {
  running: [Loader2, "animate-spin text-sky-300"],
  done: [Check, "text-emerald-300"],
  error: [X, "text-destructive"],
};

export function ToolCallsBadge({ toolCalls }: { toolCalls: readonly DiscussionToolCall[] }) {
  if (toolCalls.length === 0) return null;
  return (
    <details className="w-fit max-w-full rounded-md border text-xs text-muted-foreground">
      <summary className="cursor-pointer px-2 py-1 wrap-anywhere">
        {formatToolBadgeSummary(toolCalls)}
      </summary>
      <ul className="space-y-1 border-t px-2 py-1">
        {toolCalls.map((call, index) => {
          const [Icon, iconClass] = TOOL_STATUS_ICONS[call.status];
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: calls are only appended or updated
            <li key={index} className="flex items-start gap-1.5">
              <Icon
                role="img"
                aria-label={call.status}
                className={cn("mt-0.5 size-3 shrink-0", iconClass)}
              />
              <code className="min-w-0 wrap-anywhere">{call.summary}</code>
            </li>
          );
        })}
      </ul>
    </details>
  );
}

export function MessageBubble({
  message,
}: {
  message: Pick<DiscussionMessage, "role" | "content" | "toolCalls"> & { createdAt?: string };
}) {
  const { role, content, toolCalls = [], createdAt } = message;
  const isUser = role === "user";
  return (
    <article data-role={role} className={cn("flex min-w-0 flex-col gap-1", isUser && "items-end")}>
      {isUser ? (
        <p className="max-w-[85%] rounded-lg bg-secondary px-3 py-2 text-sm whitespace-pre-wrap wrap-anywhere">
          {content}
        </p>
      ) : (
        <>
          <ToolCallsBadge toolCalls={toolCalls} />
          <MarkdownContent content={content} />
        </>
      )}
      {createdAt && (
        <time dateTime={createdAt} className="text-[0.7rem] text-muted-foreground">
          {formatRelativeTime(createdAt)}
        </time>
      )}
    </article>
  );
}

/** The persisted messages, followed by the reply being streamed while a turn runs. */
export function DiscussionTranscript({
  discussion,
  streaming,
  emptyState,
}: {
  discussion: Discussion;
  streaming: StreamingTurnState;
  emptyState?: React.ReactNode;
}) {
  const running = discussion.status === "running";
  if (!running && discussion.messages.length === 0) {
    return (
      emptyState ?? (
        <p className="text-sm text-muted-foreground">Ask a question to start the chat.</p>
      )
    );
  }
  return (
    <div className="space-y-4">
      {discussion.messages.map((message) => (
        <MessageBubble key={message.id} message={message} />
      ))}
      {running && (
        <>
          <MessageBubble
            message={{
              role: "assistant",
              content: streaming.text,
              toolCalls: streaming.toolCalls,
            }}
          />
          <p role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" />
            Responding…
          </p>
        </>
      )}
    </div>
  );
}

/** Enter sends only with a desktop pointer; on touch devices it inserts a newline. */
export function isSendKey(
  event: { key: string; shiftKey: boolean; nativeEvent: { isComposing: boolean } },
  desktop: boolean,
): boolean {
  return desktop && event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing;
}

export function DiscussionComposer({
  running = false,
  disabled = false,
  defaultValue = "",
  placeholder = "Ask a question…",
  onSend,
  onStop,
}: {
  running?: boolean;
  disabled?: boolean;
  defaultValue?: string;
  placeholder?: string;
  onSend: (content: string) => void;
  onStop?: () => void;
}) {
  const [draft, setDraft] = useState(defaultValue);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const canSend = !running && !disabled && draft.trim() !== "";

  // biome-ignore lint/correctness/useExhaustiveDependencies: `draft` changes the content height.
  useLayoutEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = "auto";
    const border = element.offsetHeight - element.clientHeight;
    element.style.height = `${Math.min(element.scrollHeight + border, MAX_COMPOSER_HEIGHT_PX)}px`;
  }, [draft]);

  const submit = () => {
    if (!canSend) return;
    onSend(draft.trim());
    setDraft("");
  };

  return (
    <form
      className="flex items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      {/* `text-base` (16px) keeps iOS Safari from zooming in on focus. */}
      <textarea
        ref={textarea}
        rows={1}
        aria-label="Message"
        placeholder={placeholder}
        value={draft}
        className="max-h-40 min-w-0 flex-1 resize-none rounded-lg border border-input bg-transparent px-2.5 py-1.5 text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (!isSendKey(event, window.matchMedia("(pointer: fine)").matches)) return;
          event.preventDefault();
          submit();
        }}
      />
      {running ? (
        <Button type="button" variant="destructive" size="lg" onClick={onStop}>
          <Square />
          Stop
        </Button>
      ) : (
        <Button type="submit" size="lg" disabled={!canSend}>
          <Send />
          Send
        </Button>
      )}
    </form>
  );
}

export function isNearBottom(
  element: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">,
): boolean {
  const { scrollHeight, scrollTop, clientHeight } = element;
  return scrollHeight - scrollTop - clientHeight <= NEAR_BOTTOM_PX;
}

/**
 * Scrolls to the end and stops any momentum still carrying the element upward: compositors only
 * drop a fling after painting a frame in which the element cannot scroll. Returns a cancel.
 */
export function jumpToLatest(
  element: Pick<HTMLElement, "scrollHeight" | "scrollTop"> & {
    style: Pick<CSSStyleDeclaration, "overflowY">;
  },
  onSettled?: () => void,
): () => void {
  const pin = () => {
    element.scrollTop = element.scrollHeight;
  };
  if (typeof requestAnimationFrame !== "function") {
    pin();
    onSettled?.();
    return () => {};
  }
  const { overflowY } = element.style;
  let pending = true;
  const restore = () => {
    pending = false;
    element.style.overflowY = overflowY;
  };
  element.style.overflowY = "hidden";
  pin();
  // The first callback runs before the hidden frame is painted, the second one after.
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      restore();
      pin();
      onSettled?.();
    });
  });
  return () => {
    if (!pending) return;
    cancelAnimationFrame(frame);
    restore();
  };
}

/** Feeds SSE events to `onEvent`, re-fetching the discussion on (re)connect. Returns the cleanup. */
export function watchDiscussion(
  id: string,
  subscribe: SubscribeEvents,
  onEvent: (event: UiSseEvent) => void,
): () => void {
  const controller = new AbortController();
  const unsubscribe = subscribe((event) => {
    if (event.type !== "connected") return onEvent(event);
    fetchDiscussion(id, controller.signal).then(
      (discussion) =>
        onEvent({ type: "discussion.updated", data: { discussionId: id, discussion } }),
      () => {}, // What is shown stays usable, and the next reconnect tries again.
    );
  });
  return () => {
    controller.abort();
    unsubscribe();
  };
}

interface DiscussionChatProps {
  discussion: Discussion;
  subscribe: SubscribeEvents;
  onDiscussionChange?: (discussion: Discussion) => void;
  headerSlot?: React.ReactNode;
  emptyState?: React.ReactNode;
}

/** Keyed by discussion, so that switching threads drops the draft, errors, and stream. */
export function DiscussionChat(props: DiscussionChatProps) {
  return <DiscussionThread key={props.discussion.id} {...props} />;
}

export function DiscussionThread({
  discussion: provided,
  subscribe,
  onDiscussionChange,
  headerSlot,
  emptyState,
}: DiscussionChatProps) {
  const { id } = provided;
  const [state, setState] = useState<DiscussionStreamState>({
    discussion: provided,
    streaming: EMPTY_STREAMING_TURN,
  });
  const [adopted, setAdopted] = useState(provided);
  const [failure, setFailure] = useState<{ message: string; draft?: string } | null>(null);
  const [sending, setSending] = useState(false);
  const [following, setFollowing] = useState(true);
  const scroller = useRef<HTMLDivElement>(null);
  const jumping = useRef(false);
  const cancelJump = useRef<(() => void) | null>(null);
  const onChange = useRef(onDiscussionChange);
  onChange.current = onDiscussionChange;

  // A new object from the parent (e.g. after a rename) replaces the local copy.
  if (adopted !== provided) {
    setAdopted(provided);
    setState((current) =>
      applyDiscussionStreamEvent(current, {
        type: "discussion.updated",
        data: { discussionId: id, discussion: provided },
      }),
    );
  }

  useEffect(
    () =>
      watchDiscussion(id, subscribe, (event) => {
        setState((current) => applyDiscussionStreamEvent(current, event));
        if (event.type === "discussion.updated" && event.data.discussionId === id) {
          onChange.current?.(event.data.discussion);
        }
      }),
    [id, subscribe],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: `state` changes the content height.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (following && element) element.scrollTop = element.scrollHeight;
  }, [following, state]);

  useEffect(() => () => cancelJump.current?.(), []);

  const { discussion, streaming } = state;
  const running = discussion.status === "running";
  const error = failure?.message ?? discussion.lastError ?? streaming.error;
  const lastSent = discussion.messages.filter((message) => message.role === "user").at(-1);
  const retryContent = failure?.draft ?? lastSent?.content;

  /** The sent message and the reply arrive over the event stream. */
  const send = async (content: string) => {
    setFailure(null);
    setSending(true);
    setFollowing(true);
    try {
      await sendDiscussionMessage(id, content);
    } catch (err) {
      setFailure({ message: getErrorMessage(err), draft: content });
    } finally {
      setSending(false);
    }
  };

  const stop = async () => {
    setFailure(null);
    try {
      await abortDiscussion(id);
    } catch (err) {
      setFailure({ message: getErrorMessage(err) });
    }
  };

  const jump = () => {
    cancelJump.current?.();
    setFollowing(true);
    const element = scroller.current;
    if (!element) return;
    // Scroll events queued before the jump must not stop following again.
    jumping.current = true;
    const cancel = jumpToLatest(element, () => {
      jumping.current = false;
      cancelJump.current = null;
    });
    // Without animation frames the jump has already settled.
    if (jumping.current) cancelJump.current = cancel;
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col gap-2">
      {headerSlot}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scroller}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
          onScroll={(event) => {
            if (!jumping.current) setFollowing(isNearBottom(event.currentTarget));
          }}
        >
          <DiscussionTranscript
            discussion={discussion}
            streaming={streaming}
            emptyState={emptyState}
          />
        </div>
        {!following && (
          <Button
            variant="secondary"
            size="sm"
            className="absolute bottom-2 left-1/2 -translate-x-1/2 shadow-md"
            onClick={jump}
          >
            <ArrowDown />
            Jump to latest
          </Button>
        )}
      </div>
      {error && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-md bg-destructive/10 p-2 text-sm text-destructive"
        >
          <p className="max-h-24 min-w-0 flex-1 overflow-y-auto wrap-anywhere">{error}</p>
          {retryContent && (
            <Button
              variant="outline"
              size="sm"
              disabled={running || sending}
              onClick={() => send(retryContent)}
            >
              <RotateCcw />
              Retry
            </Button>
          )}
        </div>
      )}
      <DiscussionComposer running={running} disabled={sending} onSend={send} onStop={stop} />
    </div>
  );
}
