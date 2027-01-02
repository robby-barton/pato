/** Hash-based routing: the static server only ever sees `/`, so reloads need no URL rewrites. */
import { useSyncExternalStore } from "react";

export type Route =
  | { view: "runs" }
  | { view: "run"; runId: string }
  | { view: "discussions"; discussionId?: string };

/** Anything other than `#/runs/<id>`, `#/chats[/<id>]`, or legacy `#/discussions[/<id>]` is the runs list. */
export function parseHashRoute(hash: string): Route {
  if (/^#\/(chats|discussions)\/?$/.test(hash)) return { view: "discussions" };
  const [, section, encoded] = /^#\/(runs|chats|discussions)\/([^/]+)\/?$/.exec(hash) ?? [];
  if (encoded) {
    try {
      const id = decodeURIComponent(encoded);
      return section === "runs"
        ? { view: "run", runId: id }
        : { view: "discussions", discussionId: id };
    } catch {
      // Malformed percent-encoding in a hand-edited URL.
    }
  }
  return { view: "runs" };
}

export function runRouteHash(runId: string): string {
  return `#/runs/${encodeURIComponent(runId)}`;
}

export function discussionsRouteHash(discussionId?: string): string {
  return discussionId === undefined ? "#/chats" : `#/chats/${encodeURIComponent(discussionId)}`;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

export function useHashRoute(): Route {
  return parseHashRoute(useSyncExternalStore(subscribe, () => window.location.hash));
}
