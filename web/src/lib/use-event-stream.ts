/** Subscribes to the `GET /api/events` server-sent events. */
import { useCallback, useEffect, useRef, useState } from "react";
import { buildEventsUrl, parseSseEventData } from "./events-utils.ts";
import type { EventStreamStatus, UiSseEvent } from "./types.ts";

const EVENT_TYPES = [
  "connected",
  "runs_changed",
  "run_updated",
  "log_appended",
  "discussion.updated",
  "discussion.delta",
  "discussion.tool",
  "discussion.done",
  "discussion.error",
] as const;
const MIN_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;

type Listener = (event: UiSseEvent) => void;
export type SubscribeEvents = (listener: Listener) => () => void;

/** Events go to subscribers only; the calling component re-renders just on `status` changes. */
export function useEventStream(
  runId?: string,
  discussionId?: string,
): {
  status: EventStreamStatus;
  subscribe: SubscribeEvents;
} {
  const [status, setStatus] = useState<EventStreamStatus>("connecting");
  const listeners = useRef(new Set<Listener>());

  const subscribe = useCallback((listener: Listener) => {
    listeners.current.add(listener);
    return () => {
      listeners.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    let source: EventSource;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let delay = MIN_RETRY_MS;

    const live = () => {
      delay = MIN_RETRY_MS;
      setStatus("live");
    };

    const connect = () => {
      source = new EventSource(buildEventsUrl(runId, discussionId));
      source.onopen = live;
      source.onerror = () => {
        setStatus("reconnecting");
        // The browser retries by itself unless it gave up, e.g. on a proxy's error response.
        if (source.readyState !== EventSource.CLOSED) return;
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, MAX_RETRY_MS);
      };
      for (const type of EVENT_TYPES) {
        source.addEventListener(type, (message: MessageEvent<string>) => {
          const data = parseSseEventData(message.data);
          if (data === null) return;
          if (type === "connected") live();
          const event = { type, data } as UiSseEvent;
          for (const listener of listeners.current) listener(event);
        });
      }
    };

    setStatus("connecting");
    connect();
    return () => {
      clearTimeout(retry);
      source.close();
    };
  }, [runId, discussionId]);

  return { status, subscribe };
}
