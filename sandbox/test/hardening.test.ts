/**
 * One account cannot stop the sandbox for everybody: amounts have a ceiling,
 * a movement Stellar cannot take fails alone, a failing step leaves the rest
 * of the clock cycle running, /health reports a stuck clock, and webhooks
 * reach only public addresses, with the same limits as production. Sign-ups
 * have a cap across servers, bodies a size limit, and the issuer keeps XLM
 * for its own fees (security assessment of 18/12/2026). Writes, sign-ups
 * and resends are counted exactly in D1, and the whole sandbox stops writing
 * for the day before it spends the free D1 quota. Accounts with no API call
 * for 90 days are deleted.
 */
import { Keypair } from "@stellar/stellar-base";
import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { isSendableAmount } from "../src/chain/batch";
import { testUsdc } from "../src/chain/keys";
import { createSandboxAccount, signupCapacity } from "../src/domain/accounts";
import { PAYOUT_RECHECK_MS, PAYOUT_SLOW_RECHECK_MS } from "../src/domain/flows";
import { pricePayout } from "../src/domain/pricing";
import { deliverDue, isPublicWebhookUrl, RESENDS_PER_HOUR } from "../src/domain/webhooks";
import type { Env } from "../src/env";
import {
  API_KEY_RATE,
  consumeWindow,
  rateLimit,
  ROWS_WRITTEN_KEY,
  rowsWrittenPerDay,
  signupsPerAddress,
  WRITES_PER_ACCOUNT_PER_DAY,
  WRITES_PER_KEY_PER_MINUTE,
} from "../src/http";
import { runTick, STEP_RETRY_MS } from "../src/jobs";
import { Db, Writes } from "../src/lib/db";
import { addressHash, sha256Hex } from "../src/lib/util";
import { restoreAmounts } from "../src/restore";
import { deleteIdleAccounts, IDLE_ACCOUNT_MS } from "../src/retention";
import { FakeTestnet } from "./fake-testnet";
import { call, fundAccount, newAccount, op, settle, webhookSink } from "./helpers";

const issuer = Keypair.random();
const asset = testUsdc(issuer.publicKey());
const TABLES = ["accounts", "wallets", "api_keys", "quotes", "deposits", "recipients", "payouts", "transactions",
  "webhook_endpoints", "events", "deliveries", "idempotency", "chain_ops", "clock_state", "testnet_restores", "wallet_restores",
  "rate_windows"];

function testnet(): Env {
  return {
    ...(env as unknown as Env),
    STELLAR_MODE: "testnet",
    ISSUER_SECRET: issuer.secret(),
    WALLET_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    POOL_TARGET: "0",
  };
}

let now = Date.now();

beforeEach(async () => {
  await env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  now = Date.now();
});

async function value<T>(sql: string, ...params: unknown[]): Promise<T | undefined> {
  return (await env.DB.prepare(sql).bind(...params).first<{ value: T }>())?.value;
}

async function testnetAccount() {
  const { account, apiKey } = await createSandboxAccount(new Db(env.DB), testnet(), { email: `${crypto.randomUUID()}@example.com`, type: "business" }, now);
  return { id: account.id, key: apiKey, wallet: account.wallet_address };
}

async function incoming(key: string, amount: string) {
  return op("createSandboxIncomingPayment", "/sandbox/incoming-payments", { key, body: { currency: "USD", rail: "ach", amount } });
}

/** Clock cycles on the fake testnet until `done`, collecting the steps that failed. */
async function until(chain: FakeTestnet, done: () => Promise<boolean>, errors: string[] = []): Promise<string[]> {
  for (let index = 0; index < 120; index += 1) {
    if (await done()) return errors;
    now += 5_000;
    errors.push(...(await runTick(testnet(), now, { fetch: chain.fetch })).errors);
  }
  throw new Error(`Not done. Errors: ${errors.join("; ")}`);
}

describe("amounts", () => {
  it("takes up to 1,000,000.00 per operation and refuses more with amount_out_of_range", async () => {
    const { key } = await newAccount();
    expect((await incoming(key, "1000000.00")).status).toBe(201);
    for (const amount of ["1000000.01", "999999999999999999999"]) {
      const refused = await incoming(key, amount);
      expect(refused.status).toBe(422);
      expect((refused.json.error as { code: string }).code).toBe("amount_out_of_range");
    }
    const deposit = await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "1000000.01" } });
    expect(deposit.status).toBe(422);
    expect(() => pricePayout("stellar", { targetAmount: "1000000.01" })).toThrow(/at most/u);
    expect(() => pricePayout("pix", { sourceAmount: "1000000.01" })).toThrow(/at most/u);
  });

  it("knows which amounts Stellar can carry", () => {
    for (const amount of ["0.0000001", "1.00", "922337203685.4775807"]) expect(isSendableAmount(amount)).toBe(true);
    for (const amount of [null, "0", "0.00", "-1", "1.12345678", "922337203685.4775808", "985099999999999999998.01"]) {
      expect(isSendableAmount(amount)).toBe(false);
    }
  });
});

