/**
 * Recovery after a testnet reset, against a simulated testnet (no network).
 * The clock funds the issuer again, recreates every wallet with the same key
 * and mints back its USDC once, also when the network is reset again in the
 * middle of the restore or the result of a transaction is lost.
 */
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-base";
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import { buildBatchTransaction } from "../src/chain/batch";
import { testUsdc } from "../src/chain/keys";
import { createSandboxAccount } from "../src/domain/accounts";
import type { Env } from "../src/env";
import { runTick } from "../src/jobs";
import { Db } from "../src/lib/db";
import { toUnits } from "../src/lib/money";
import { FakeTestnet } from "./fake-testnet";
import { call, op } from "./helpers";

type Json = Record<string, unknown>;

const issuer = Keypair.random();
const asset = testUsdc(issuer.publicKey());
const walletKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(5)));
const TABLES = [
  "accounts",
  "wallets",
  "api_keys",
  "quotes",
  "deposits",
  "recipients",
  "payouts",
  "transactions",
  "webhook_endpoints",
  "events",
  "deliveries",
  "idempotency",
  "chain_ops",
  "clock_state",
  "testnet_restores",
  "wallet_restores",
];

/** Testnet mode with this file's issuer; two wallets per transaction, so a restore takes several. */
function testnet(vars: Partial<Env> = {}): Env {
  return {
    ...(env as unknown as Env),
    STELLAR_MODE: "testnet",
    ISSUER_SECRET: issuer.secret(),
    WALLET_KEY: walletKey,
    POOL_TARGET: "0",
    WALLET_BATCH_SIZE: "2",
    ...vars,
  };
}

let now = Date.now();
let failures: unknown[] = [];

beforeEach(async () => {
  await env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
  now = Date.now();
  failures = [];
});

type CycleOptions = { env?: Env; stepMs?: number; max?: number };

/** One clock cycle, `stepMs` later. A cycle that fails is retried by the next one, as on the alarm. */
async function cycle(chain: FakeTestnet, options: CycleOptions = {}): Promise<void> {
  now += options.stepMs ?? 2_000;
  try {
    // A step that fails is reported in the result; the rest of the cycle runs.
    failures.push(...(await runTick(options.env ?? testnet(), now, { fetch: chain.fetch })).errors);
  } catch (error) {
    failures.push(error);
  }
}

async function until(chain: FakeTestnet, done: () => Promise<boolean>, options: CycleOptions = {}): Promise<void> {
  const max = options.max ?? 200;
  for (let index = 0; index < max; index += 1) {
    if (await done()) return;
    await cycle(chain, options);
  }
  throw new Error(`Not done after ${max} cycles. Failed cycles: ${failures.map(String).join("; ")}`);
}

async function value<T>(sql: string, ...params: unknown[]): Promise<T | undefined> {
  const row = await env.DB.prepare(sql).bind(...params).first<{ value: T }>();
  return row?.value;
}

/** Nothing left to send to the network or to apply. */
async function quiet(): Promise<boolean> {
  const left = await value<number>("SELECT COUNT(*) AS value FROM chain_ops WHERE status IN ('pending', 'submitted', 'done', 'failed')");
  return left === 0;
}

async function restore(): Promise<Json | null> {
  const metrics = await call("GET", "/../internal/metrics", { headers: { authorization: "Bearer test-admin-token" } });
  expect(metrics.status).toBe(200);
  return (metrics.body as Json).restore as Json | null;
}

async function testnetAccount(name: string) {
  const { account, apiKey } = await createSandboxAccount(
    new Db(env.DB),
    testnet(),
    { email: `${crypto.randomUUID()}@example.com`, type: "business", name },
    now,
  );
  return { id: account.id, key: apiKey, wallet: account.wallet_address };
}

async function payout(key: string, body: Json) {
  return op("createPayout", "/payouts", { key, body, headers: { "idempotency-key": crypto.randomUUID() } });
}

/**
 * A bootstrapped network and two accounts. Ana received 89.55 USDC, sent 5 to
 * Luis (plus the 1 USDC fee) and 20 to a bank, and has 20.99 held by a payout
 * that waits for approval: 63.55 in her wallet. Luis has 5.
 */
