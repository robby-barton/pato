/**
 * Web Push for `pato ui`: VAPID keypair management, the subscription store, and delivery.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as webPush from "web-push";
import { z } from "zod";
import { getDefaultGlobalConfigPath } from "../config.ts";

const DEFAULT_SUBJECT = "mailto:notifications@usepato.ai";
const SEND_TIMEOUT_MS = 10_000;

export const PushSubscribeBodySchema = z.object({
  endpoint: z
    .string()
    .url()
    .regex(/^https?:\/\//i, "Endpoint must be an http(s) URL"),
  expirationTime: z.number().nullable().optional(),
  keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
});

export const PushUnsubscribeBodySchema = z.object({ endpoint: z.string().min(1) });

export const PushTestBodySchema = z.object({ endpoint: z.string().min(1).optional() });

const VapidFileSchema = z.object({
  subject: z.string().min(1),
  publicKey: z.string().min(1),
  privateKey: z.string().min(1),
});

const SubscriptionRecordSchema = z.object({
  endpoint: z.string().min(1),
  keys: z.object({ p256dh: z.string().min(1), auth: z.string().min(1) }),
  createdAt: z.string().min(1),
  userAgent: z.string().optional(),
});

export type PushSubscriptionRecord = z.infer<typeof SubscriptionRecordSchema>;

export interface PushNotificationPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

export interface PushDeliveryResult {
  sent: number;
  /** Every rejected delivery, including those that led to pruning. */
  failed: number;
  /** Expired or revoked subscriptions (HTTP 404/410) removed from the store. */
  pruned: number;
}

export type PushSender = (
  subscription: webPush.PushSubscription,
  payload: string,
  options: webPush.RequestOptions,
) => Promise<unknown>;

export interface UiPushServiceOptions {
  vapidPath?: string;
  subscriptionsPath?: string;
  /** VAPID subject; overrides the persisted one. */
  subject?: string;
  sendNotification?: PushSender;
  warn?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
}

export type UiPushService = ReturnType<typeof createUiPushService>;

/** Reads and validates a JSON file, or returns `null` when it does not exist. */
function readJsonFile<T>(path: string, schema: z.ZodType<T>): T | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  // A corrupt file throws rather than being silently replaced with new keys or an empty list.
  return schema.parse(JSON.parse(raw));
}

/** Atomically writes `value` as JSON, readable by the owner only. */
function writePrivateJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmpPath = `${path}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  // `mode` is ignored for a leftover tmp file and is subject to the umask.
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, path);
}

export function createUiPushService(options: UiPushServiceOptions = {}) {
  const configDir = dirname(getDefaultGlobalConfigPath(options.env));
  const vapidPath = options.vapidPath ?? join(configDir, "push-vapid.json");
  const subscriptionsPath = options.subscriptionsPath ?? join(configDir, "push-subscriptions.json");
  const sender: PushSender = options.sendNotification ?? webPush.sendNotification;
  const warn = options.warn ?? ((message: string) => console.error(message));

  function loadVapidDetails(): z.infer<typeof VapidFileSchema> {
    let details = readJsonFile(vapidPath, VapidFileSchema);
    if (!details) {
      details = {
        subject: options.subject ?? DEFAULT_SUBJECT,
        ...webPush.generateVAPIDKeys(),
      };
      writePrivateJsonFile(vapidPath, details);
    }
    return { ...details, subject: options.subject ?? details.subject };
  }

  function listSubscriptions(): PushSubscriptionRecord[] {
    return readJsonFile(subscriptionsPath, z.array(SubscriptionRecordSchema)) ?? [];
  }

  function unsubscribe(endpoint: string): boolean {
    const records = listSubscriptions();
    const remaining = records.filter((record) => record.endpoint !== endpoint);
    if (remaining.length === records.length) return false;
    writePrivateJsonFile(subscriptionsPath, remaining);
    return true;
  }

  return {
    getPublicKey: (): string => loadVapidDetails().publicKey,

    listSubscriptions,

    hasSubscriptions: (): boolean => listSubscriptions().length > 0,

    subscribe(
      input: z.infer<typeof PushSubscribeBodySchema>,
      userAgent?: string,
    ): { subscription: PushSubscriptionRecord; created: boolean } {
      const records = listSubscriptions();
      const index = records.findIndex((record) => record.endpoint === input.endpoint);
      const existing = records[index];
      const subscription: PushSubscriptionRecord = {
        endpoint: input.endpoint,
        keys: { p256dh: input.keys.p256dh, auth: input.keys.auth },
        createdAt: existing?.createdAt ?? new Date().toISOString(),
        userAgent: userAgent ?? existing?.userAgent,
      };
      if (existing) records[index] = subscription;
      else records.push(subscription);
      writePrivateJsonFile(subscriptionsPath, records);
      return { subscription, created: !existing };
    },

    unsubscribe,

    /** Delivery failures are counted and logged, never thrown. */
    async sendNotification(
      payload: PushNotificationPayload,
      targetEndpoint?: string,
    ): Promise<PushDeliveryResult> {
      const vapidDetails = loadVapidDetails();
      const targets = listSubscriptions().filter(
        (record) => targetEndpoint === undefined || record.endpoint === targetEndpoint,
      );
      const body = JSON.stringify(payload);
      const result: PushDeliveryResult = { sent: 0, failed: 0, pruned: 0 };

      await Promise.all(
        targets.map(async ({ endpoint, keys }) => {
          try {
            await sender({ endpoint, keys }, body, { vapidDetails, timeout: SEND_TIMEOUT_MS });
            result.sent++;
          } catch (err) {
            result.failed++;
            const status = (err as { statusCode?: number }).statusCode;
            if (status === 404 || status === 410) {
              if (unsubscribe(endpoint)) result.pruned++;
              return;
            }
            // Only the host: the full endpoint is a capability URL and should not be logged.
            const host = URL.parse(endpoint)?.host ?? "unknown host";
            const reason = err instanceof Error ? err.message : String(err);
            const code = status === undefined ? "" : ` (HTTP ${status})`;
            warn(`Push delivery to ${host} failed${code}: ${reason}`);
          }
        }),
      );
      return result;
    },
  };
}
