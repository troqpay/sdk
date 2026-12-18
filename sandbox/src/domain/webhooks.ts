/**
 * Events and webhook deliveries. Each delivery carries TroqPay-Signature:
 * t=<unix>,v1=<hex>, the HMAC-SHA256 of "<t>.<raw body>" in lowercase hex,
 * keyed with the whole endpoint secret. The vectors in
 * openapi/webhook-signature-vectors.json pin it.
 */
import type { Db, Writes } from "../lib/db";
import { hmacSha256Hex, iso, newId, parseJson } from "../lib/util";
import type { DeliveryRow, WebhookEndpointRow } from "./model";

export const EVENT_TYPES = [
  "deposit.created",
  "deposit.under_review",
  "deposit.completed",
  "deposit.failed",
  "deposit.refunded",
  "deposit.expired",
  "payout.created",
  "payout.awaiting_approval",
  "payout.processing",
  "payout.under_review",
  "payout.completed",
  "payout.failed",
  "payout.refunded",
  "payout.cancelled",
  "payout.expired",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** Endpoints per account, as in production; resends per account and hour, lower in the sandbox. */
export const MAX_WEBHOOK_ENDPOINTS = 10;
export const RESENDS_PER_HOUR = 30;

/** IPv4 ranges that are not the public internet (loopback, private, link-local, reserved). */
const PRIVATE_IPV4: ReadonlyArray<readonly [number, number]> = [
  [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16], [0xac100000, 12],
  [0xc0000000, 24], [0xc0000200, 24], [0xc0a80000, 16], [0xc6120000, 15], [0xc6336400, 24], [0xcb007100, 24],
  [0xe0000000, 4], [0xf0000000, 4],
];

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/u.test(part) || Number(part) > 255)) return false;
  const value = parts.reduce((total, part) => total * 256 + Number(part), 0);
  return PRIVATE_IPV4.some(([base, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(base / 2 ** (32 - bits)));
}

/** Only global unicast IPv6 (2000::/3), without documentation, 6to4 and Teredo. */
function isPrivateIpv6(host: string): boolean {
  const [head = "", tail = ""] = host.split("::");
  const groups = [...head.split(":").filter(Boolean)];
  const rest = tail.split(":").filter(Boolean);
  const words = [...groups, ...Array(Math.max(0, 8 - groups.length - rest.length)).fill("0"), ...rest].map((word) =>
    word.includes(".") ? 0 : Number.parseInt(word, 16),
  );
  const [first = 0, second = 0] = words;
  if ((first & 0xe000) !== 0x2000) return true;
  return first === 0x2002 || (first === 0x2001 && (second === 0x0db8 || second === 0));
}

/**
 * Whether a webhook URL points at the public internet: no credentials in it,
 * no local names and no address of a private, loopback or link-local range.
 * Names are not resolved here; the Workers network does not reach private
 * networks either.
 */
export function isPublicWebhookUrl(url: URL): boolean {
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (host.startsWith("[")) return !isPrivateIpv6(host.slice(1, -1));
  if (isPrivateIpv4(host)) return false;
  if (/^\d+(\.\d+){3}$/u.test(host)) return true;
  const local = ["localhost", "local", "internal", "localdomain", "lan", "home.arpa", "intranet"];
  return host.includes(".") && !local.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

/** Retries after a failed attempt: +1, +5, +15 and +60 minutes, 5 attempts in all. */
export const RETRY_DELAYS_MS = [60_000, 300_000, 900_000, 3_600_000] as const;
export const DELIVERY_TIMEOUT_MS = 5_000;
export const SIGNATURE_TOLERANCE_SECONDS = 300;

export async function signatureHeader(secrets: readonly string[], timestamp: number, body: string): Promise<string> {
  const signatures = await Promise.all(secrets.map((secret) => hmacSha256Hex(secret, `${timestamp}.${body}`)));
  return [`t=${timestamp}`, ...signatures.map((signature) => `v1=${signature}`)].join(",");
}

/** Current secret first, then the previous one during a rotation. */
export function signingSecrets(endpoint: Pick<WebhookEndpointRow, "secret" | "previous_secret" | "previous_secret_expires_at">, now: number): string[] {
  const previous =
    endpoint.previous_secret && (endpoint.previous_secret_expires_at ?? 0) > now ? [endpoint.previous_secret] : [];
  return [endpoint.secret, ...previous];
}

export type EndpointCache = Map<string, WebhookEndpointRow[]>;

async function endpointsOf(db: Db, accountId: string, cache: EndpointCache): Promise<WebhookEndpointRow[]> {
  const cached = cache.get(accountId);
  if (cached) return cached;
  const rows = await db.all<WebhookEndpointRow>(
    "SELECT * FROM webhook_endpoints WHERE account_id = ? AND enabled = 1 AND deleted_at IS NULL",
    accountId,
  );
  cache.set(accountId, rows);
  return rows;
}

/**
 * Records an event and a pending delivery for each endpoint subscribed to its
 * type. The body is stored once: every delivery sends exactly these bytes.
 */
export async function queueEvent(
  db: Db,
  writes: Writes,
  input: {
    accountId: string;
    type: EventType;
    resourceId: string;
    data: Record<string, unknown>;
    now: number;
    cache?: EndpointCache;
  },
): Promise<string> {
  const id = newId("evt");
  const body = JSON.stringify({ id, type: input.type, createdAt: iso(input.now), livemode: false, data: input.data });
  writes.add(
    "INSERT INTO events (id, account_id, type, resource_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    id,
    input.accountId,
    input.type,
    input.resourceId,
    body,
    input.now,
  );
  for (const endpoint of await endpointsOf(db, input.accountId, input.cache ?? new Map())) {
    if (!parseJson<string[]>(endpoint.events, []).includes(input.type)) continue;
    addDelivery(writes, { eventId: id, accountId: input.accountId, endpointId: endpoint.id, attempt: 1, at: input.now });
  }
  return id;
}

export function addDelivery(
  writes: Writes,
  input: { eventId: string; accountId: string; endpointId: string; attempt: number; at: number; createdAt?: number },
): string {
  const id = newId("dlv");
  writes.add(
    `INSERT INTO deliveries (id, event_id, account_id, endpoint_id, attempt, status, created_at, next_attempt_at)
     VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    id,
    input.eventId,
    input.accountId,
    input.endpointId,
    input.attempt,
    input.createdAt ?? input.at,
    input.at,
  );
  return id;
}

type DueDelivery = DeliveryRow &
  Pick<WebhookEndpointRow, "url" | "secret" | "previous_secret" | "previous_secret_expires_at" | "enabled" | "deleted_at"> & {
    body: string;
  };

/**
 * Sends due deliveries, at most `limit` (one subrequest each), so a clock
 * invocation stays within the platform's subrequest limit.
 */
export async function deliverDue(
  db: Db,
  writes: Writes,
  input: { now: number; limit: number; fetch: typeof fetch; allowPrivateUrls?: boolean },
): Promise<number> {
  const due = await db.all<DueDelivery>(
    `SELECT d.*, e.body, w.url, w.secret, w.previous_secret, w.previous_secret_expires_at, w.enabled, w.deleted_at
     FROM deliveries d
     JOIN events e ON e.id = d.event_id
     JOIN webhook_endpoints w ON w.id = d.endpoint_id
     WHERE d.status = 'pending' AND d.next_attempt_at <= ?
     ORDER BY d.next_attempt_at LIMIT ?`,
    input.now,
    input.limit,
  );
  await Promise.all(
    due.map(async (delivery) => {
      // An endpoint saved before the address rule is not called either.
      const blocked = !input.allowPrivateUrls && !isPublicWebhookUrl(new URL(delivery.url));
      if (delivery.enabled !== 1 || delivery.deleted_at !== null || blocked) {
        writes.add("UPDATE deliveries SET status = 'failed', next_attempt_at = NULL WHERE id = ?", delivery.id);
        return;
      }
      const timestamp = Math.floor(input.now / 1000);
      const headers = {
        "content-type": "application/json",
        "troqpay-signature": await signatureHeader(signingSecrets(delivery, input.now), timestamp, delivery.body),
        "user-agent": "TroqPay-Webhooks/1.0",
      };
      let status: number | null = null;
      try {
        const response = await input.fetch(delivery.url, {
          method: "POST",
          headers,
          body: delivery.body,
          redirect: "manual",
          signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        });
        status = response.status;
        await response.body?.cancel();
      } catch {
        status = null;
      }
      const ok = status !== null && status >= 200 && status < 300;
      const retryDelay = RETRY_DELAYS_MS[delivery.attempt - 1];
      const nextAt = !ok && retryDelay !== undefined ? input.now + retryDelay : null;
      writes.add(
        `UPDATE deliveries SET status = ?, response_status = ?, request_headers = ?, request_body = ?, next_attempt_at = ?
         WHERE id = ?`,
        ok ? "succeeded" : "failed",
        status,
        JSON.stringify(headers),
        delivery.body,
        nextAt,
        delivery.id,
      );
      if (ok) {
        writes.add(
          "UPDATE accounts SET first_webhook_ok_at = COALESCE(first_webhook_ok_at, ?) WHERE id = ?",
          input.now,
          delivery.account_id,
        );
      } else if (nextAt !== null) {
        addDelivery(writes, {
          eventId: delivery.event_id,
          accountId: delivery.account_id,
          endpointId: delivery.endpoint_id,
          attempt: delivery.attempt + 1,
          at: nextAt,
          createdAt: input.now,
        });
      }
    }),
  );
  return due.length;
}