async function busySandbox(chain: FakeTestnet) {
  chain.fund(issuer.publicKey());
  const ana = await testnetAccount("Ana Souza");
  const luis = await testnetAccount("Luis Pérez");
  const deposit = await op("createDeposit", "/deposits", { key: ana.key, body: { rail: "pix", amount: "500.00" } });
  await until(chain, async () => (await value("SELECT status AS value FROM deposits WHERE id = ?", deposit.json.id)) === "completed");
  const wallet = await op("createRecipient", "/recipients", { key: ana.key, body: { type: "stellar", name: "Luis", address: luis.wallet } });
  const bank = await op("createRecipient", "/recipients", {
    key: ana.key,
    body: { type: "spei", name: "Luis Pérez", clabe: "012180001183597198" },
  });
  const sent = await payout(ana.key, { recipientId: wallet.json.id, targetAmount: "5.00" });
  const paid = await payout(ana.key, { recipientId: bank.json.id, sourceAmount: "20.00", purpose: "goods" });
  const held = await payout(ana.key, { recipientId: bank.json.id, sourceAmount: "20.99", purpose: "goods" });
  expect(held.json.status).toBe("awaiting_approval");
  const completed = "SELECT COUNT(*) AS value FROM payouts WHERE id IN (?, ?) AND status = 'completed'";
  await until(chain, async () => (await quiet()) && (await value(completed, sent.json.id, paid.json.id)) === 2);
  expect(chain.balance(ana.wallet)).toBe(toUnits("63.55"));
  expect(chain.balance(luis.wallet)).toBe(toUnits("5.00"));
  return { ana, luis, held: held.json.id as string };
}

describe("testnet reset", () => {
  it("brings back the issuer, every wallet and its USDC, then movements go on", async () => {
    const chain = new FakeTestnet(issuer.publicKey(), asset);
    const { ana, luis, held } = await busySandbox(chain);

    chain.reset();
    await until(chain, async () => (await restore())?.status === "done");

    expect(chain.accounts.get(issuer.publicKey())?.homeDomain).toBe("sandbox.troqpay.com");
    // The same addresses with the same USDC, minted once. Ana's includes the 20.99 still held.
    expect(chain.balance(ana.wallet)).toBe(toUnits("63.55"));
    expect(chain.balance(luis.wallet)).toBe(toUnits("5.00"));
    expect(chain.minted).toEqual(new Map([[ana.wallet, toUnits("63.55")], [luis.wallet, toUnits("5.00")]]));
    expect(await restore()).toMatchObject({
      id: 1,
      status: "done",
      wallets: { total: 2, pending: 0, submitted: 0, done: 2, failed: 0 },
      minted: "68.55",
    });
    expect(failures).toEqual([]);

    const approved = await op("approveSandboxPayout", `/sandbox/payouts/${held}/approve`, { key: ana.key });
    expect(approved.json.status).toBe("processing");
    await until(chain, async () => (await quiet()) && (await value("SELECT status AS value FROM payouts WHERE id = ?", held)) === "completed");
    expect(chain.balance(ana.wallet)).toBe(toUnits("42.56"));
    const balance = await op("listBalances", "/balances", { key: ana.key });
    expect((balance.json.data as Json[])[0]).toMatchObject({ available: "42.56", pending: "0.00" });
  });

  it("starts over when the network is reset again in the middle of a restore", async () => {
    const chain = new FakeTestnet(issuer.publicKey(), asset);
    const { ana, luis } = await busySandbox(chain);
    // Three more wallets in the pool: five wallets, restored two per transaction.
    const free = "SELECT COUNT(*) AS value FROM wallets WHERE status = 'ready' AND account_id IS NULL";
    await until(chain, async () => (await value(free)) === 3, { env: testnet({ POOL_TARGET: "3" }) });
    const pool = (await env.DB.prepare("SELECT address FROM wallets WHERE account_id IS NULL").all<{ address: string }>()).results;

    chain.reset();
    await until(chain, async () => ((await restore())?.wallets as Json | undefined)?.done === 2);
    expect(await restore()).toMatchObject({ id: 1, status: "restoring", wallets: { total: 5, pending: 3, submitted: 0, done: 2 } });

    chain.reset();
    await until(chain, async () => (await restore())?.status === "done");

    const restores = await env.DB.prepare("SELECT id, status FROM testnet_restores ORDER BY id").all();
    expect(restores.results).toEqual([
      { id: 1, status: "superseded" },
      { id: 2, status: "done" },
    ]);
    expect(await restore()).toMatchObject({ id: 2, wallets: { total: 5, done: 5, failed: 0 }, minted: "68.55" });
    for (const row of pool) expect(chain.balance(row.address)).toBe(0n);
    expect(chain.balance(ana.wallet)).toBe(toUnits("63.55"));
    expect(chain.balance(luis.wallet)).toBe(toUnits("5.00"));
    // Minted once on the network that is left, the wallets restored before the second reset included.
    expect(chain.minted).toEqual(new Map([[ana.wallet, toUnits("63.55")], [luis.wallet, toUnits("5.00")]]));
  });

  // Sends recorded per wallet: a lost batch goes again; one that landed is found on the network.
  it.each([
    ["lands, but reads as not found", "hide", 1],
    ["never lands", "lose", 2],
    ["lands, but its answer never arrives", "drop-response", 0],
  ] as const)("mints once when a restore transaction %s", async (_label, fault, sends) => {
    const chain = new FakeTestnet(issuer.publicKey(), asset);
    const { ana, luis } = await busySandbox(chain);
    chain.reset();
    chain.faults.push(fault);
    await until(chain, async () => (await restore())?.status === "done", { stepMs: 5_000 });
    expect(chain.minted).toEqual(new Map([[ana.wallet, toUnits("63.55")], [luis.wallet, toUnits("5.00")]]));
    expect(chain.balance(ana.wallet)).toBe(toUnits("63.55"));
    expect(await restore()).toMatchObject({ wallets: { done: 2, failed: 0 }, minted: "68.55" });
    expect(failures).toHaveLength(fault === "drop-response" ? 1 : 0);
    const attempts = await env.DB.prepare("SELECT DISTINCT attempts FROM wallet_restores").all<{ attempts: number }>();
    expect(attempts.results).toEqual([{ attempts: sends }]);
  });

  it("sends a movement that was in flight at the reset again, once the restore is done", async () => {
    const chain = new FakeTestnet(issuer.publicKey(), asset);
    const { ana, luis } = await busySandbox(chain);
    const deposit = await op("createDeposit", "/deposits", { key: ana.key, body: { rail: "pix", amount: "100.00" } });
    const id = deposit.json.id as string;
    const mint = "SELECT o.status AS value FROM chain_ops o JOIN deposits d ON d.settle_op_id = o.id WHERE d.id = ?";
    await until(chain, async () => (await value(mint, id)) === "submitted");

    chain.reset();
    await until(chain, async () => (await value("SELECT status AS value FROM deposits WHERE id = ?", id)) === "completed", { stepMs: 5_000 });

    const credited = toUnits((await op("getDeposit", `/deposits/${id}`, { key: ana.key })).json.creditedAmount as string);
    expect(credited).toBeGreaterThan(0n);
    // The restore minted what had landed; the deposit's own mint went out after it.
    expect(chain.balance(ana.wallet)).toBe(toUnits("63.55") + credited);
    expect(chain.minted).toEqual(new Map([[ana.wallet, toUnits("63.55") + credited], [luis.wallet, toUnits("5.00")]]));
    expect((await restore())?.status).toBe("done");
  });

  it("restores nothing on a sandbox that was never bootstrapped", async () => {
    const chain = new FakeTestnet(issuer.publicKey(), asset);
    await testnetAccount("Ana Souza");
    const result = await runTick(testnet(), (now += 2_000), { fetch: chain.fetch });
    expect(result.errors.join("\n")).toMatch(/bootstrap/u);
    expect(await value<number>("SELECT COUNT(*) AS value FROM testnet_restores")).toBe(0);
    expect(await restore()).toBeNull();
  });
});

