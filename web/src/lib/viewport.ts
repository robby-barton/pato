/** Viewport classification for phones, foldables, split-screen, and desktop windows. */
import { useSyncExternalStore } from "react";

export const VIEWPORT_BREAKPOINTS = {
  medium: 640,
  expanded: 1024,
  wide: 1440,
  splitDiff: 900,
  shortHeight: 500,
} as const;

export type ViewportTier = "compact" | "medium" | "expanded" | "wide";

export interface ViewportState {
  width: number;
  height: number;
  tier: ViewportTier;
  isShort: boolean;
  isPortrait: boolean;
  canSplitDiff: boolean;
}

type DiffStyle = "unified" | "split";

function tierFor(width: number): ViewportTier {
  if (width >= VIEWPORT_BREAKPOINTS.wide) return "wide";
  if (width >= VIEWPORT_BREAKPOINTS.expanded) return "expanded";
  if (width >= VIEWPORT_BREAKPOINTS.medium) return "medium";
  return "compact";
}

/** Non-positive and non-finite dimensions count as 0. */
export function classifyViewport(width: number, height: number): ViewportState {
  const w = Number.isFinite(width) && width > 0 ? width : 0;
  const h = Number.isFinite(height) && height > 0 ? height : 0;
  return {
    width: w,
    height: h,
    tier: tierFor(w),
    isShort: h < VIEWPORT_BREAKPOINTS.shortHeight,
    isPortrait: h >= w,
    canSplitDiff: w >= VIEWPORT_BREAKPOINTS.splitDiff,
  };
}

/** Side-by-side diffs are unreadable when narrow, whatever the user picked. */
export function resolveDiffStyle(requested: DiffStyle, canSplitDiff: boolean): DiffStyle {
  return canSplitDiff ? requested : "unified";
}

/** Used when there is no `window` to measure. */
const FALLBACK = classifyViewport(1280, 800);
let snapshot = FALLBACK;

/** Returns the same object until the dimensions change, as `useSyncExternalStore` requires. */
function getSnapshot(): ViewportState {
  if (typeof window === "undefined") return FALLBACK;
  // The layout viewport, as CSS media queries see it: pinch zoom must not change the tier.
  const { innerWidth, innerHeight } = window;
  if (innerWidth !== snapshot.width || innerHeight !== snapshot.height) {
    snapshot = classifyViewport(innerWidth, innerHeight);
  }
  return snapshot;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("resize", onChange);
  window.visualViewport?.addEventListener("resize", onChange);
  return () => {
    window.removeEventListener("resize", onChange);
    window.visualViewport?.removeEventListener("resize", onChange);
  };
}

export function useViewport(): ViewportState {
  return useSyncExternalStore(subscribe, getSnapshot, () => FALLBACK);
}
