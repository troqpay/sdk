/** Webhook endpoints, events, deliveries and resend. */
import type { Hono } from "hono";
import { z } from "zod";

import {
  serializeDelivery,
  serializeWebhookEndpoint,
  type DeliveryRow,
  type EventRow,
  type WebhookEndpointRow,
} from "../domain/model";
import { addDelivery, EVENT_TYPES, isPublicWebhookUrl, MAX_WEBHOOK_ENDPOINTS, RESENDS_PER_HOUR } from "../domain/webhooks";
import { stellarMode } from "../env";
import { auth, consumeWindow, idempotent, parseQuery, readBody, wakeClock, type AppEnv, type Ctx } from "../http";
import { Writes } from "../lib/db";
import { conflict, invalidField, notFound } from "../lib/errors";
import { page, pageFilters, pageQuery } from "../lib/pagination";
import { iso, newId, parseJson, randomBytes, toHex } from "../lib/util";

const ROTATION_OVERLAP_MS = 24 * 60 * 60_000;

const eventTypes = z.array(z.enum(EVENT_TYPES)).min(1).refine((list) => new Set(list).size === list.length, "List each event once.");

function newSecret(): string {
  return `whsec_${toHex(randomBytes(24))}`;
}

/** HTTPS only; plain HTTP is accepted in offline mode (plan B on a local network). */
function checkUrl(c: Ctx, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidField("url", "invalid_url", "Send a full URL, like https://example.com/webhooks.");
  }
  const offline = stellarMode(c.env) === "offline";
  if (url.protocol !== "https:" && !(offline && url.protocol === "http:")) {
    throw invalidField("url", "https_required", "Use an HTTPS URL.");
  }
  // Offline mode runs on a local network (plan B), so local addresses stay allowed there.
  if (!offline && !isPublicWebhookUrl(url)) {
    throw invalidField("url", "url_not_public", "Use a public HTTPS URL. Local and private addresses are not allowed.");
  }
  return url.toString();
}

async function loadEndpoint(c: Ctx): Promise<WebhookEndpointRow> {
  const row = await c.get("db").first<WebhookEndpointRow>(
    "SELECT * FROM webhook_endpoints WHERE id = ? AND account_id = ? AND deleted_at IS NULL",
    c.req.param("webhookEndpointId"),
    c.get("account").id,
  );
  if (!row) throw notFound("webhook endpoint");
  return row;
}

async function eventDetail(c: Ctx, event: EventRow) {
  const deliveries = await c.get("db").all<DeliveryRow>(
    "SELECT * FROM deliveries WHERE event_id = ? ORDER BY rowid ASC",
    event.id,
  );
  return { ...(JSON.parse(event.body) as object), deliveries: deliveries.map((row) => serializeDelivery(row, event.body)) };
}