describe("the chain queue", () => {
  it("fails a movement Stellar cannot take on its own, and the other accounts' money still arrives", async () => {
    const chain = new FakeTestnet(issuer.publicKey(), asset);
    chain.fund(issuer.publicKey());
    const ana = await testnetAccount();
    const luis = await testnetAccount();
    await until(chain, async () => (await value<number>("SELECT COUNT(*) AS value FROM wallets WHERE status = 'ready'")) === 2);
    const bad = await incoming(ana.key, "100.00");
    const good = await incoming(luis.key, "100.00");
    // A deposit saved before the amount ceiling, as on the sandbox in December.
    await env.DB.prepare("UPDATE deposits SET credited_amount = '985099999999999999998.01' WHERE id = ?").bind(bad.json.id).run();

    const errors = await until(chain, async () => (await value("SELECT status AS value FROM deposits WHERE id = ?", good.json.id)) === "completed");
    await until(chain, async () => (await value("SELECT status AS value FROM deposits WHERE id = ?", bad.json.id)) === "failed");

    expect(errors).toEqual([]);
    expect(chain.balance(luis.wallet)).toBe(975_100_000n);
    expect(chain.balance(ana.wallet) ?? 0n).toBe(0n);
    expect(await value("SELECT status AS value FROM chain_ops WHERE resource_id = ?", bad.json.id)).toBe("failed_applied");
  });

  it("splits a batch that cannot be built and sends what can go", async () => {
    const chain = new FakeTestnet(issuer.publicKey(), asset);
    chain.fund(issuer.publicKey());
    const ana = await testnetAccount();
    const luis = await testnetAccount();
    await until(chain, async () => (await value<number>("SELECT COUNT(*) AS value FROM wallets WHERE status = 'ready'")) === 2);
    // In one batch: a payment to an address that is not one (the transaction
    // cannot be built with it) and a good mint for another account.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO chain_ops (id, kind, account_id, wallet_address, destination, amount, role, status, created_at)
         VALUES ('op_badaddress', 'pay', ?, ?, 'GNOTANADDRESS', '1.00', 'payout_send', 'pending', ?)`,
      ).bind(ana.id, ana.wallet, now),
      env.DB.prepare(
        `INSERT INTO chain_ops (id, kind, account_id, wallet_address, amount, role, status, created_at)
         VALUES ('op_goodmint', 'mint', ?, ?, '1.00', 'deposit_settle', 'pending', ?)`,
      ).bind(luis.id, luis.wallet, now + 1),
    ]);
    const statusOf = (id: string) => value<string>("SELECT status AS value FROM chain_ops WHERE id = ?", id);
    await until(chain, async () => (await statusOf("op_goodmint")) === "applied" && (await statusOf("op_badaddress")) === "failed_applied");
    expect(chain.balance(luis.wallet)).toBe(10_000_000n);
  });

  it("keeps running the other steps when one fails", async () => {
    const { key } = await newAccount();
    await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: { url: "https://example.com/hooks", events: ["deposit.created"] } });
    await incoming(key, "50.00");
    const delivered: string[] = [];
    // Stellar RPC is down; the webhook receiver is up.
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.startsWith("https://example.com/")) throw new Error("RPC unreachable");
      delivered.push(url);
      return new Response("ok");
    }) as typeof fetch;
    await env.DB.prepare("DELETE FROM chain_ops").run();
    await env.DB.prepare("UPDATE wallets SET status = 'ready'").run();
    await env.DB.prepare(
      `INSERT INTO chain_ops (id, kind, wallet_address, amount, role, status, created_at)
       VALUES ('op_waiting', 'mint', (SELECT wallet_address FROM accounts LIMIT 1), '1.00', 'deposit_settle', 'pending', ?)`,
    ).bind(now).run();
    const result = await runTick(testnet(), now + 1_000, { fetch: fetchFn });
    expect(result.errors.some((error) => error.startsWith("chain:"))).toBe(true);
    expect(delivered).toEqual(["https://example.com/hooks"]);
  });
});

describe("the clock after a failure", () => {
  it("starts again from the latest ledgers when the events cursor is older than the RPC history", async () => {
    const chain = new FakeTestnet(issuer.publicKey(), asset);
    chain.fund(issuer.publicKey());
    chain.oldestLedger = 3_000;
    // A cursor saved more than 7 days ago, as on the sandbox on 18/12.
    await env.DB.prepare("INSERT INTO clock_state (key, value) VALUES ('events_cursor', '100-0')").run();
    const first = await runTick(testnet(), now, { fetch: chain.fetch });
    expect(first.errors).toEqual([]);
    expect(await value("SELECT value FROM clock_state WHERE key = 'events_cursor'")).toBeUndefined();
    const second = await runTick(testnet(), now + 1_000, { fetch: chain.fetch });
    expect(second.errors).toEqual([]);
    expect(await value<string>("SELECT value FROM clock_state WHERE key = 'events_cursor'")).toMatch(/^\d+-0$/u);
  });

  it("waits before running a failing step again instead of cycling every second", async () => {
    const unreachable = (async () => {
      throw new Error("RPC unreachable");
    }) as typeof fetch;
    const result = await runTick(testnet(), now, { fetch: unreachable });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.next).toBe(now + STEP_RETRY_MS);
  });
});

describe("the day's rows", () => {
  const DAY = 86_400_000;

  it("leaves webhooks for the next UTC day once the sandbox wrote its rows, and counts what each cycle writes", async () => {
    const { key } = await newAccount();
    const sink = webhookSink();
    await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: { url: "https://hooks.example.com/ok", events: ["deposit.created"] } });
    await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "10.00" } });
    const at = Date.now();
    const day = Math.floor(at / DAY) * DAY;
    await env.DB.prepare("UPDATE rate_windows SET window_start = ?, count = ? WHERE key = ?")
      .bind(day, rowsWrittenPerDay(env as unknown as Env), ROWS_WRITTEN_KEY)
      .run();
    const spent = await runTick(env as unknown as Env, at, { fetch: sink.fetch });
    expect(spent.errors).toEqual([]);
    expect(sink.received).toHaveLength(0);
    // The due delivery does not wake the clock again at once.
    expect(spent.next).toBeGreaterThan(at);
    expect(spent.next).toBeLessThanOrEqual(day + DAY);
    // A new UTC day starts the count again.
    const next = await runTick(env as unknown as Env, day + DAY + 1_000, { fetch: sink.fetch });
    expect(next.errors).toEqual([]);
    expect(sink.received).toHaveLength(1);
    const counted = await env.DB.prepare("SELECT window_start AS start, count FROM rate_windows WHERE key = ?").bind(ROWS_WRITTEN_KEY).first<{ start: number; count: number }>();
    expect(counted!.start).toBe(day + DAY);
    expect(counted!.count).toBeGreaterThan(1);
  });
});

describe("payouts waiting for the network", () => {
  async function sentPayout(key: string): Promise<string> {
    const recipient = await op("createRecipient", "/recipients", {
      key,
      body: { type: "spei", name: "Luis Pérez", clabe: "012180001183597198" },
    });
    const created = await op("createPayout", "/payouts", {
      key,
      body: { recipientId: recipient.json.id, sourceAmount: "10.00", purpose: "goods" },
      headers: { "idempotency-key": crypto.randomUUID() },
    });
    expect(created.json.status).toBe("processing");
    return created.json.id as string;
  }

  it("checks a payout every 3 seconds in its first minute, then every 30", async () => {
    const { key } = await newAccount();
    await fundAccount(key);
    // The money has not left the wallet when the payout is due: the cycle
    // looks at payouts before it moves money.
    const fresh = await sentPayout(key);
    const at = Date.now() + 11_000;
    await runTick(env as unknown as Env, at);
    expect(await value<number>("SELECT due_at AS value FROM payouts WHERE id = ?", fresh)).toBe(at + PAYOUT_RECHECK_MS);

    const slow = await sentPayout(key);
    await env.DB.prepare("UPDATE chain_ops SET created_at = created_at - 120000 WHERE id = (SELECT chain_op_id FROM payouts WHERE id = ?)").bind(slow).run();
    const later = Date.now() + 11_000;
    await runTick(env as unknown as Env, later);
    expect(await value<number>("SELECT due_at AS value FROM payouts WHERE id = ?", slow)).toBe(later + PAYOUT_SLOW_RECHECK_MS);
  });
});

describe("/health", () => {
  async function health() {
    const response = await SELF.fetch("https://sandbox.troqpay.com/health");
    return { status: response.status, body: (await response.json()) as { status: string; checks: Record<string, string> } };
  }

  it("answers 200 while work moves and 503 when a movement waits more than 10 minutes", async () => {
    const ok = { chain: "ok", clock: "ok", webhooks: "ok", incoming: "ok", signups: "ok", funding: "ok", writes: "ok" };
    expect(await health()).toEqual({ status: 200, body: { status: "ok", checks: ok } });
    await env.DB.prepare(
      `INSERT INTO chain_ops (id, kind, wallet_address, amount, role, status, created_at)
       VALUES ('op_old', 'mint', 'GX', '1.00', 'deposit_settle', 'pending', ?)`,
    ).bind(Date.now() - 11 * 60_000).run();
    expect(await health()).toEqual({ status: 503, body: { status: "degraded", checks: { ...ok, chain: "stalled" } } });
  });

  it("answers 503 while sign-ups are capped or the issuer runs low on XLM", async () => {
    await openedAccounts(100, Date.now() - 10 * 60_000);
    expect((await health()).body.checks.signups).toBe("limited");
    await env.DB.prepare("DELETE FROM accounts").run();
    await env.DB.prepare("INSERT INTO clock_state (key, value) VALUES ('issuer_xlm', ?)").bind(String(999n * 10_000_000n)).run();
    expect(await health()).toMatchObject({ status: 503, body: { checks: { signups: "ok", funding: "low" } } });
  });
});

/** Accounts opened at `at`, straight in the database, as if by other servers. */
async function openedAccounts(count: number, at: number): Promise<void> {
  await env.DB.batch(
    Array.from({ length: count }, (_, index) =>
      env.DB.prepare(
        `INSERT INTO accounts (id, email, type, name, country, status, wallet_address, created_at)
         VALUES (?, ?, 'business', 'Load test', 'BR', 'active', ?, ?)`,
      ).bind(`acc_load_${at}_${index}`, `load${at}-${index}@example.com`, `GLOAD${at}${index}`, at + index),
    ),
  );
}

describe("sign-ups", () => {
  const signUp = (ip: string) =>
    op("createSandboxAccount", "/sandbox/accounts", {
      body: { email: `${crypto.randomUUID()}@example.com`, type: "business" },
      headers: { "cf-connecting-ip": ip },
    });

  it("refuses a new account past 100 in an hour, from any address, until the oldest leaves the hour", async () => {
    const start = Date.now() - 10 * 60_000;
    await openedAccounts(99, start);
    expect((await signUp("203.0.113.1")).status).toBe(201);
    const refused = await signUp("203.0.113.2");
    expect(refused.status).toBe(429);
    expect((refused.json.error as { code: string }).code).toBe("rate_limited");
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(49 * 60);
    expect(retryAfter).toBeLessThanOrEqual(50 * 60);
  });

  it("opens at most 20 accounts an hour and 50 a day unless the variables say otherwise", async () => {
    const db = new Db(env.DB);
    const defaults = { ...(env as unknown as Env), SIGNUPS_PER_HOUR: undefined, SIGNUPS_PER_DAY: undefined };
    const later = Date.now() + 30 * 86_400_000;
    await openedAccounts(19, later - 10 * 60_000);
    expect(await signupCapacity(db, defaults, later)).toEqual({ open: true });
    await openedAccounts(1, later - 9 * 60_000);
    expect(await signupCapacity(db, defaults, later)).toMatchObject({ open: false });
    await env.DB.prepare("DELETE FROM accounts").run();
    await openedAccounts(50, later - 5 * 3_600_000);
    const day = await signupCapacity(db, defaults, later);
    expect(day).toMatchObject({ open: false });
    expect((day as { retryAfterSeconds: number }).retryAfterSeconds).toBeGreaterThan(18 * 3_600);
    expect(await signupCapacity(db, { ...defaults, SIGNUPS_PER_DAY: "500" }, later)).toEqual({ open: true });
  });

  it("refuses a new account past 300 in a day", async () => {
    await openedAccounts(300, Date.now() - 5 * 3_600_000);
    const refused = await signUp("203.0.113.3");
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(18 * 3_600);
  });
});

describe("requests", () => {
  it("reads at most 64 KB of a body, with or without Content-Length", async () => {
    const { key } = await newAccount();
    const big = JSON.stringify({ name: "Ana", type: "pix", relationship: "person", pixKey: "a".repeat(70_000) });
    const sized = await op("createRecipient", "/recipients", { key, raw: big, headers: { "content-type": "application/json" } });
    expect(sized.status).toBe(400);
    expect((sized.json.error as { details: unknown[] }).details).toEqual([{ field: "body", code: "too_large", message: "Send at most 64 KB." }]);
    const chunks = new TextEncoder().encode(big);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < chunks.length; offset += 8_192) controller.enqueue(chunks.slice(offset, offset + 8_192));
        controller.close();
      },
    });
    const streamed = await SELF.fetch("https://sandbox.troqpay.com/v1/recipients", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: stream,
    });
    expect(streamed.status).toBe(400);
    expect(await streamed.json()).toMatchObject({ error: { details: [{ field: "body", code: "too_large" }] } });
  });

  it("marks every answer as not cacheable and not sniffable", async () => {
    const response = await SELF.fetch("https://sandbox.troqpay.com/v1/account");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("opens operator routes with the operator token only", async () => {
    const metrics = (authorization?: string) =>
      SELF.fetch("https://sandbox.troqpay.com/internal/metrics", { headers: authorization ? { authorization } : {} });
    expect((await metrics()).status).toBe(401);
    expect((await metrics("Bearer test-admin-tokem")).status).toBe(401);
    expect((await metrics("Bearer test-admin-token-and-more")).status).toBe(401);
    expect((await metrics("Bearer test-admin-token")).status).toBe(200);
  });
});

describe("the issuer's XLM", () => {
  it("records what is left and stops creating wallets at the floor", async () => {
    const chain = new FakeTestnet(issuer.publicKey(), asset);
    chain.fund(issuer.publicKey());
    const pool = { ...testnet(), POOL_TARGET: "2" };
    await runTick(pool, now, { fetch: chain.fetch });
    expect(await value("SELECT COUNT(*) AS value FROM wallets")).toBe(2);
    expect(BigInt((await value<string>("SELECT value FROM clock_state WHERE key = 'issuer_xlm'")) ?? "0")).toBe(100_000_000_000n);

    await env.DB.prepare("DELETE FROM wallets").run();
    await env.DB.prepare("DELETE FROM chain_ops").run();
    chain.accounts.get(issuer.publicKey())!.xlm = 99n * 10_000_000n;
    await runTick(pool, now + 5_000, { fetch: chain.fetch });
    expect(await value("SELECT COUNT(*) AS value FROM wallets")).toBe(0);
    expect(await value("SELECT value FROM clock_state WHERE key = 'issuer_xlm'")).toBe(String(99n * 10_000_000n));
  });
});

describe("webhook addresses", () => {
  it("accepts public addresses only", () => {
    const allowed = ["https://example.com/hooks", "https://api.example.co/hooks", "https://8.8.8.8/x", "https://[2606:4700::1111]/x"];
    const refused = [
      "https://127.0.0.1/hook", "https://127.1/hook", "https://2130706433/hook", "https://0x7f.0.0.1/hook", "https://10.0.0.1/hook",
      "https://192.168.1.1/hook", "https://172.20.0.1/hook", "https://169.254.169.254/latest/meta-data/", "https://100.100.100.200/",
      "https://[::1]/hook", "https://[::ffff:7f00:1]/hook", "https://[fd00::1]/hook", "https://[fe80::1]/hook",
      "https://localhost/hook", "https://api.localhost/hook", "https://metadata.google.internal/", "https://printer.local/",
      "https://intranet/hook", "https://example.com@127.0.0.1/hook", "https://user:pass@example.com/h",
    ];
    for (const url of allowed) expect(isPublicWebhookUrl(new URL(url)), url).toBe(true);
    for (const url of refused) expect(isPublicWebhookUrl(new URL(url)), url).toBe(false);
  });

  it("never calls a private address saved before the rule", async () => {
    const { key } = await newAccount();
    // Offline mode (these tests) accepts local addresses for a local network.
    const endpoint = await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: { url: "https://127.0.0.1/hook", events: ["deposit.created"] } });
    expect(endpoint.status).toBe(201);
    await incoming(key, "50.00");
    const called: string[] = [];
    const fetchFn = (async (input: RequestInfo | URL) => {
      called.push(String(input));
      return new Response("ok");
    }) as typeof fetch;
    const db = new Db(env.DB);
    const writes = new Writes(db);
    expect(await deliverDue(db, writes, { now: Date.now() + 1_000, limit: 10, fetch: fetchFn, allowPrivateUrls: false })).toBe(1);
    await writes.commit();
    expect(called).toEqual([]);
    expect(await value("SELECT status AS value FROM deliveries")).toBe("failed");
  });

  it("keeps at most 10 endpoints per account", async () => {
    const { key } = await newAccount();
    const body = { url: "https://example.com/hooks", events: ["deposit.created"] };
    for (let index = 0; index < 10; index += 1) {
      expect((await op("createWebhookEndpoint", "/webhook-endpoints", { key, body })).status).toBe(201);
    }
    const refused = await op("createWebhookEndpoint", "/webhook-endpoints", { key, body });
    expect(refused.status).toBe(409);
    expect((refused.json.error as { code: string }).code).toBe("limit_reached");
  });
});

describe("rate limits", () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  /** Waits out the end of a fixed window, so a test does not straddle two. */
  const awayFromEdge = async (windowMs: number) => {
    if (Date.now() % windowMs > windowMs - 2_500) await new Promise((resolve) => setTimeout(resolve, 3_000));
  };

  it("counts API keys in Cloudflare's rate limiter, and sign-ups only in D1", () => {
    const bound = env as unknown as Record<string, unknown>;
    expect(bound.API_KEY_LIMITER).toBeDefined();
    expect(bound.SIGNUP_IP_LIMITER).toBeUndefined();
  });

  it("refuses an account past 10 an hour from one address, on every server, keeping only a keyed hash of it", async () => {
    const signUp = (ip: string) =>
      op("createSandboxAccount", "/sandbox/accounts", {
        body: { email: `${crypto.randomUUID()}@example.com`, type: "business" },
        headers: { "cf-connecting-ip": ip },
      });
    await awayFromEdge(HOUR);
    expect((await signUp("192.0.2.61")).status).toBe(201);
    const row = await env.DB.prepare("SELECT key, window_start AS start FROM rate_windows WHERE key LIKE 'signups:%'").first<{ key: string; start: number }>();
    expect(row!.key).not.toContain("192.0.2.61");
    // Hashing every IPv4 address does not find it: the hash has a key.
    expect(row!.key).not.toBe(`signups:${(await sha256Hex("192.0.2.61")).slice(0, 32)}`);
    expect(row!.key).toBe(`signups:${(await addressHash(undefined, true, "192.0.2.61")).slice(0, 32)}`);
    // 9 more from the same address on other servers.
    await env.DB.prepare("UPDATE rate_windows SET count = 10 WHERE key = ?").bind(row!.key).run();
    const refused = await signUp("192.0.2.61");
    expect(refused.status).toBe(429);
    expect(refused.json.error).toMatchObject({ code: "rate_limited", message: expect.stringContaining("10 sandbox accounts") });
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(3_600);
    expect((await signUp("192.0.2.62")).status).toBe(201);
  });

  it("keys the address hash with WALLET_KEY, and lets a workshop raise the limit per address", async () => {
    const walletKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
    const keyed = await addressHash(walletKey, false, "192.0.2.61");
    expect(keyed).toMatch(/^[0-9a-f]{64}$/u);
    expect(keyed).not.toBe(await addressHash(undefined, true, "192.0.2.61"));
    expect(keyed).not.toBe(await addressHash(walletKey, false, "192.0.2.62"));
    await expect(addressHash(undefined, false, "192.0.2.61")).rejects.toThrow("WALLET_KEY is not set");
    expect(signupsPerAddress({} as Env)).toBe(10);
    expect(signupsPerAddress({ SIGNUPS_PER_IP_PER_HOUR: "60" } as Env)).toBe(60);
    expect(rowsWrittenPerDay({} as Env)).toBe(60_000);
    expect(API_KEY_RATE).toEqual({ limit: 60, periodSeconds: 60 });
  });

  it("refuses a write past 20 in a minute on one key, on every server, and still answers reads", async () => {
    const { id, key } = await newAccount();
    const keyId = await value<string>("SELECT id AS value FROM api_keys WHERE account_id = ?", id);
    await awayFromEdge(60_000);
    const start = Math.floor(Date.now() / 60_000) * 60_000;
    await env.DB.prepare("INSERT INTO rate_windows (key, window_start, count) VALUES (?, ?, ?)").bind(`writes:${keyId}`, start, WRITES_PER_KEY_PER_MINUTE).run();
    const refused = await call("POST", "/events/evt_missing/resend", { key });
    expect(refused.status).toBe(429);
    expect((refused.body as { error: { message: string } }).error.message).toContain("20 times a minute");
    expect(Number(refused.headers.get("retry-after"))).toBeLessThanOrEqual(60);
    expect((await op("getAccount", "/account", { key })).status).toBe(200);
  });

  it("refuses a write past 200 a day on one account until 00:00 UTC, and still answers reads", async () => {
    const { id, key } = await newAccount();
    await awayFromEdge(DAY);
    const day = Math.floor(Date.now() / DAY) * DAY;
    await env.DB.prepare("INSERT INTO rate_windows (key, window_start, count) VALUES (?, ?, ?)").bind(`writes-day:${id}`, day, WRITES_PER_ACCOUNT_PER_DAY).run();
    const refused = await call("POST", "/events/evt_missing/resend", { key });
    expect(refused.status).toBe(429);
    expect((refused.body as { error: { message: string } }).error.message).toContain("200 writes for today");
    const retryAfter = Number(refused.headers.get("retry-after"));
    expect(Math.abs(retryAfter - (day + DAY - Date.now()) / 1000)).toBeLessThan(5);
    expect((await op("getAccount", "/account", { key })).status).toBe(200);
    // Another account writes as usual.
    const other = await newAccount();
    expect((await call("POST", "/events/evt_missing/resend", { key: other.key })).status).toBe(404);
  });

  it("closes writes and new accounts once the sandbox wrote its rows for the day, and still answers reads", async () => {
    const { key } = await newAccount();
    await awayFromEdge(DAY);
    const day = Math.floor(Date.now() / DAY) * DAY;
    await env.DB.prepare("INSERT INTO rate_windows (key, window_start, count) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count")
      .bind(ROWS_WRITTEN_KEY, day, rowsWrittenPerDay(env as unknown as Env))
      .run();
    const refused = await call("POST", "/events/evt_missing/resend", { key });
    expect(refused.status).toBe(429);
    expect((refused.body as { error: { message: string } }).error.message).toContain("The sandbox reached its writes for today");
    const signup = await op("createSandboxAccount", "/sandbox/accounts", {
      body: { email: `${crypto.randomUUID()}@example.com`, type: "business" },
      headers: { "cf-connecting-ip": "192.0.2.70" },
    });
    expect(signup.status).toBe(429);
    expect((await op("getAccount", "/account", { key })).status).toBe(200);
    // The uptime monitor hears of it.
    const health = await SELF.fetch("https://sandbox.troqpay.com/health");
    expect(health.status).toBe(503);
    expect(((await health.json()) as { checks: Record<string, string> }).checks.writes).toBe("closed");
  });

  it("counts the rows each request writes toward the sandbox's day", async () => {
    const rows = () => value<number>("SELECT count AS value FROM rate_windows WHERE key = ?", ROWS_WRITTEN_KEY);
    const { key } = await newAccount();
    const afterSignup = (await rows()) ?? 0;
    expect(afterSignup).toBeGreaterThan(0);
    await op("getAccount", "/account", { key });
    const afterFirstRead = (await rows())!;
    // A read writes nothing after the account's first call of the day.
    await op("getAccount", "/account", { key });
    expect(await rows()).toBe(afterFirstRead);
    const created = await op("createRecipient", "/recipients", {
      key,
      body: { type: "spei", name: "Luis Pérez", clabe: "012180001183597198" },
    });
    expect(created.status).toBe(201);
    expect((await rows())!).toBeGreaterThan(afterFirstRead + 2);
  });

  it("answers 429 with the limiter's period when it refuses, and counts in the instance even when it allows", async () => {
    const refusing = { limit: async () => ({ success: false }) } as unknown as RateLimit;
    await expect(rateLimit(refusing, `key:${crypto.randomUUID()}`, { limit: 100, periodSeconds: 10 }, now)).rejects.toMatchObject({
      status: 429,
      extra: { retryAfterSeconds: 10 },
    });
    // A binding that never refuses still meets the per-instance count.
    const allowing = { limit: async () => ({ success: true }) } as unknown as RateLimit;
    for (const limiter of [allowing, undefined]) {
      const key = `key:${crypto.randomUUID()}`;
      await rateLimit(limiter, key, { limit: 1, periodSeconds: 60 }, now);
      await expect(rateLimit(limiter, key, { limit: 1, periodSeconds: 60 }, now)).rejects.toMatchObject({ status: 429 });
    }
  });

  it("allows 30 resends per account in each hour, the same count on every server", async () => {
    expect(RESENDS_PER_HOUR).toBe(30);
    const db = new Db(env.DB);
    const hour = Math.floor(now / HOUR) * HOUR;
    const at = hour + 30 * 60_000;
    for (let index = 0; index < RESENDS_PER_HOUR; index += 1) await consumeWindow(db, "resend:acct_a", RESENDS_PER_HOUR, HOUR, at);
    expect(await value<number>("SELECT count AS value FROM rate_windows WHERE key = 'resend:acct_a'")).toBe(RESENDS_PER_HOUR);
    await expect(consumeWindow(db, "resend:acct_a", RESENDS_PER_HOUR, HOUR, at)).rejects.toMatchObject({
      status: 429,
      extra: { retryAfterSeconds: 1800 },
    });
    // A refused call does not write.
    expect(await value<number>("SELECT count AS value FROM rate_windows WHERE key = 'resend:acct_a'")).toBe(RESENDS_PER_HOUR);
    // Another account has its own count; the next hour starts again at one.
    await consumeWindow(db, "resend:acct_b", RESENDS_PER_HOUR, HOUR, at);
    await consumeWindow(db, "resend:acct_a", RESENDS_PER_HOUR, HOUR, hour + HOUR);
    expect(await value<number>("SELECT count AS value FROM rate_windows WHERE key = 'resend:acct_a'")).toBe(1);
  });

  it("refuses a resend when the account's hour is full", async () => {
    const { id, key } = await newAccount();
    await awayFromEdge(HOUR);
    const hour = Math.floor(Date.now() / HOUR) * HOUR;
    await env.DB.prepare("INSERT INTO rate_windows (key, window_start, count) VALUES (?, ?, ?)").bind(`resend:${id}`, hour, RESENDS_PER_HOUR).run();
    const refused = await call("POST", "/events/evt_missing/resend", { key });
    expect(refused.status).toBe(429);
    expect((refused.body as { error: { code: string } }).error.code).toBe("rate_limited");
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("prunes windows older than a day, once an hour", async () => {
    const hour = Math.floor(now / HOUR) * HOUR;
    const insert = env.DB.prepare("INSERT INTO rate_windows (key, window_start, count) VALUES (?, ?, 1)");
    await env.DB.batch([insert.bind("resend:old", hour - 2 * 24 * HOUR), insert.bind("resend:recent", hour - HOUR)]);
    await runTick(env as unknown as Env, hour + 30 * 60_000);
    expect(await value<number>("SELECT COUNT(*) AS value FROM rate_windows")).toBe(2);
    await runTick(env as unknown as Env, hour + 5_000);
    // The cycle's own row count is today's window; it stays.
    expect(await value<string>("SELECT group_concat(key) AS value FROM rate_windows WHERE key LIKE 'resend:%'")).toBe("resend:recent");
  });
});

describe("idle accounts", () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const OWNED = ["api_keys", "quotes", "deposits", "recipients", "payouts", "transactions", "webhook_endpoints", "events",
    "deliveries", "idempotency", "chain_ops"];

  async function idleSince(id: string, at: number) {
    await env.DB.prepare("UPDATE accounts SET last_call_at = ? WHERE id = ?").bind(at, id).run();
  }

  async function owned(id: string): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const table of OWNED) {
      counts[table] = (await value<number>(`SELECT COUNT(*) AS value FROM ${table} WHERE account_id = ?`, id)) ?? 0;
    }
    return counts;
  }

  async function metrics(): Promise<Record<string, unknown>> {
    const response = await SELF.fetch("https://sandbox.troqpay.com/internal/metrics", { headers: { authorization: "Bearer test-admin-token" } });
    expect(response.status).toBe(200);
    return (await response.json()) as Record<string, unknown>;
  }

  it("writes the last call when the account opens, then at most once a day", async () => {
    const { id, key } = await newAccount();
    const opened = await value<number>("SELECT created_at AS value FROM accounts WHERE id = ?", id);
    expect(await value<number>("SELECT last_call_at AS value FROM accounts WHERE id = ?", id)).toBe(opened);

    expect((await call("GET", "/account", { key })).status).toBe(200);
    const first = await value<number>("SELECT first_call_at AS value FROM accounts WHERE id = ?", id);
    expect(first).toBeGreaterThanOrEqual(opened!);

    await idleSince(id, now - HOUR);
    expect((await call("GET", "/account", { key })).status).toBe(200);
    expect(await value<number>("SELECT last_call_at AS value FROM accounts WHERE id = ?", id)).toBe(now - HOUR);

    await idleSince(id, now - DAY - 1);
    expect((await call("GET", "/account", { key })).status).toBe(200);
    expect(await value<number>("SELECT last_call_at AS value FROM accounts WHERE id = ?", id)).toBeGreaterThanOrEqual(now);
    expect(await value<number>("SELECT first_call_at AS value FROM accounts WHERE id = ?", id)).toBe(first);
  });

  it("deletes an account with no API call for 90 days, with all it had, once an hour, and the metrics keep counting it", async () => {
    const sink = webhookSink();
    const idle = await newAccount();
    const active = await newAccount();
    await op("createWebhookEndpoint", "/webhook-endpoints", { key: idle.key, body: { url: "https://hooks.example.com/ok", events: ["deposit.created"] } });
    await op("createDeposit", "/deposits", { key: idle.key, body: { rail: "pix", amount: "500.00" } });
    await settle(11_000, sink.fetch);
    const recipient = await op("createRecipient", "/recipients", { key: idle.key, body: { type: "spei", name: "Luis Pérez", clabe: "012180001183597198" } });
    const quote = await op("createQuote", "/quotes", { key: idle.key, body: { type: "payout", recipientId: recipient.json.id, sourceAmount: "10.00" } });
    const payout = await op("createPayout", "/payouts", {
      key: idle.key,
      body: { quoteId: quote.json.id, recipientId: recipient.json.id, purpose: "other_services" },
      headers: { "idempotency-key": crypto.randomUUID() },
    });
    expect(payout.status).toBe(201);
    await settle(11_000, sink.fetch);
    await op("createDeposit", "/deposits", { key: active.key, body: { rail: "pix", amount: "50.00" } });

    const before = await owned(idle.id);
    for (const table of OWNED) expect(before[table], table).toBeGreaterThan(0);
    const wallet = (await value<string>("SELECT wallet_address AS value FROM accounts WHERE id = ?", idle.id))!;
    await env.DB.prepare("INSERT INTO wallet_restores (restore_id, address, status) VALUES (1, ?, 'done')").bind(wallet).run();
    expect(await value<number>("SELECT COUNT(*) AS value FROM wallets WHERE address = ? AND account_id = ?", wallet, idle.id)).toBe(1);
    const activeBefore = await owned(active.id);

    const hour = Math.ceil(Date.now() / HOUR) * HOUR;
    await idleSince(idle.id, hour - IDLE_ACCOUNT_MS);
    // Within a day of the 90 days, outside the first minute of the hour: kept.
    await idleSince(active.id, hour - IDLE_ACCOUNT_MS + DAY);
    await runTick(env as unknown as Env, hour + 30 * 60_000, { fetch: sink.fetch });
    expect(await value<number>("SELECT COUNT(*) AS value FROM accounts")).toBe(2);

    const result = await runTick(env as unknown as Env, hour + 5_000, { fetch: sink.fetch });
    expect(result.errors).toEqual([]);
    expect(result.processed.idle_accounts_deleted).toBe(1);
    expect(await value<number>("SELECT COUNT(*) AS value FROM accounts WHERE id = ?", idle.id)).toBe(0);
    expect(await owned(idle.id)).toEqual(Object.fromEntries(OWNED.map((table) => [table, 0])));
    expect(await value<number>("SELECT COUNT(*) AS value FROM wallets WHERE address = ?", wallet)).toBe(0);
    expect(await value<number>("SELECT COUNT(*) AS value FROM wallet_restores WHERE address = ?", wallet)).toBe(0);
    // The other account keeps everything (its deposit moved on in the cycles).
    const activeAfter = await owned(active.id);
    for (const table of OWNED) expect(activeAfter[table], table).toBeGreaterThanOrEqual(activeBefore[table]!);
    expect(activeAfter).toMatchObject({ api_keys: 1, deposits: 1 });

    const refused = await call("GET", "/account", { key: idle.key });
    expect(refused.status).toBe(401);
    expect((refused.body as { error: { code: string } }).error.code).toBe("invalid_api_key");
    expect(await metrics()).toMatchObject({ accounts: 2, called: 2, activated: 2, webhook_ok: 1, deleted: 1 });
  });

  it("waits for a movement on the chain and for a testnet restore, and keeps an account that calls again", async () => {
    const db = new Db(env.DB);
    const moving = await newAccount();
    const back = await newAccount();
    const plain = await newAccount();
    for (const { id } of [moving, back, plain]) await idleSince(id, now - IDLE_ACCOUNT_MS - 1);
    const wallet = (await value<string>("SELECT wallet_address AS value FROM accounts WHERE id = ?", plain.id))!;
    await env.DB.prepare("INSERT INTO chain_ops (id, kind, account_id, role, status, created_at) VALUES ('op_1', 'mint', ?, 'deposit', 'submitted', ?)")
      .bind(moving.id, now).run();
    await env.DB.prepare("INSERT INTO chain_ops (id, kind, destination, role, status, created_at) VALUES ('op_2', 'payment', ?, 'payout', 'pending', ?)")
      .bind(wallet, now).run();
    expect((await call("GET", "/account", { key: back.key })).status).toBe(200);

    expect(await deleteIdleAccounts(db, now)).toBe(0);
    await env.DB.prepare("UPDATE chain_ops SET status = 'applied'").run();
    await env.DB.prepare("INSERT INTO testnet_restores (status, detected_at) VALUES ('restoring', ?)").bind(now).run();
    expect(await deleteIdleAccounts(db, now)).toBe(0);
    await env.DB.prepare("UPDATE testnet_restores SET status = 'done'").run();
    await env.DB.prepare("INSERT INTO clock_state (key, value) VALUES ('deleted_accounts', ?)")
      .bind(JSON.stringify({ accounts: 5, called: 3, activated: 1, webhook_ok: 1 })).run();
    expect(await deleteIdleAccounts(db, now)).toBe(2);
    expect(await value<string>("SELECT group_concat(id) AS value FROM accounts")).toBe(back.id);
    expect(JSON.parse((await value<string>("SELECT value FROM clock_state WHERE key = 'deleted_accounts'"))!)).toEqual({
      accounts: 7,
      called: 3,
      activated: 1,
      webhook_ok: 1,
    });
  });

  it("keeps a payment the deleted account made to another account, which a testnet restore counts", async () => {
    const db = new Db(env.DB);
    const sender = await newAccount();
    const receiver = await newAccount();
    const to = (await value<string>("SELECT wallet_address AS value FROM accounts WHERE id = ?", receiver.id))!;
    await op("createDeposit", "/deposits", { key: sender.key, body: { rail: "pix", amount: "500.00" } });
    await settle();
    const recipient = await op("createRecipient", "/recipients", { key: sender.key, body: { type: "stellar", name: "Receiver", address: to } });
    const quote = await op("createQuote", "/quotes", { key: sender.key, body: { type: "payout", recipientId: recipient.json.id, targetAmount: "20.00" } });
    const payout = await op("createPayout", "/payouts", {
      key: sender.key,
      body: { quoteId: quote.json.id, recipientId: recipient.json.id, purpose: "other_services" },
      headers: { "idempotency-key": crypto.randomUUID() },
    });
    expect(payout.status).toBe(201);
    await settle();
    const before = (await restoreAmounts(db, [to])).get(to);
    expect(before).toBeGreaterThan(0n);

    await idleSince(sender.id, now - IDLE_ACCOUNT_MS - 1);
    expect(await deleteIdleAccounts(db, now)).toBe(1);
    expect((await restoreAmounts(db, [to])).get(to)).toBe(before);
    expect(await value<number>("SELECT COUNT(*) AS value FROM chain_ops WHERE account_id = ?", sender.id)).toBe(1);
  });

  it("counts an account without a last call from its opening", async () => {
    const old = await newAccount();
    const recent = await newAccount();
    await env.DB.prepare("UPDATE accounts SET last_call_at = NULL, created_at = ? WHERE id = ?").bind(now - IDLE_ACCOUNT_MS - 1, old.id).run();
    await env.DB.prepare("UPDATE accounts SET last_call_at = NULL WHERE id = ?").bind(recent.id).run();
    expect(await deleteIdleAccounts(new Db(env.DB), now)).toBe(1);
    expect(await value<string>("SELECT group_concat(id) AS value FROM accounts")).toBe(recent.id);
  });

  it("refuses a call whose account is deleted after its key is read", async () => {
    const { id, key } = await newAccount();
    await idleSince(id, now - IDLE_ACCOUNT_MS - 1);
    // The write limit is counted between reading the key and writing the last call.
    await env.DB.prepare(`CREATE TRIGGER purge_between AFTER INSERT ON rate_windows BEGIN DELETE FROM accounts WHERE id = '${id}'; END`).run();
    try {
      const refused = await call("POST", "/recipients", { key, body: { type: "spei", name: "Luis Pérez", clabe: "012180001183597198" } });
      expect(refused.status).toBe(401);
      expect((refused.body as { error: { code: string } }).error.code).toBe("invalid_api_key");
      expect(await value<number>("SELECT COUNT(*) AS value FROM recipients")).toBe(0);
    } finally {
      await env.DB.prepare("DROP TRIGGER purge_between").run();
    }
  });
});
