import { afterEach, describe, expect, test } from "bun:test";
import { createElement, type MouseEvent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { parseHashRoute } from "../lib/router.ts";
import { AppHeader, AppHeaderBrand, PATO_DUCK_ASCII } from "./AppHeader.tsx";
import { enablePushNotifications, PushNotificationsPanel } from "./PushNotificationsControl.tsx";

const DUCK_LINES = ["    __", "  <(o )___", "   ( ._> /", "    `---'"];
const RUN_HASH = "#/runs/20260101-abc";

function renderHeader(hash: string): string {
  return renderToStaticMarkup(
    createElement(AppHeader, {
      route: parseHashRoute(hash),
      refreshKey: 0,
      onRefresh: () => {},
      streamStatus: "live",
    }),
  );
}

function unescapeHtml(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
}

describe("AppHeader brand markup", () => {
  test("wraps the duck and title in a link to Mission Control", () => {
    const html = renderHeader(RUN_HASH);
    const brand = /<a href="#\/" class="([^"]*)">(<pre[\s\S]*?)<\/a>/.exec(html);
    expect(brand?.[1]).toContain("cursor-pointer");
    expect(brand?.[1]).toContain("hover:bg-accent/50");
    expect(brand?.[1]).toContain("focus-visible:ring-2");
    expect(brand?.[2]).toContain(">Pato</span>");
    expect(brand?.[2]).toContain(">control plane</span>");
  });

  test("renders the decorative ASCII duck with its whitespace intact", () => {
    const pre = /<pre aria-hidden="true" class="([^"]*)">([\s\S]*?)<\/pre>/.exec(
      renderHeader("#/"),
    );
    for (const name of [
      "shrink-0",
      "select-none",
      "whitespace-pre",
      "leading-[1.15]",
      "font-mono",
      "text-[9px]",
    ]) {
      expect(pre?.[1]).toContain(name);
    }
    expect(unescapeHtml(pre?.[2] ?? "").split("\n")).toEqual(DUCK_LINES);
    expect(PATO_DUCK_ASCII.split("\n")).toEqual(DUCK_LINES);
  });

  test("keeps the breadcrumb, indicators, and Refresh button", () => {
    const html = renderHeader(RUN_HASH);
    expect(html).toContain('aria-label="Breadcrumb"');
    expect(html).toMatch(/aria-label="Breadcrumb"[^>]*><a href="#\/"[^>]*>Tasks<\/a>/);
    expect(html).toContain("20260101-abc");
    expect(html).toContain("Live");
    expect(html).toContain("Checking API");
    expect(html).toContain("Refresh</span></button>");
  });
});

describe("AppHeader primary navigation", () => {
  function primaryLinks(hash: string) {
    const nav = /<nav aria-label="Primary"[^>]*>([\s\S]*?)<\/nav>/.exec(renderHeader(hash))?.[1];
    return [...(nav ?? "").matchAll(/<a ([^>]*)>([^<]*)<\/a>/g)].map(([, attributes, label]) => ({
      label,
      href: /href="([^"]*)"/.exec(attributes ?? "")?.[1],
      current: /aria-current="([^"]*)"/.exec(attributes ?? "")?.[1] ?? null,
    }));
  }

  test.each([
    ["#/", "Tasks"],
    ["#/runs/123", "Tasks"],
    ["#/chats", "Chats"],
    ["#/chats/abc", "Chats"],
    ["#/discussions", "Chats"],
    ["#/discussions/abc", "Chats"],
  ])("on %s marks only %s as the current page", (hash, active) => {
    expect(primaryLinks(hash)).toEqual(
      [
        { label: "Tasks", href: "#/" },
        { label: "Chats", href: "#/chats" },
      ].map((link) => ({ ...link, current: link.label === active ? "page" : null })),
    );
  });
});