export function registerWebhooks(app: Hono<AppEnv>): void {
  app.post("/v1/webhook-endpoints", auth("webhooks:write"), idempotent(false), async (c) => {
    const body = await readBody(
      c,
      z.object({ url: z.string().max(2048), events: eventTypes, description: z.string().max(200).optional() }),
    );
    const now = c.get("now");
    const existing = await c.get("db").first<{ total: number }>(
      "SELECT COUNT(*) AS total FROM webhook_endpoints WHERE account_id = ? AND deleted_at IS NULL",
      c.get("account").id,
    );
    if ((existing?.total ?? 0) >= MAX_WEBHOOK_ENDPOINTS) {
      throw conflict("limit_reached", `An account has at most ${MAX_WEBHOOK_ENDPOINTS} webhook endpoints. Delete one to add another.`);
    }
    const row: WebhookEndpointRow = {
      id: newId("we"),
      account_id: c.get("account").id,
      url: checkUrl(c, body.url),
      events: JSON.stringify(body.events),
      description: body.description ?? null,
      enabled: 1,
      secret: newSecret(),
      previous_secret: null,
      previous_secret_expires_at: null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    await c.get("db").run(
      `INSERT INTO webhook_endpoints (id, account_id, url, events, description, enabled, secret, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      row.id,
      row.account_id,
      row.url,
      row.events,
      row.description,
      row.secret,
      now,
      now,
    );
    return c.json({ ...serializeWebhookEndpoint(row), secret: row.secret }, 201);
  });

  app.get("/v1/webhook-endpoints", auth("read"), async (c) => {
    const query = parseQuery(c, z.object({ limit: pageQuery.limit, cursor: pageQuery.cursor }));
    const { where, params } = pageFilters(c.get("account").id, query);
    where.push("deleted_at IS NULL");
    const rows = await c.get("db").all<WebhookEndpointRow & { rowid: number }>(
      `SELECT rowid, * FROM webhook_endpoints WHERE ${where.join(" AND ")} ORDER BY rowid DESC LIMIT ?`,
      ...params,
      query.limit + 1,
    );
    return c.json(page(rows, query.limit, serializeWebhookEndpoint));
  });

  app.get("/v1/webhook-endpoints/:webhookEndpointId", auth("read"), async (c) =>
    c.json(serializeWebhookEndpoint(await loadEndpoint(c))),
  );

  app.patch("/v1/webhook-endpoints/:webhookEndpointId", auth("webhooks:write"), async (c) => {
    const body = await readBody(
      c,
      z
        .object({
          url: z.string().max(2048).optional(),
          events: eventTypes.optional(),
          description: z.string().max(200).optional(),
          enabled: z.boolean().optional(),
        })
        .refine((value) => Object.keys(value).length > 0, "Send at least one field to change."),
    );
    const row = await loadEndpoint(c);
    const next: WebhookEndpointRow = {
      ...row,
      url: body.url === undefined ? row.url : checkUrl(c, body.url),
      events: body.events === undefined ? row.events : JSON.stringify(body.events),
      description: body.description === undefined ? row.description : body.description,
      enabled: body.enabled === undefined ? row.enabled : body.enabled ? 1 : 0,
      updated_at: c.get("now"),
    };
    await c.get("db").run(
      "UPDATE webhook_endpoints SET url = ?, events = ?, description = ?, enabled = ?, updated_at = ? WHERE id = ?",
      next.url,
      next.events,
      next.description,
      next.enabled,
      next.updated_at,
      next.id,
    );
    return c.json(serializeWebhookEndpoint(next));
  });

  app.delete("/v1/webhook-endpoints/:webhookEndpointId", auth("webhooks:write"), async (c) => {
    const row = await loadEndpoint(c);
    await c.get("db").run("UPDATE webhook_endpoints SET deleted_at = ?, enabled = 0 WHERE id = ?", c.get("now"), row.id);
    return c.json({ id: row.id, deleted: true });
  });

  app.post("/v1/webhook-endpoints/:webhookEndpointId/rotate-secret", auth("webhooks:write"), async (c) => {
    const row = await loadEndpoint(c);
    const now = c.get("now");
    const next: WebhookEndpointRow = {
      ...row,
      secret: newSecret(),
      previous_secret: row.secret,
      previous_secret_expires_at: now + ROTATION_OVERLAP_MS,
      updated_at: now,
    };
    await c.get("db").run(
      "UPDATE webhook_endpoints SET secret = ?, previous_secret = ?, previous_secret_expires_at = ?, updated_at = ? WHERE id = ?",
      next.secret,
      next.previous_secret,
      next.previous_secret_expires_at,
      now,
      row.id,
    );
    return c.json({
      ...serializeWebhookEndpoint(next),
      secret: next.secret,
      previousSecretExpiresAt: iso(next.previous_secret_expires_at ?? now),
    });
  });

  app.get("/v1/events", auth("read"), async (c) => {
    const query = parseQuery(
      c,
      z.object({ ...pageQuery, type: z.enum(EVENT_TYPES).optional(), resourceId: z.string().max(100).optional() }),
    );
    const { where, params } = pageFilters(c.get("account").id, query);
    if (query.type) {
      where.push("type = ?");
      params.push(query.type);
    }
    if (query.resourceId) {
      where.push("resource_id = ?");
      params.push(query.resourceId);
    }
    const rows = await c.get("db").all<EventRow & { rowid: number }>(
      `SELECT rowid, * FROM events WHERE ${where.join(" AND ")} ORDER BY rowid DESC LIMIT ?`,
      ...params,
      query.limit + 1,
    );
    return c.json(page(rows, query.limit, (row) => JSON.parse(row.body) as object));
  });

  app.get("/v1/events/:eventId", auth("read"), async (c) => {
    const event = await c.get("db").first<EventRow>(
      "SELECT * FROM events WHERE id = ? AND account_id = ?",
      c.req.param("eventId"),
      c.get("account").id,
    );
    if (!event) throw notFound("event");
    return c.json(await eventDetail(c, event));
  });

  app.post("/v1/events/:eventId/resend", auth("webhooks:write"), idempotent(false), async (c) => {
    const body = await readBody(c, z.object({ endpointId: z.string().min(1).optional() }), { optional: true });
    const db = c.get("db");
    const account = c.get("account");
    await consumeWindow(db, `resend:${account.id}`, RESENDS_PER_HOUR, 3_600_000, c.get("now"));
    const event = await db.first<EventRow>("SELECT * FROM events WHERE id = ? AND account_id = ?", c.req.param("eventId"), account.id);
    if (!event) throw notFound("event");
    const endpoints = await db.all<WebhookEndpointRow>(
      "SELECT * FROM webhook_endpoints WHERE account_id = ? AND enabled = 1 AND deleted_at IS NULL",
      account.id,
    );
    const targets = body.endpointId
      ? endpoints.filter((endpoint) => endpoint.id === body.endpointId)
      : endpoints.filter((endpoint) => parseJson<string[]>(endpoint.events, []).includes(event.type));
    if (body.endpointId && targets.length === 0) throw notFound("webhook endpoint");
    const writes = new Writes(db);
    const now = c.get("now");
    for (const endpoint of targets) {
      addDelivery(writes, { eventId: event.id, accountId: account.id, endpointId: endpoint.id, attempt: 1, at: now });
    }
    await writes.commit();
    wakeClock(c, now);
    return c.json(await eventDetail(c, event), 202);
  });
}
