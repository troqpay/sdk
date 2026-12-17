/**
 * One account cannot stop the sandbox for everybody: amounts have a ceiling,
 * a movement Stellar cannot take fails alone, a failing step leaves the rest
 * of the clock cycle running, /health reports a stuck clock, and webhooks
 * reach only public addresses, with the same limits as production.
 */
import { Keypair } from "@stellar/stellar-base";
import { env, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { isSendableAmount } from "../src/chain/batch";
import { testUsdc } from "../src/chain/keys";
import { createSandboxAccount } from "../src/domain/accounts";
import { pricePayout } from "../src/domain/pricing";
import { deliverDue, isPublicWebhookUrl } from "../src/domain/webhooks";
import type { Env } from "../src/env";
import { runTick } from "../src/jobs";
import { Db, Writes } from "../src/lib/db";
import { FakeTestnet } from "./fake-testnet";
import { newAccount, op } from "./helpers";

const issuer = Keypair.random();
const asset = testUsdc(issuer.publicKey());
const TABLES = ["accounts", "wallets", "api_keys", "quotes", "deposits", "recipients", "payouts", "transactions",
  "webhook_endpoints", "events", "deliveries", "idempotency", "chain_ops", "clock_state", "testnet_restores", "wallet_restores"];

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

describe("/health", () => {
  async function health() {
    const response = await SELF.fetch("https://sandbox.troqpay.com/health");
    return { status: response.status, body: (await response.json()) as { status: string; checks: Record<string, string> } };
  }

  it("answers 200 while work moves and 503 when a movement waits more than 10 minutes", async () => {
    expect(await health()).toEqual({ status: 200, body: { status: "ok", checks: { chain: "ok", clock: "ok", webhooks: "ok" } } });
    await env.DB.prepare(
      `INSERT INTO chain_ops (id, kind, wallet_address, amount, role, status, created_at)
       VALUES ('op_old', 'mint', 'GX', '1.00', 'deposit_settle', 'pending', ?)`,
    ).bind(Date.now() - 11 * 60_000).run();
    expect(await health()).toEqual({ status: 503, body: { status: "degraded", checks: { chain: "stalled", clock: "ok", webhooks: "ok" } } });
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
