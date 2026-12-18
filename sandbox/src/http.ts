/** Request plumbing shared by every route: auth, scopes, limits, idempotency, bodies. */
import type { Context, MiddlewareHandler } from "hono";
import type { z } from "zod";

import type { AccountRow } from "./domain/model";
import { numberVar, type Env } from "./env";
import { ApiError, conflict, forbidden, invalid, rateLimited, unauthorized } from "./lib/errors";
import { Db } from "./lib/db";
import { sha256Hex } from "./lib/util";
import { LAST_CALL_REFRESH_MS } from "./retention";

export type Scope =
  | "read"
  | "recipients:write"
  | "deposits:write"
  | "payouts:write"
  | "webhooks:write";

export const ALL_SCOPES: Scope[] = [
  "read",
  "recipients:write",
  "deposits:write",
  "payouts:write",
  "webhooks:write",
];

export type AppEnv = {
  Bindings: Env;
  Variables: {
    requestId: string;
    now: number;
    db: Db;
    account: AccountRow;
    scopes: string[];
    rawBody: string;
  };
};

export type Ctx = Context<AppEnv>;

/** The largest request body the sandbox reads. The biggest valid body is a few KB. */
export const MAX_BODY_BYTES = 64 * 1024;

const bodyTooLarge = () =>
  invalid("invalid_request", "The request has invalid fields.", [
    { field: "body", code: "too_large", message: "Send at most 64 KB." },
  ]);

/** Reads the body once, and stops reading past MAX_BODY_BYTES. */
async function readRawBody(c: Ctx): Promise<string> {
  const cached = c.get("rawBody");
  if (cached !== undefined) return cached;
  if (Number(c.req.header("content-length") ?? 0) > MAX_BODY_BYTES) throw bodyTooLarge();
  const stream = c.req.raw.body;
  let raw = "";
  if (stream) {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw bodyTooLarge();
      }
      raw += decoder.decode(value, { stream: true });
    }
    raw += decoder.decode();
  }
  c.set("rawBody", raw);
  return raw;
}

/** Per-instance counters: the floor of every request limit. */
const windows = new Map<string, { start: number; count: number }>();

export function checkRate(key: string, limit: number, windowMs: number, now: number): void {
  const current = windows.get(key);
  if (!current || now - current.start >= windowMs) {
    windows.set(key, { start: now, count: 1 });
    if (windows.size > 10_000) windows.clear();
    return;
  }
  current.count += 1;
  if (current.count > limit) {
    throw rateLimited(Math.max(1, Math.ceil((current.start + windowMs - now) / 1000)));
  }
}

/** A rule of a Cloudflare rate limiter: the same numbers as its binding in wrangler.jsonc. */
export interface RateRule {
  limit: number;
  periodSeconds: 10 | 60;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/** Per API key, best effort: 60 requests a minute (`API_KEY_LIMITER`). */
export const API_KEY_RATE: RateRule = { limit: 60, periodSeconds: 60 };
/**
 * Exact limits, counted in D1 (`consumeWindows`). The sandbox is free and
 * for building and testing: the limits sit well above what an integration
 * uses (an account's busiest day so far wrote 46 times) and well below what
 * would spend the free D1 quota. Each allowed call costs one D1 write per
 * window, so they cover only what costs the sandbox.
 */
export const WRITES_PER_KEY_PER_MINUTE = 20;
export const WRITES_PER_ACCOUNT_PER_DAY = 200;
/** New accounts per IP address and hour. A workshop on one network raises SIGNUPS_PER_IP_PER_HOUR for the day. */
export const SIGNUPS_PER_IP_PER_HOUR = 10;
/**
 * Rows the whole sandbox may write in a UTC day, of the 100,000 the D1 free
 * plan allows. Past it, requests that write are refused and the clock leaves
 * webhooks and new wallets for 00:00 UTC; payments already moving still
 * finish. ROWS_WRITTEN_PER_DAY changes it.
 */
export const ROWS_WRITTEN_PER_DAY = 60_000;
/** Today's rows written, in rate_windows: each request and clock cycle adds what it wrote. */
export const ROWS_WRITTEN_KEY = "rows-day:sandbox";
/** Windows older than this are pruned by the clock. */
export const RATE_WINDOW_RETENTION_MS = 24 * 3_600_000;

export function signupsPerAddress(env: Env): number {
  return numberVar(env.SIGNUPS_PER_IP_PER_HOUR, SIGNUPS_PER_IP_PER_HOUR);
}

export function rowsWrittenPerDay(env: Env): number {
  return numberVar(env.ROWS_WRITTEN_PER_DAY, ROWS_WRITTEN_PER_DAY);
}

/**
 * Counts one request for `key`, first in this instance and then in the
 * Cloudflare binding, which shares the count across a Cloudflare location.
 * Both are best effort. Live on 18/12/2026, 30 requests a second on one key
 * spread over many instances and passed both; a binding set to 5 in 10
 * seconds refused 1 call in 30 at four times that rate. Limits that must hold
 * use `consumeWindow`.
 */
export async function rateLimit(limiter: RateLimit | undefined, key: string, rule: RateRule, now: number): Promise<void> {
  checkRate(key, rule.limit, rule.periodSeconds * 1000, now);
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) throw rateLimited(rule.periodSeconds);
}

