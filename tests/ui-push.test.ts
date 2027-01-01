import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createUiPushService,
  type PushSender,
  PushSubscribeBodySchema,
  PushTestBodySchema,
  PushUnsubscribeBodySchema,
  type UiPushServiceOptions,
} from "../src/ui/push.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pato-ui-push-"));
  tempDirs.push(dir);
  return dir;
}

function setup(options: UiPushServiceOptions = {}) {
  const dir = tempDir();
  const paths = {
    vapidPath: join(dir, "push-vapid.json"),
    subscriptionsPath: join(dir, "push-subscriptions.json"),
  };
  const create = () => createUiPushService({ ...paths, ...options });
  return { dir, ...paths, create, service: create() };
}

function input(name: string) {
  return {
    endpoint: `https://push.example.com/send/${name}`,
    keys: { p256dh: `p256dh-${name}`, auth: `auth-${name}` },
  };
}

function httpError(statusCode: number): Error {
  return Object.assign(new Error("Received unexpected response code"), { statusCode });
}

const mode = (path: string) => statSync(path).mode & 0o777;
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf-8"));

describe("VAPID keys", () => {
  test("are generated once, persisted privately, and stable across instances", () => {
    const { dir, vapidPath, create, service } = setup();

    const publicKey = service.getPublicKey();

    // An uncompressed P-256 point is 65 bytes.
    expect(Buffer.from(publicKey, "base64url")).toHaveLength(65);
    const stored = readJson(vapidPath);
    expect(stored.subject).toBe("mailto:notifications@usepato.ai");
    expect(stored.publicKey).toBe(publicKey);
    expect(Buffer.from(stored.privateKey, "base64url")).toHaveLength(32);
    expect(mode(vapidPath)).toBe(0o600);
    expect(create().getPublicKey()).toBe(publicKey);
    expect(readJson(vapidPath)).toEqual(stored);
    expect(readdirSync(dir)).toEqual(["push-vapid.json"]);
  });

  test("a corrupt key file is reported instead of being replaced", () => {
    const { vapidPath, service } = setup();
    writeFileSync(vapidPath, "{not json");

    expect(() => service.getPublicKey()).toThrow();
    expect(readFileSync(vapidPath, "utf-8")).toBe("{not json");
  });

  test("default paths live under XDG_CONFIG_HOME/pato", () => {
    const xdg = tempDir();
    const service = createUiPushService({ env: { XDG_CONFIG_HOME: xdg } });

    service.getPublicKey();
    service.subscribe(input("xdg"));

    expect(readdirSync(join(xdg, "pato")).sort()).toEqual([
      "push-subscriptions.json",
      "push-vapid.json",
    ]);
  });
});

describe("subscription store", () => {
  test("is empty without a file", () => {
    const { service } = setup();

    expect(service.listSubscriptions()).toEqual([]);
    expect(service.hasSubscriptions()).toBe(false);
    expect(service.unsubscribe("https://push.example.com/send/none")).toBe(false);
  });

  test("adds, dedupes by endpoint, and removes records", () => {
    const { subscriptionsPath, create, service } = setup();

    const first = service.subscribe(input("phone"), "iPhone");
    service.subscribe(input("laptop"));

    expect(first.created).toBe(true);
    expect(first.subscription).toEqual({
      ...input("phone"),
      createdAt: expect.any(String),
      userAgent: "iPhone",
    });
    expect(mode(subscriptionsPath)).toBe(0o600);
    expect(service.hasSubscriptions()).toBe(true);

    // Backdate so a regenerated createdAt cannot match by coincidence.
    const createdAt = "2020-01-02T03:04:05.000Z";
    const records = readJson(subscriptionsPath);
    records[0].createdAt = createdAt;
    writeFileSync(subscriptionsPath, JSON.stringify(records));

    const keys = { p256dh: "rotated-p256dh", auth: "rotated-auth" };
    const second = service.subscribe({ ...input("phone"), keys }, "iPad");

    expect(second.created).toBe(false);
    expect(create().listSubscriptions()).toEqual([
      { endpoint: input("phone").endpoint, keys, createdAt, userAgent: "iPad" },
      { ...input("laptop"), createdAt: expect.any(String) },
    ]);

    expect(service.unsubscribe(input("phone").endpoint)).toBe(true);
    expect(service.unsubscribe(input("phone").endpoint)).toBe(false);
    expect(
      create()
        .listSubscriptions()
        .map((s) => s.endpoint),
    ).toEqual([input("laptop").endpoint]);
    expect(mode(subscriptionsPath)).toBe(0o600);
  });
});