describe("AppHeader responsive markup", () => {
  function classesOf(html: string, pattern: RegExp): string[] {
    return pattern.exec(html)?.[1]?.split(" ") ?? [];
  }

  test("sticks to the top with safe-area insets and a centred 1600px bar", () => {
    const html = renderHeader("#/");
    const header = classesOf(html, /^<header class="([^"]*)"/);
    for (const name of ["sticky", "top-0", "z-30", "safe-pt", "safe-px", "bg-card/95"]) {
      expect(header).toContain(name);
    }
    const bar = classesOf(html, /^<header [^>]*><div class="([^"]*)"/);
    for (const name of ["mx-auto", "w-full", "max-w-[1600px]", "flex-wrap", "px-3", "lg:px-6"]) {
      expect(bar).toContain(name);
    }
    // `safe-px` here would clash with the bar's own horizontal padding.
    expect(bar).not.toContain("safe-px");
  });

  test("hides the brand subtitle below sm", () => {
    const subtitle = classesOf(renderHeader("#/"), /<span class="([^"]*)">control plane</);
    expect(subtitle).toContain("hidden");
    expect(subtitle).toContain("sm:inline");
  });

  test("compacts the indicators to titled dots below md", () => {
    const html = renderHeader("#/");
    for (const label of ["Live", "Checking API"]) {
      const output = new RegExp(
        `<output title="${label}"[^>]*><span class="([^"]*)"></span><span class="sr-only md:not-sr-only">${label}</span></output>`,
      );
      expect(classesOf(html, output)).toContain("shrink-0");
    }
  });

  test("compacts Refresh to a titled icon below sm", () => {
    const html = renderHeader("#/");
    expect(html).toMatch(
      /<button [^>]*title="Refresh"[^>]*><svg [\s\S]*?<\/svg><span class="sr-only sm:not-sr-only">Refresh<\/span><\/button>/,
    );
  });

  test("wraps the breadcrumb to its own row below md and truncates the run ID", () => {
    const html = renderHeader(RUN_HASH);
    const nav = classesOf(html, /<nav aria-label="Breadcrumb" class="([^"]*)"/);
    for (const name of [
      "order-last",
      "basis-full",
      "min-w-0",
      "md:order-none",
      "md:basis-auto",
      "md:flex-1",
      "md:w-0",
    ]) {
      expect(nav).toContain(name);
    }
    expect(html).toContain('<span data-mono="true" class="truncate">20260101-abc</span>');
  });
});

describe("AppHeader brand click", () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    globalThis.window = originalWindow;
  });

  function click(init: Partial<MouseEvent> = {}) {
    const location = { hash: RUN_HASH };
    globalThis.window = { location } as unknown as typeof globalThis.window;
    let navigations = 0;
    const brand = AppHeaderBrand({ onNavigate: () => navigations++ });
    brand.props.onClick({
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      ...init,
    });
    return { route: parseHashRoute(location.hash), navigations };
  }

  test("navigates from a run detail view back to Mission Control", () => {
    expect(click()).toEqual({ route: { view: "runs" }, navigations: 1 });
  });

  test.each([
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
    { altKey: true },
    { button: 1 },
  ])("leaves modified or non-primary clicks to the browser: %o", (init) => {
    expect(click(init)).toEqual({
      route: { view: "run", runId: "20260101-abc" },
      navigations: 0,
    });
  });
});

describe("AppHeader notifications trigger", () => {
  test("renders a compact popover button without a browser, initially not enabled", () => {
    const html = renderHeader("#/");
    const button = /<button [^>]*title="Notifications"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0];
    expect(button).toContain('aria-label="Notifications"');
    expect(button).toContain('aria-haspopup="dialog"');
    expect(button).toContain('<span class="sr-only sm:not-sr-only">Notifications</span>');
    expect(button).not.toContain("bg-emerald-400");
  });
});

