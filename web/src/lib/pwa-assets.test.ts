import { describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";

const read = (path: string) => Bun.file(new URL(`../../${path}`, import.meta.url));

const indexHtml = await read("index.html").text();
const swSource = await read("public/sw.js").text();
const ORIGIN = "https://pato.example.ts.net";

describe("manifest.webmanifest", () => {
  test("describes a standalone Pato app with both PNG icons", async () => {
    expect(await read("public/manifest.webmanifest").json()).toEqual({
      name: "Pato",
      short_name: "Pato",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#0f172a",
      theme_color: "#0f172a",
      icons: [
        { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
        { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
      ],
    });
  });
});

describe("PNG icons", () => {
  test.each([
    ["icon-192.png", 192],
    ["icon-512.png", 512],
    ["apple-touch-icon.png", 180],
  ])("%s is a complete %ipx square PNG", async (name, size) => {
    const png = Buffer.from(await read(`public/icons/${name}`).arrayBuffer());

    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(png.toString("ascii", 12, 16)).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(size);
    expect(png.readUInt32BE(20)).toBe(size);
    // 8-bit RGB: one filter byte plus three bytes per pixel on every row.
    const idatStart = png.indexOf("IDAT") + 4;
    const idat = png.subarray(idatStart, idatStart + png.readUInt32BE(idatStart - 8));
    expect(inflateSync(idat).length).toBe(size * (1 + size * 3));
    expect(png.toString("ascii", png.length - 8, png.length - 4)).toBe("IEND");
  });
});

describe("index.html", () => {
  test("declares the PWA links and iOS meta tags in <head>", () => {
    const head = indexHtml.match(/<head>([\s\S]*?)<\/head>/)?.[1];

    for (const tag of [
      '<link rel="icon" type="image/svg+xml" href="/favicon.svg" />',
      '<link rel="manifest" href="/manifest.webmanifest" />',
      '<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />',
      '<meta name="apple-mobile-web-app-capable" content="yes" />',
      '<meta name="apple-mobile-web-app-title" content="Pato" />',
      '<meta name="theme-color" content="#0f172a" />',
    ]) {
      expect(head).toContain(tag);
    }
    expect(head).toMatch(/<meta\s+name="viewport"\s+content="[^"]*maximum-scale=1\.0[^"]*"/);
  });
});

type Listener = (event: object) => void;

interface FakeClient {
  url: string;
  focus: () => Promise<unknown>;
  navigate?: (url: string) => Promise<unknown>;
}

/** Evaluates the real sw.js against a recording stand-in for the worker global scope. */
function loadWorker(windows: FakeClient[] = []) {
  const listeners: Record<string, Listener> = {};
  const shown: unknown[][] = [];
  const opened: string[] = [];
  const queries: unknown[] = [];
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: Listener) => {
      listeners[type] = listener;
    },
    registration: {
      showNotification: async (...args: unknown[]) => {
        shown.push(args);
      },
    },
    clients: {
      matchAll: async (query: unknown) => {
        queries.push(query);
        return windows;
      },
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
  };
  new Function("self", swSource)(self);

  /** Fires an event and awaits everything passed to `waitUntil`. */
  const dispatch = async (type: string, event: object) => {
    const pending: Promise<unknown>[] = [];
    listeners[type]!({ ...event, waitUntil: (p: Promise<unknown>) => pending.push(p) });
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
  };

  return { listeners, shown, opened, queries, dispatch };
}

describe("sw.js", () => {
  test("listens only for push and notificationclick, without caching", () => {
    expect(Object.keys(loadWorker().listeners)).toEqual(["push", "notificationclick"]);
    expect(swSource).not.toContain("caches");
  });

  test("shows the notification described by the push payload", async () => {
    const worker = loadWorker();
    const payload = {
      title: "Run failed",
      body: "acme/api: add login",
      url: "/#/runs/run-42",
      tag: "pato-run-run-42-failed",
    };

    await worker.dispatch("push", { data: { json: () => payload } });

    expect(worker.shown).toEqual([
      [
        "Run failed",
        {
          body: "acme/api: add login",
          tag: "pato-run-run-42-failed",
          icon: "/icons/icon-192.png",
          data: { url: "/#/runs/run-42" },
        },
      ],
    ]);
  });

  test.each([
    ["no data", null],
    [
      "malformed JSON",
      {
        json: () => JSON.parse("{oops"),
      },
    ],
    ["a null payload", { json: () => null }],
    ["an empty object", { json: () => ({}) }],
  ])("falls back to safe defaults for %s", async (_label, data) => {
    const worker = loadWorker();

    await worker.dispatch("push", { data });

    expect(worker.shown).toEqual([
      [
        "Pato",
        { body: "Run update", tag: undefined, icon: "/icons/icon-192.png", data: { url: "/#/" } },
      ],
    ]);
  });

  const click = (url?: string) => {
    const notification = {
      closed: false,
      data: url ? { url } : undefined,
      close() {
        this.closed = true;
      },
    };
    return { notification };
  };

  const fakeClient = (url: string, calls: string[], navigate = true): FakeClient => ({
    url,
    focus: async () => calls.push(`focus ${url}`),
    navigate: navigate
      ? async (target: string) => calls.push(`navigate ${url} -> ${target}`)
      : undefined,
  });

  test("focuses and navigates an existing same-origin window", async () => {
    const calls: string[] = [];
    const worker = loadWorker([
      fakeClient("https://other.example/", calls),
      fakeClient(`${ORIGIN}/#/`, calls),
    ]);
    const event = click("/#/runs/run-42");

    await worker.dispatch("notificationclick", event);

    expect(event.notification.closed).toBe(true);
    expect(worker.queries).toEqual([{ type: "window", includeUncontrolled: true }]);
    expect(calls).toEqual([
      `focus ${ORIGIN}/#/`,
      `navigate ${ORIGIN}/#/ -> ${ORIGIN}/#/runs/run-42`,
    ]);
    expect(worker.opened).toEqual([]);
  });

  test("only focuses a window that cannot navigate", async () => {
    const calls: string[] = [];
    const worker = loadWorker([fakeClient(`${ORIGIN}/#/`, calls, false)]);

    await worker.dispatch("notificationclick", click("/#/runs/run-42"));

    expect(calls).toEqual([`focus ${ORIGIN}/#/`]);
    expect(worker.opened).toEqual([]);
  });

  test("opens a new window when navigating an uncontrolled window is rejected", async () => {
    const worker = loadWorker([
      {
        url: `${ORIGIN}/#/`,
        focus: async () => {},
        navigate: () => Promise.reject(new TypeError("not controlled")),
      },
    ]);

    await worker.dispatch("notificationclick", click("/#/runs/run-42"));

    expect(worker.opened).toEqual([`${ORIGIN}/#/runs/run-42`]);
  });

  test("opens a new window when no same-origin window exists", async () => {
    const calls: string[] = [];
    const worker = loadWorker([fakeClient("https://other.example/", calls)]);

    await worker.dispatch("notificationclick", click("/#/runs/run-7"));
    await worker.dispatch("notificationclick", click());

    expect(calls).toEqual([]);
    expect(worker.opened).toEqual([`${ORIGIN}/#/runs/run-7`, `${ORIGIN}/#/`]);
  });
});
