import { useState } from "react";
import { AppHeader } from "@/components/AppHeader";
import { MissionControl } from "@/components/MissionControl";
import { RunControlRoom } from "@/components/RunControlRoom";
import { useHashRoute } from "@/lib/router";
import { useEventStream } from "@/lib/use-event-stream";

export function App() {
  const route = useHashRoute();
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = () => setRefreshKey((key) => key + 1);
  const { status, subscribe } = useEventStream(route.view === "run" ? route.runId : undefined);

  return (
    <div className="flex min-h-dvh flex-col">
      <AppHeader route={route} refreshKey={refreshKey} onRefresh={refresh} streamStatus={status} />
      {/* Insets sit on `main` so that they add to, not replace, the container's spacing. */}
      <main className="safe-px safe-pb flex-1">
        <div className="mx-auto w-full max-w-[1600px] px-3 py-3 sm:px-4 sm:py-4 lg:px-6">
          {route.view === "runs" ? (
            <MissionControl refreshKey={refreshKey} onRefresh={refresh} subscribe={subscribe} />
          ) : (
            // Keyed so that switching runs never shows the previous run's data or selection.
            <RunControlRoom
              key={route.runId}
              runId={route.runId}
              refreshKey={refreshKey}
              onRefresh={refresh}
              subscribe={subscribe}
            />
          )}
        </div>
      </main>
    </div>
  );
}