describe("delivery", () => {
  const payload = { title: "Run failed", body: "repo: fix it", url: "/runs/x", tag: "pato-x" };

  function recordingSetup(failures: Record<string, Error> = {}) {
    const calls: Parameters<PushSender>[] = [];
    const warnings: string[] = [];
    const context = setup({
      warn: (message) => warnings.push(message),
      sendNotification: async (...args) => {
        calls.push(args);
        const failure = failures[args[0].endpoint.split("/").pop()!];
        if (failure) throw failure;
      },
    });
    const endpoints = () => context.service.listSubscriptions().map((s) => s.endpoint);
    return { ...context, calls, warnings, endpoints };
  }

  test("broadcasts the JSON payload with the persisted VAPID details", async () => {
    const { service, vapidPath, calls } = recordingSetup();
    service.subscribe(input("phone"));
    service.subscribe(input("laptop"));

    expect(await service.sendNotification(payload)).toEqual({ sent: 2, failed: 0, pruned: 0 });

    expect(calls.map(([subscription]) => subscription)).toEqual([input("phone"), input("laptop")]);
    for (const [, body, options] of calls) {
      expect(JSON.parse(body)).toEqual(payload);
      expect(options.vapidDetails).toEqual(readJson(vapidPath));
    }
  });

  test("targets a single endpoint", async () => {
    const { service, calls } = recordingSetup();
    service.subscribe(input("phone"));
    service.subscribe(input("laptop"));

    const result = await service.sendNotification(payload, input("laptop").endpoint);

    expect(result).toEqual({ sent: 1, failed: 0, pruned: 0 });
    expect(calls.map(([s]) => s.endpoint)).toEqual([input("laptop").endpoint]);
    expect(await service.sendNotification(payload, "https://push.example.com/unknown")).toEqual({
      sent: 0,
      failed: 0,
      pruned: 0,
    });
    expect(calls).toHaveLength(1);
  });

  test("prunes 404 and 410 subscriptions and logs other failures", async () => {
    const { service, warnings, endpoints } = recordingSetup({
      missing: httpError(404),
      gone: httpError(410),
      broken: httpError(500),
      offline: new Error("connect ECONNREFUSED"),
    });
    for (const name of ["ok", "missing", "gone", "broken", "offline"]) {
      service.subscribe(input(name));
    }

    expect(await service.sendNotification(payload)).toEqual({ sent: 1, failed: 4, pruned: 2 });

    expect(endpoints()).toEqual(["ok", "broken", "offline"].map((name) => input(name).endpoint));
    expect(warnings.sort()).toEqual([
      "Push delivery to push.example.com failed (HTTP 500): Received unexpected response code",
      "Push delivery to push.example.com failed: connect ECONNREFUSED",
    ]);
  });
});

describe("request schemas", () => {
  test("subscribe requires an http(s) endpoint and both keys", () => {
    const valid = { ...input("phone"), expirationTime: null };
    expect(PushSubscribeBodySchema.safeParse(valid).success).toBe(true);
    for (const invalid of [
      { ...valid, endpoint: "ftp://push.example.com/x" },
      { ...valid, endpoint: "not a url" },
      { ...valid, keys: { p256dh: "", auth: "a" } },
      { ...valid, keys: { p256dh: "p" } },
    ]) {
      expect(PushSubscribeBodySchema.safeParse(invalid).success).toBe(false);
    }
  });

  test("unsubscribe requires an endpoint while test makes it optional", () => {
    expect(PushUnsubscribeBodySchema.safeParse({}).success).toBe(false);
    expect(PushUnsubscribeBodySchema.safeParse({ endpoint: "" }).success).toBe(false);
    expect(PushTestBodySchema.safeParse({}).success).toBe(true);
    expect(PushTestBodySchema.safeParse({ endpoint: "" }).success).toBe(false);
  });
});
