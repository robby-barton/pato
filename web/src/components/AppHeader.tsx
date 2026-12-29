import { RefreshCw } from "lucide-react";
import { type MouseEvent, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { fetchHealth } from "@/lib/api";
import type { Route } from "@/lib/router";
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
    <output className="flex items-center gap-2">
      <span className={`size-2 rounded-full ${dot}`} />
      {label}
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
      <span className="text-xs text-muted-foreground transition-colors group-hover:text-foreground">
        control plane
      </span>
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
    <header className="flex h-12 items-center gap-3 border-b bg-card px-4">
      <AppHeaderBrand />
      {route.view === "run" && (
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-sm">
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
      <Button variant="outline" size="sm" onClick={onRefresh}>
        <RefreshCw />
        Refresh
      </Button>
    </header>
  );
}
