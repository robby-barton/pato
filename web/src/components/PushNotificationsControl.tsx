import { Bell, BellOff } from "lucide-react";
import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { getPushPublicKey, sendTestPush, subscribePush, unsubscribePush } from "@/lib/api";
import {
  detectPushCapability,
  getExistingPushSubscription,
  type PushCapability,
  subscribeBrowserPush,
  unsubscribeBrowserPush,
} from "@/lib/push";

const HINTS: Record<Exclude<PushCapability, "supported">, string> = {
  insecure:
    "Notifications require HTTPS. Open Pato over a secure origin, e.g. via tailscale serve.",
  "ios-install-required":
    "Tap Share → Add to Home Screen, then open Pato from your Home Screen to enable notifications.",
  unsupported: "This browser does not support Web Push notifications.",
  denied: "Notifications are blocked. Allow them in your site or app settings, then reload.",
};

type BusyAction = "enable" | "test" | "disable";

/**
 * Returns the subscribed endpoint, or `null` if permission was not granted.
 * Call directly from a tap: iOS Safari only prompts from within the user gesture.
 */
export async function enablePushNotifications(): Promise<string | null> {
  // Must stay the first statement, ahead of any `await`.
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return null;
  const { publicKey } = await getPushPublicKey();
  const subscription = await subscribeBrowserPush(publicKey);
  try {
    await subscribePush(subscription);
  } catch (error) {
    // Otherwise a reload would show "enabled" for a subscription the server never stored.
    await unsubscribeBrowserPush();
    throw error;
  }
  return subscription.endpoint;
}

interface PushNotificationsPanelProps {
  /** `null` until detected in the browser. */
  capability: PushCapability | null;
  subscribed: boolean;
  busy: BusyAction | null;
  error: string | null;
  feedback: string | null;
  onEnable: () => void;
  onTest: () => void;
  onDisable: () => void;
}

export function PushNotificationsPanel({
  capability,
  subscribed,
  busy,
  error,
  feedback,
  onEnable,
  onTest,
  onDisable,
}: PushNotificationsPanelProps) {
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">Notifications</span>
        {capability === "supported" && subscribed && <Badge variant="secondary">Enabled</Badge>}
      </div>
      {capability !== "supported" ? (
        <p className="text-muted-foreground">
          {capability ? HINTS[capability] : "Checking browser support…"}
        </p>
      ) : subscribed ? (
        <div className="flex gap-2">
          <Button size="sm" disabled={busy !== null} onClick={onTest}>
            <Bell />
            {busy === "test" ? "Sending…" : "Send test"}
          </Button>
          <Button size="sm" variant="outline" disabled={busy !== null} onClick={onDisable}>
            <BellOff />
            {busy === "disable" ? "Disabling…" : "Disable"}
          </Button>
        </div>
      ) : (
        <>
          <p className="text-muted-foreground">
            Get alerted when a run needs review, is ready to merge, or fails.
          </p>
          <Button size="sm" disabled={busy !== null} onClick={onEnable}>
            {busy === "enable" ? "Enabling…" : "Enable notifications"}
          </Button>
        </>
      )}
      {feedback && <output className="text-muted-foreground">{feedback}</output>}
      {error && (
        <p role="alert" className="break-words text-destructive">
          {error}
        </p>
      )}
    </>
  );
}

export function PushNotificationsControl() {
  const [capability, setCapability] = useState<PushCapability | null>(null);
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const subscribed = capability === "supported" && endpoint !== null;

  useEffect(() => {
    const detected = detectPushCapability();
    setCapability(detected);
    if (detected !== "supported") return;
    getExistingPushSubscription()
      .then((subscription) => setEndpoint(subscription?.endpoint ?? null))
      .catch((cause: Error) => setError(cause.message));
  }, []);

  async function run(action: BusyAction, task: () => Promise<void>) {
    setBusy(action);
    setError(null);
    setFeedback(null);
    try {
      await task();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  function enable() {
    // Started before anything else so the permission prompt stays within the tap.
    const enabling = enablePushNotifications();
    void run("enable", async () => {
      const enabled = await enabling;
      setEndpoint(enabled);
      setCapability(detectPushCapability());
      if (!enabled) setFeedback("Notification permission was not granted.");
    });
  }

  function test(target: string) {
    void run("test", async () => {
      const { sent } = await sendTestPush(target);
      if (sent === 0) {
        throw new Error("Test not delivered. Try disabling and re-enabling notifications.");
      }
      setFeedback("Test notification sent.");
    });
  }

  function disable(target: string) {
    void run("disable", async () => {
      await unsubscribeBrowserPush();
      await unsubscribePush(target);
      setEndpoint(null);
    });
  }

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" title="Notifications" aria-label="Notifications">
          <span className="relative flex">
            <Bell />
            {subscribed && (
              <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-emerald-400" />
            )}
          </span>
          <span className="sr-only sm:not-sr-only">Notifications</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={12}>
        <PushNotificationsPanel
          capability={capability}
          subscribed={subscribed}
          busy={busy}
          error={error}
          feedback={feedback}
          onEnable={enable}
          onTest={() => endpoint && test(endpoint)}
          onDisable={() => endpoint && disable(endpoint)}
        />
      </PopoverContent>
    </Popover>
  );
}