/** A fixed window kept in D1. A `gate` is only read: something else adds to its count. */
export interface Window {
  key: string;
  limit: number;
  windowMs: number;
  message?: string;
  gate?: boolean;
}

const UPSERT_WINDOW = `INSERT INTO rate_windows (key, window_start, count) VALUES (?, ?, 1)
  ON CONFLICT(key) DO UPDATE SET
    count = CASE WHEN rate_windows.window_start = excluded.window_start THEN rate_windows.count + 1 ELSE 1 END,
    window_start = excluded.window_start
  RETURNING count`;

/** Closes every request that writes once the sandbox wrote its rows for the day. */
export function rowsGate(env: Env): Window {
  return {
    key: ROWS_WRITTEN_KEY,
    limit: rowsWrittenPerDay(env),
    windowMs: DAY_MS,
    message: "The sandbox reached its writes for today. It opens again at 00:00 UTC; reads still work.",
    gate: true,
  };
}

/** The windows of a request that writes, the one that waits longest first. */
export function writeWindows(env: Env, accountId: string, keyId: string): Window[] {
  return [
    rowsGate(env),
    {
      key: `writes-day:${accountId}`,
      limit: WRITES_PER_ACCOUNT_PER_DAY,
      windowMs: DAY_MS,
      message: `This account reached its ${WRITES_PER_ACCOUNT_PER_DAY} writes for today. They open again at 00:00 UTC; reads still work.`,
    },
    {
      key: `writes:${keyId}`,
      limit: WRITES_PER_KEY_PER_MINUTE,
      windowMs: MINUTE_MS,
      message: `An API key can write ${WRITES_PER_KEY_PER_MINUTE} times a minute. Try again when the minute ends.`,
    },
  ];
}

/** The windows of a new account: the day's rows, then the address. */
export function signupWindows(env: Env, addressHash: string): Window[] {
  const limit = signupsPerAddress(env);
  return [
    rowsGate(env),
    {
      key: `signups:${addressHash.slice(0, 32)}`,
      limit,
      windowMs: HOUR_MS,
      message: `This address opened ${limit} sandbox accounts in the last hour. Try again later.`,
    },
  ];
}

/**
 * Fixed windows kept in D1, exact across every instance. A window starts on
 * a multiple of `windowMs` (a day starts at 00:00 UTC). A call refused by
 * any window reads and does not write.
 */
export async function consumeWindows(db: Db, windows: readonly Window[], now: number): Promise<void> {
  const starts = windows.map((window) => Math.floor(now / window.windowMs) * window.windowMs);
  const refuse = (index: number) => {
    const window = windows[index]!;
    return rateLimited(Math.max(1, Math.ceil((starts[index]! + window.windowMs - now) / 1000)), window.message);
  };
  const current = await db.all<{ key: string; window_start: number; count: number }>(
    `SELECT key, window_start, count FROM rate_windows WHERE key IN (${windows.map(() => "?").join(", ")})`,
    ...windows.map((window) => window.key),
  );
  for (const [index, window] of windows.entries()) {
    const row = current.find((candidate) => candidate.key === window.key && candidate.window_start === starts[index]);
    if (row && row.count >= window.limit) throw refuse(index);
  }
  const counted = windows.flatMap((window, index) => (window.gate ? [] : [index]));
  const results = await db.batch(counted.map((index) => db.stmt(UPSERT_WINDOW, windows[index]!.key, starts[index])));
  for (const [position, index] of counted.entries()) {
    const count = (results[position]?.results[0] as { count: number } | undefined)?.count;
    if (count !== undefined && count > windows[index]!.limit) throw refuse(index);
  }
}

