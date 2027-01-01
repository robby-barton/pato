import { RefreshCw } from "lucide-react";
import { type MouseEvent, useEffect, useState } from "react";
import { PushNotificationsControl } from "@/components/PushNotificationsControl";
import { Button } from "@/components/ui/button";
import { fetchHealth } from "@/lib/api";
import { discussionsRouteHash, type Route } from "@/lib/router";
import type { EventStreamStatus } from "@/lib/types";

const HEALTH = {
  checking: { label: "Checking API", dot: "bg-slate-400" },
  online: { label: "API online", dot: "bg-emerald-400" },
  offline: { label: "API offline", dot: "bg-red-400" },
};

const STREAM: Record<EventStreamStatus, { label: string; dot: string }> = {
  connecting: { label: "Connecting", dot: "bg-slate-400" },
  live: { label: "Live", dot: "bg-emerald-400" },
  reconnecting: { label: "Reconnecting", dot: "bg-amber-400" },
};

function Indicator({ label, dot }: { label: string; dot: string }) {
  return (
    <output title={label} className="flex items-center gap-2">
      <span className={`size-2 shrink-0 rounded-full ${dot}`} />
      <span className="sr-only md:not-sr-only">{label}</span>
    </output>
  );
}

export const PATO_DUCK_ASCII = ["    __", "  <(o )___", "   ( ._> /", "    `---'"].join("\n");

/** Brand link back to Mission Control. */
export function AppHeaderBrand({ onNavigate }: { onNavigate?: () => void }) {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
    if (modified || event.button !== 0) return;
    window.location.hash = "#/";
    onNavigate?.();
  }

  return (
    // biome-ignore lint/a11y/useValidAnchor: `#/` is a real hash route, so this is page navigation.
    <a
      href="#/"
      onClick={handleClick}
      className="group -mx-1 flex shrink-0 cursor-pointer items-center gap-3 rounded-sm px-1 transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <pre
        aria-hidden="true"
        className="shrink-0 select-none whitespace-pre text-left font-mono text-[9px] leading-[1.15] text-muted-foreground transition-colors group-hover:text-foreground"
      >
        {PATO_DUCK_ASCII}
      </pre>
      <span className="font-mono text-sm font-semibold">Pato</span>
      <span className="hidden text-xs text-muted-foreground transition-colors group-hover:text-foreground sm:inline">
        control plane
      </span>
    </a>
  );
}

function NavLink({ href, label, active }: { href: string; label: string; active: boolean }) {
  return (
    <a
      href={href}
      aria-current={active ? "page" : undefined}
      className={`rounded-full px-1 py-1 font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-2.5 ${
        active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"
      }`}
    >
      {label}
    </a>
  );
}

interface AppHeaderProps {
  route: Route;
  refreshKey: number;
  onRefresh: () => void;
  streamStatus: EventStreamStatus;
}

export function AppHeader({ route, refreshKey, onRefresh, streamStatus }: AppHeaderProps) {
  const [health, setHealth] = useState<keyof typeof HEALTH>("checking");

  // biome-ignore lint/correctness/useExhaustiveDependencies: `refreshKey` triggers a recheck.
  useEffect(() => {
    const controller = new AbortController();
    setHealth("checking");
    fetchHealth(controller.signal)
      .then(({ ok }) => setHealth(ok ? "online" : "offline"))
      .catch(() => {
        if (!controller.signal.aborted) setHealth("offline");
      });
    return () => controller.abort();
  }, [refreshKey]);

  return (
    // Side insets sit on `header` so that they add to, not replace, the bar's spacing.
    <header className="safe-pt safe-px sticky top-0 z-30 border-b bg-card/95 backdrop-blur-xs">
      <div className="mx-auto flex min-h-12 w-full max-w-[1600px] flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-1.5 sm:gap-x-3 sm:px-4 lg:px-6">
        <AppHeaderBrand />
        <nav aria-label="Primary" className="flex shrink-0 items-center gap-0.5 text-xs">
          <NavLink href="#/" label="Runs" active={route.view !== "discussions"} />
          <NavLink
            href={discussionsRouteHash()}
            label="Discussions"
            active={route.view === "discussions"}
          />
        </nav>
        {route.view === "run" && (
          // Its own row below `md`; `md:w-0` lets a long run ID truncate instead of wrapping the bar.
          <nav
            aria-label="Breadcrumb"
            className="order-last flex min-w-0 basis-full items-center gap-2 border-t border-border/50 pt-1.5 text-sm md:order-none md:w-0 md:flex-1 md:basis-auto md:border-t-0 md:pt-0"
          >
            <a href="#/" className="text-muted-foreground hover:text-foreground hover:underline">
              Runs
            </a>
            <span className="text-muted-foreground">/</span>
            <span data-mono className="truncate">
              {route.runId}
            </span>
          </nav>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-4 text-xs text-muted-foreground">
          <Indicator {...STREAM[streamStatus]} />
          <Indicator {...HEALTH[health]} />
        </div>
        <Button variant="outline" size="sm" title="Refresh" onClick={onRefresh}>
          <RefreshCw />
          <span className="sr-only sm:not-sr-only">Refresh</span>
        </Button>
        <PushNotificationsControl />
      </div>
    </header>
  );
}
