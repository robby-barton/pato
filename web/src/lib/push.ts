/** Web Push in the browser: capability detection, VAPID key decoding, and subscriptions. */
import type { PushSubscriptionPayload } from "./types.ts";

export type PushCapability =
  "insecure" | "ios-install-required" | "unsupported" | "denied" | "supported";

/** The browser globals that capability detection reads. */
export interface PushEnvironment {
  window?: {
    isSecureContext: boolean;
    PushManager?: unknown;
    matchMedia?: (query: string) => { matches: boolean };
  };
  navigator?: {
    userAgent: string;
    maxTouchPoints?: number;
    /** Safari only: true when launched from the Home Screen. */
    standalone?: boolean;
    serviceWorker?: unknown;
  };
  Notification?: { permission: NotificationPermission };
}

function browserEnvironment(): PushEnvironment {
  if (typeof window === "undefined") return {};
  return {
    window,
    navigator,
    Notification: typeof Notification === "undefined" ? undefined : Notification,
  };
}

export function detectPushCapability(env: PushEnvironment = browserEnvironment()): PushCapability {
  const { window: win, navigator: nav, Notification: notification } = env;
  if (!win || !nav) return "unsupported";
  if (!win.isSecureContext) return "insecure";

  // iPadOS in desktop mode reports a Mac user agent, but Macs have no touch screen.
  const isIos =
    /iPhone|iPad|iPod/.test(nav.userAgent) ||
    (nav.userAgent.includes("Macintosh") && (nav.maxTouchPoints ?? 0) > 1);
  const isStandalone =
    nav.standalone === true || win.matchMedia?.("(display-mode: standalone)").matches === true;
  // Checked before API support: iOS only exposes the push APIs to Home Screen apps.
  if (isIos && !isStandalone) return "ios-install-required";

  if (!nav.serviceWorker || !win.PushManager || !notification) return "unsupported";
  return notification.permission === "denied" ? "denied" : "supported";
}

/** Decodes a base64url VAPID public key into an `applicationServerKey`. */
export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Resolves once the worker is active; `null` without a window. */
export async function registerPushServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === "undefined") return null;
  await navigator.serviceWorker.register("/sw.js");
  return navigator.serviceWorker.ready;
}

export async function getExistingPushSubscription(): Promise<PushSubscription | null> {
  if (typeof window === "undefined") return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** Notification permission must already be granted: iOS only lets a tap handler request it. */
export async function subscribeBrowserPush(publicKey: string): Promise<PushSubscriptionPayload> {
  const registration = await registerPushServiceWorker();
  if (!registration) throw new Error("Push notifications require a browser");
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    }));
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) {
    throw new Error("The browser returned an incomplete push subscription");
  }
  return { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } };
}

/** Returns the removed endpoint, so the server can forget it too. */
export async function unsubscribeBrowserPush(): Promise<string | null> {
  const subscription = await getExistingPushSubscription();
  if (!subscription) return null;
  return (await subscription.unsubscribe()) ? subscription.endpoint : null;
}
