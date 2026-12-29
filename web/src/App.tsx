import { useState } from "react";
import { AppHeader } from "@/components/AppHeader";
import { MissionControl } from "@/components/MissionControl";
import { RunControlRoom } from "@/components/RunControlRoom";
import { useHashRoute } from "@/lib/router";

export function App() {
  const route = useHashRoute();
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = () => setRefreshKey((key) => key + 1);

  return (
    <div className="min-h-screen">
      <AppHeader route={route} refreshKey={refreshKey} onRefresh={refresh} />
      <main className="p-4">
        {route.view === "runs" ? (
          <MissionControl refreshKey={refreshKey} onRefresh={refresh} />
        ) : (
          // Keyed so that switching runs never shows the previous run's data or selection.
          <RunControlRoom
            key={route.runId}
            runId={route.runId}
            refreshKey={refreshKey}
            onRefresh={refresh}
          />
        )}
      </main>
    </div>
  );
}