describe("PushNotificationsPanel", () => {
  type PanelProps = Parameters<typeof PushNotificationsPanel>[0];

  function renderPanel(props: Partial<PanelProps>): string {
    return renderToStaticMarkup(
      createElement(PushNotificationsPanel, {
        capability: "supported",
        subscribed: false,
        busy: null,
        error: null,
        feedback: null,
        onEnable: () => {},
        onTest: () => {},
        onDisable: () => {},
        ...props,
      }),
    );
  }

  test.each([
    ["insecure", "require HTTPS. Open Pato over a secure origin, e.g. via tailscale serve."],
    [
      "ios-install-required",
      "Tap Share → Add to Home Screen, then open Pato from your Home Screen to enable notifications.",
    ],
    ["unsupported", "This browser does not support Web Push notifications."],
    ["denied", "blocked. Allow them in your site or app settings"],
  ] as const)("explains the %s state without offering actions", (capability, hint) => {
    const html = renderPanel({ capability });
    expect(html).toContain(hint);
    expect(html).not.toContain("<button");
  });

  test("offers to enable when supported but not subscribed", () => {
    const html = renderPanel({});
    expect(html).toContain("Enable notifications</button>");
    expect(html).not.toContain("Send test");
    expect(html).not.toContain('role="alert"');
  });

  test("offers test and disable when subscribed", () => {
    const html = renderPanel({ subscribed: true, feedback: "Test notification sent." });
    expect(html).toContain(">Enabled</span>");
    expect(html).toContain("Send test</button>");
    expect(html).toContain("Disable</button>");
    expect(html).toContain(">Test notification sent.</output>");
    expect(html).not.toContain("Enable notifications");
  });

  test.each([
    ["enable", false, "Enabling…", 1],
    ["test", true, "Sending…", 2],
    ["disable", true, "Disabling…", 2],
  ] as const)("disables the buttons while %s is in flight", (busy, subscribed, label, buttons) => {
    const html = renderPanel({ busy, subscribed });
    expect(html).toContain(`${label}</button>`);
    expect(html.match(/<button [^>]*disabled=""/g)).toHaveLength(buttons);
  });

  test("reports a failure inline as an alert", () => {
    const html = renderPanel({ subscribed: true, error: "Push service unavailable" });
    expect(html).toMatch(/<p role="alert"[^>]*>Push service unavailable<\/p>/);
  });
});

describe("enablePushNotifications", () => {
  const originals = ["window", "navigator", "Notification", "fetch"].map(
    (name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );

  afterEach(() => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });

  function fakeBrowser({
    permission = "granted" as NotificationPermission,
    subscribeStatus = 201,
  } = {}) {
    const calls: string[] = [];
    let posted: unknown;
    const subscription = {
      endpoint: "https://push.example/abc",
      toJSON: () => ({
        endpoint: "https://push.example/abc",
        keys: { p256dh: "public-p256dh", auth: "secret-auth" },
      }),
      unsubscribe: async () => {
        calls.push("unsubscribe");
        return true;
      },
    };
    let current: typeof subscription | null = null;
    const registration = {
      pushManager: {
        getSubscription: async () => current,
        subscribe: async (options: PushSubscriptionOptionsInit) => {
          const key = Array.from(options.applicationServerKey as Uint8Array);
          calls.push(`subscribe ${options.userVisibleOnly} ${key}`);
          current = subscription;
          return subscription;
        },
      },
    };
    const globals = {
      window: {},
      navigator: {
        serviceWorker: {
          register: async (url: string) => calls.push(`register ${url}`),
          ready: Promise.resolve(registration),
          getRegistration: async () => registration,
        },
      },
      Notification: {
        requestPermission: async () => {
          calls.push("requestPermission");
          return permission;
        },
      },
      fetch: async (path: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (path === "/api/push/public-key") {
          // base64url for the bytes 251, 255, 254.
          return Response.json({ enabled: true, publicKey: "-__-" });
        }
        posted = JSON.parse(String(init?.body));
        return Response.json({ error: "Store is read-only" }, { status: subscribeStatus });
      },
    };
    for (const [name, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    return { calls, posted: () => posted };
  }

  test("prompts synchronously, then registers, subscribes, and saves", async () => {
    const browser = fakeBrowser();
    const enabling = enablePushNotifications();
    // Before any await: iOS Safari drops the user gesture otherwise.
    expect(browser.calls).toEqual(["requestPermission"]);

    expect(await enabling).toBe("https://push.example/abc");
    expect(browser.calls).toEqual([
      "requestPermission",
      "GET /api/push/public-key",
      "register /sw.js",
      "subscribe true 251,255,254",
      "POST /api/push/subscribe",
    ]);
    expect(browser.posted()).toEqual({
      endpoint: "https://push.example/abc",
      keys: { p256dh: "public-p256dh", auth: "secret-auth" },
    });
  });

  test.each(["denied", "default"] as const)("stops when permission is %s", async (permission) => {
    const browser = fakeBrowser({ permission });
    expect(await enablePushNotifications()).toBeNull();
    expect(browser.calls).toEqual(["requestPermission"]);
  });

  test("drops the browser subscription when the server cannot save it", async () => {
    const browser = fakeBrowser({ subscribeStatus: 500 });
    await expect(enablePushNotifications()).rejects.toThrow("Store is read-only");
    expect(browser.calls.slice(-2)).toEqual(["POST /api/push/subscribe", "unsubscribe"]);
  });
});
