import { describe, expect, test } from "bun:test";
import { detectPushCapability, type PushEnvironment, urlBase64ToUint8Array } from "./push.ts";

describe("urlBase64ToUint8Array", () => {
  test("decodes unpadded base64url, substituting - and _", () => {
    // Standard base64 of these bytes is "+//+AAE=".
    const bytes = urlBase64ToUint8Array("-__-AAE");

    expect(Array.from(bytes)).toEqual([251, 255, 254, 0, 1]);
    expect(bytes.buffer).toBeInstanceOf(ArrayBuffer);
    expect(bytes.buffer.byteLength).toBe(5);
  });

  test("restores every padding length", () => {
    for (const text of ["p", "pa", "pat", "pato"]) {
      const encoded = Buffer.from(text).toString("base64url");
      expect(new TextDecoder().decode(urlBase64ToUint8Array(encoded))).toBe(text);
    }
  });

  test("decodes a 65-byte VAPID public key", () => {
    const key = Uint8Array.from({ length: 65 }, (_, i) => (i === 0 ? 4 : 255 - i));

    expect(urlBase64ToUint8Array(Buffer.from(key).toString("base64url"))).toEqual(key);
  });
});

describe("detectPushCapability", () => {
  const userAgents = {
    desktop: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0 Safari/537.36",
    mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15",
    iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1",
  };

  interface Browser {
    userAgent?: string;
    secure?: boolean;
    maxTouchPoints?: number;
    standalone?: boolean;
    displayStandalone?: boolean;
    permission?: NotificationPermission;
    missing?: "serviceWorker" | "PushManager" | "Notification";
  }

  /** A fully capable desktop browser unless overridden. */
  const env = ({
    userAgent = userAgents.desktop,
    secure = true,
    maxTouchPoints = 0,
    standalone,
    displayStandalone = false,
    permission = "default",
    missing,
  }: Browser = {}): PushEnvironment => ({
    window: {
      isSecureContext: secure,
      PushManager: missing === "PushManager" ? undefined : class {},
      matchMedia: (query) => ({
        matches: displayStandalone && query === "(display-mode: standalone)",
      }),
    },
    navigator: {
      userAgent,
      maxTouchPoints,
      standalone,
      serviceWorker: missing === "serviceWorker" ? undefined : {},
    },
    Notification: missing === "Notification" ? undefined : { permission },
  });

  test("reports insecure contexts before anything else", () => {
    const browser = env({ secure: false, userAgent: userAgents.iphone, permission: "denied" });

    expect(detectPushCapability(browser)).toBe("insecure");
  });

  test("asks iOS browsers outside standalone mode to install, even without push APIs", () => {
    const iphone = env({ userAgent: userAgents.iphone, standalone: false, missing: "PushManager" });
    const ipad = env({ userAgent: userAgents.mac, maxTouchPoints: 5 });

    expect(detectPushCapability(iphone)).toBe("ios-install-required");
    expect(detectPushCapability(ipad)).toBe("ios-install-required");
  });

  test("supports iOS in standalone mode, detected either way", () => {
    const viaNavigator = env({ userAgent: userAgents.iphone, standalone: true });
    const viaMedia = env({
      userAgent: userAgents.mac,
      maxTouchPoints: 5,
      displayStandalone: true,
    });

    expect(detectPushCapability(viaNavigator)).toBe("supported");
    expect(detectPushCapability(viaMedia)).toBe("supported");
  });

  test("reports a missing push API as unsupported", () => {
    for (const missing of ["serviceWorker", "PushManager", "Notification"] as const) {
      expect(detectPushCapability(env({ missing }))).toBe("unsupported");
    }
  });

  test("reports blocked notification permission", () => {
    expect(detectPushCapability(env({ permission: "denied" }))).toBe("denied");
  });

  test("supports capable desktop browsers, including a touchless Mac", () => {
    expect(detectPushCapability(env({ permission: "granted" }))).toBe("supported");
    expect(detectPushCapability(env({ userAgent: userAgents.mac }))).toBe("supported");
  });

  test("is unsupported without a browser", () => {
    expect(detectPushCapability()).toBe("unsupported");
  });
});