/** One window: for actions that are rare and costly, such as resending events. */
export async function consumeWindow(db: Db, key: string, limit: number, windowMs: number, now: number): Promise<void> {
  await consumeWindows(db, [{ key, limit, windowMs }], now);
}

/**
 * Adds what a request or a clock cycle wrote, and the row of this count, to
 * today's rows. Never fails the caller: the count is a guard, and an
 * addition lost to an error only makes it later.
 */
export async function recordRowsWritten(db: Db, now: number): Promise<void> {
  const rows = db.written;
  if (rows === 0) return;
  try {
    await db.run(
      `INSERT INTO rate_windows (key, window_start, count) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_windows.window_start = excluded.window_start THEN rate_windows.count + excluded.count ELSE excluded.count END,
         window_start = excluded.window_start`,
      ROWS_WRITTEN_KEY,
      Math.floor(now / DAY_MS) * DAY_MS,
      rows + 1,
    );
  } catch (error) {
    console.error("[limits] could not count the rows written", error);
  }
  db.written = 0;
}

/** True once the sandbox wrote its rows for the day (`rowsGate`). */
export async function rowsSpent(db: Db, env: Env, now: number): Promise<boolean> {
  const row = await db.first<{ count: number }>(
    "SELECT count FROM rate_windows WHERE key = ? AND window_start = ?",
    ROWS_WRITTEN_KEY,
    Math.floor(now / DAY_MS) * DAY_MS,
  );
  return (row?.count ?? 0) >= rowsWrittenPerDay(env);
}

const KEY_PATTERN = /^tpk_test_[A-Za-z0-9]{40}$/u;

/** Bearer key, scope and rate limit. */
export function auth(scope: Scope): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const [scheme, token, ...rest] = header.trim().split(/\s+/u);
    if (scheme !== "Bearer" || !token || rest.length > 0) {
      throw unauthorized("missing_api_key", "Send your API key as a bearer token.");
    }
    if (token.startsWith("tpk_live_")) {
      throw unauthorized("invalid_api_key", "This is the sandbox. Use a tpk_test_ key, or call https://api.troqpay.com/v1.");
    }
    if (!KEY_PATTERN.test(token)) throw unauthorized("invalid_api_key", "The API key is not valid.");
    const db = c.get("db");
    const row = await db.first<AccountRow & { key_id: string; scopes: string; revoked_at: number | null }>(
      `SELECT a.*, k.id AS key_id, k.scopes, k.revoked_at FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE k.secret_hash = ?`,
      await sha256Hex(token),
    );
    if (!row || row.revoked_at !== null) throw unauthorized("invalid_api_key", "The API key is not valid.");
    const scopes = JSON.parse(row.scopes) as string[];
    await rateLimit(c.env.API_KEY_LIMITER, `key:${row.key_id}`, API_KEY_RATE, c.get("now"));
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      await consumeWindows(db, writeWindows(c.env, row.id, row.key_id), c.get("now"));
    }
    if (!scopes.includes(scope)) {
      throw forbidden("missing_scope", `This API key does not have the ${scope} scope.`);
    }
    if (scope !== "read" && row.status !== "active") {
      throw forbidden("account_restricted", "This account cannot move money now.");
    }
    // last_call_at keeps the account from being deleted as idle; written at
    // most once a day.
    const now = c.get("now");
    if (row.first_call_at === null || row.last_call_at === null || now - row.last_call_at >= LAST_CALL_REFRESH_MS) {
      const written = await db.run(
        "UPDATE accounts SET first_call_at = COALESCE(first_call_at, ?), last_call_at = ? WHERE id = ?",
        now,
        now,
        row.id,
      );
      // The account was deleted as idle after the key was read.
      if (written.meta.changes === 0) throw unauthorized("invalid_api_key", "The API key is not valid.");
    }
    c.set("account", row);
    c.set("scopes", scopes);
    await next();
  };
}

/**
 * Idempotency-Key: the same key and body returns the first response, with
 * Idempotent-Replayed: true; the same key with another body is a 409. Kept
 * for 24 hours.
 */
