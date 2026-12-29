/** Hash-based routing: the static server only ever sees `/`, so reloads need no URL rewrites. */
import { useSyncExternalStore } from "react";

export type Route = { view: "runs" } | { view: "run"; runId: string };

/** Anything other than `#/runs/<id>` is the runs list. */
export function parseHashRoute(hash: string): Route {
  const encoded = /^#\/runs\/([^/]+)\/?$/.exec(hash)?.[1];
  if (encoded) {
    try {
      return { view: "run", runId: decodeURIComponent(encoded) };
    } catch {
      // Malformed percent-encoding in a hand-edited URL.
    }
  }
  return { view: "runs" };
}

export function runRouteHash(runId: string): string {
  return `#/runs/${encodeURIComponent(runId)}`;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

export function useHashRoute(): Route {
  return parseHashRoute(useSyncExternalStore(subscribe, () => window.location.hash));
}