describe("restore transactions", () => {
  it("recreate a wallet with its USDC in one transaction, and can set the home domain", () => {
    const gone = Keypair.random();
    const existing = Keypair.random();
    const { envelope } = buildBatchTransaction({
      issuer,
      sequence: "10",
      asset,
      ops: [
        { kind: "create_wallet", wallet: gone.publicKey() },
        { kind: "mint", wallet: gone.publicKey(), amount: "63.55" },
        { kind: "trust", wallet: existing.publicKey() },
      ],
      walletKeys: new Map([
        [gone.publicKey(), gone],
        [existing.publicKey(), existing],
      ]),
      homeDomain: "sandbox.troqpay.com",
    });
    const transaction = TransactionBuilder.fromXDR(envelope, Networks.TESTNET) as unknown as {
      source: string;
      signatures: unknown[];
      operations: Array<{ type: string; source?: string; homeDomain?: string }>;
    };
    expect(transaction.source).toBe(issuer.publicKey());
    expect(transaction.operations.map((operation) => operation.type)).toEqual([
      "setOptions",
      "createAccount",
      "changeTrust",
      "payment",
      "payment",
      "changeTrust",
    ]);
    expect(transaction.operations[0]!.homeDomain).toBe("sandbox.troqpay.com");
    expect(transaction.operations[5]!.source).toBe(existing.publicKey());
    expect(transaction.signatures).toHaveLength(3);
  });
});