export function idempotent(required: boolean): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const key = c.req.header("idempotency-key")?.trim();
    const raw = await readRawBody(c);
    if (!key) {
      if (required) {
        throw invalid("idempotency_key_required", "Send an Idempotency-Key header to create a payout.", [
          { field: "Idempotency-Key", code: "required", message: "This header is required." },
        ]);
      }
      await next();
      return;
    }
    if (key.length > 200) {
      throw invalid("invalid_request", "The request has invalid fields.", [
        { field: "Idempotency-Key", code: "too_long", message: "Use at most 200 characters." },
      ]);
    }
    const db = c.get("db");
    const account = c.get("account");
    const now = c.get("now");
    const hash = await sha256Hex(`${c.req.method} ${new URL(c.req.url).pathname}\n${raw}`);
    await db.run("DELETE FROM idempotency WHERE account_id = ? AND key = ? AND created_at < ?", account.id, key, now - 86_400_000);
    const inserted = await db.run(
      `INSERT OR IGNORE INTO idempotency (account_id, key, request_hash, status, created_at) VALUES (?, ?, ?, 'in_progress', ?)`,
      account.id,
      key,
      hash,
      now,
    );
    if (inserted.meta.changes === 0) {
      const stored = await db.first<{ request_hash: string; status: string; response_status: number; response_body: string }>(
        "SELECT request_hash, status, response_status, response_body FROM idempotency WHERE account_id = ? AND key = ?",
        account.id,
        key,
      );
      if (!stored || stored.request_hash !== hash) {
        throw conflict("idempotency_key_reused", "This Idempotency-Key was used with a different request.");
      }
      if (stored.status !== "completed") {
        throw conflict("idempotency_in_progress", "A request with this Idempotency-Key is still running.");
      }
      c.header("Idempotent-Replayed", "true");
      c.header("content-type", "application/json");
      return c.body(stored.response_body, stored.response_status as 200);
    }
    await next();
    const response = c.res;
    if (response.status >= 500) {
      await db.run("DELETE FROM idempotency WHERE account_id = ? AND key = ?", account.id, key);
      return;
    }
    await db.run(
      "UPDATE idempotency SET status = 'completed', response_status = ?, response_body = ? WHERE account_id = ? AND key = ?",
      response.status,
      await response.clone().text(),
      account.id,
      key,
    );
  };
}

/** Parses and validates a JSON body; zod problems become `details`. */
export async function readBody<T extends z.ZodType>(c: Ctx, schema: T, options: { optional?: boolean } = {}): Promise<z.infer<T>> {
  const raw = await readRawBody(c);
  let value: unknown = undefined;
  if (raw.trim() === "") {
    if (!options.optional) throw invalid("invalid_request", "Send a JSON body.");
    value = {};
  } else {
    try {
      value = JSON.parse(raw);
    } catch {
      throw invalid("invalid_json", "The body is not valid JSON.");
    }
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw invalid(
      "invalid_request",
      "The request has invalid fields.",
      parsed.error.issues.map((issue) => ({
        field: issue.path.map(String).join("."),
        code: issue.code,
        message: issue.message,
      })),
    );
  }
  return parsed.data;
}

export function parseQuery<T extends z.ZodType>(c: Ctx, schema: T): z.infer<T> {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) {
    throw invalid(
      "invalid_request",
      "The query has invalid parameters.",
      parsed.error.issues.map((issue) => ({ field: issue.path.map(String).join("."), code: issue.code, message: issue.message })),
    );
  }
  return parsed.data;
}

/** Wakes the clock so a simulated payment moves on time (no-op in tests). */
export function wakeClock(c: Ctx, at: number): void {
  const env = c.env;
  if (env.CLOCK_MODE === "manual") return;
  const stub = env.CLOCK.get(env.CLOCK.idFromName("clock")) as unknown as { poke(at: number): Promise<void> };
  c.executionCtx.waitUntil(
    stub.poke(at).catch((error: unknown) => {
      console.error("[clock] poke failed", error);
    }),
  );
}

export function errorResponse(c: Ctx, error: ApiError): Response {
  if (error.extra.retryAfterSeconds !== undefined) c.header("Retry-After", String(error.extra.retryAfterSeconds));
  return c.json(error.body(c.get("requestId")), error.status as 400);
}
