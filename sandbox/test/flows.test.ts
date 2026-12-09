/**
 * End-to-end flows on the simulated chain: the quickstart example, the special
 * values, transfers between sandbox accounts, signed webhooks and retries,
 * and the rule that the balance is always the sum of the statement.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { sha256Hex } from "../src/lib/util";
import { call, expectContract, expectSchema, fundAccount, newAccount, op, settle, tick, webhookSink } from "./helpers";

type Json = Record<string, unknown>;

async function statementSum(key: string): Promise<{ available: number; pending: number }> {
  const lines: Json[] = [];
  let cursor: string | null = null;
  do {
    const response = await op("listTransactions", `/transactions?limit=100${cursor ? `&cursor=${cursor}` : ""}`, { key });
    lines.push(...(response.json.data as Json[]));
    cursor = response.json.nextCursor as string | null;
  } while (cursor);
  let available = 0;
  let pending = 0;
  for (const line of lines) {
    const amount = Math.round(Number(line.amount) * 100);
    if (line.status === "completed") available += line.direction === "credit" ? amount : -amount;
    if (line.status === "pending") {
      if (line.direction === "debit") {
        available -= amount;
        pending += amount;
      } else pending += amount;
    }
  }
  return { available, pending };
}

async function expectBalanceIsStatement(key: string): Promise<void> {
  const balance = await op("listBalances", "/balances", { key });
  const [usdc] = balance.json.data as Json[];
  const sum = await statementSum(key);
  expect(Math.round(Number(usdc!.available) * 100)).toBe(sum.available);
  expect(Math.round(Number(usdc!.pending) * 100)).toBe(sum.pending);
}

async function speiRecipient(key: string, name = "Luis Pérez") {
  const response = await op("createRecipient", "/recipients", {
    key,
    body: { type: "spei", name, clabe: "012180001183597198" },
  });
  return response.json.id as string;
}

async function payout(key: string, body: Json) {
  return op("createPayout", "/payouts", { key, body, headers: { "idempotency-key": crypto.randomUUID() } });
}

describe("the quickstart example: Pix in reais, USDC, SPEI out in pesos", () => {
  it("runs end to end", async () => {
    const { key } = await newAccount();
    const deposit = await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "500.00" } });
    expect(deposit.json.status).toBe("awaiting_payment");
    await settle();
    const received = await op("getDeposit", `/deposits/${deposit.json.id as string}`, { key });
    expect(received.json).toMatchObject({ status: "completed", creditedAmount: "89.55", fee: { total: "7.45", currency: "BRL" } });

    const luis = await speiRecipient(key);
    const quote = await op("createQuote", "/quotes", { key, body: { type: "payout", recipientId: luis, sourceAmount: "89.55" } });
    expect(quote.json).toMatchObject({ targetAmount: "1551.96", fee: { total: "3.33", currency: "USDC" } });

    const sent = await payout(key, { quoteId: quote.json.id, recipientId: luis, purpose: "other_services" });
    expect(sent.json.status).toBe("processing");
    await settle();
    const done = await op("getPayout", `/payouts/${sent.json.id as string}`, { key });
    expect(done.json.status).toBe("completed");

    const balance = await op("listBalances", "/balances", { key });
    expect((balance.json.data as Json[])[0]).toMatchObject({ available: "0.00", pending: "0.00" });
    const lines = await op("listTransactions", "/transactions", { key });
    expect((lines.json.data as Json[]).map((line) => [line.type, line.direction, line.amount, line.status])).toEqual([
      ["fee", "debit", "3.33", "completed"],
      ["payout", "debit", "86.22", "completed"],
      ["fee", "debit", "1.35", "completed"],
      ["deposit", "credit", "90.90", "completed"],
    ]);
    await expectBalanceIsStatement(key);
  });

  it("runs the other way: SPEI in pesos, Pix out in reais", async () => {
    const { key } = await newAccount();
    await op("createDeposit", "/deposits", { key, body: { rail: "spei", amount: "1000.00", payerClabe: "002180012345678906" } });
    await settle();
    const maria = await op("createRecipient", "/recipients", {
      key,
      body: { type: "pix", name: "Maria Silva", pixKey: { type: "email", key: "maria@example.com" } },
    });
    const sent = await payout(key, { recipientId: maria.json.id, sourceAmount: "54.72", purpose: "goods" });
    expect(sent.json).toMatchObject({ targetCurrency: "BRL", status: "processing" });
    await settle();
    await expectBalanceIsStatement(key);
  });
});

describe("special values (Sandbox tag)", () => {
  it.each([
    ["10.13", "failed"],
    ["10.66", "refunded"],
    ["10.77", "expired"],
    ["10.88", "completed"],
    ["10.99", "completed"],
    ["10.00", "completed"],
  ])("a Pix deposit of %s ends %s", async (amount, status) => {
    const { key } = await newAccount();
    const deposit = await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount } });
    await settle(11_000);
    const final = await op("getDeposit", `/deposits/${deposit.json.id as string}`, { key });
    expect(final.json.status).toBe(status);
    await expectBalanceIsStatement(key);
  });

  it("a deposit in review waits a minute, then completes", async () => {
    const { key } = await newAccount();
    const deposit = await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "10.88" } });
    await tick(11_000);
    expect((await op("getDeposit", `/deposits/${deposit.json.id as string}`, { key })).json.status).toBe("under_review");
    await tick(11_000 + 61_000);
    expect((await op("getDeposit", `/deposits/${deposit.json.id as string}`, { key })).json.status).toBe("completed");
  });

  it.each([
    ["Fail Corp", "failed"],
    ["Refund Ltd", "refunded"],
    ["Review GmbH", "completed"],
  ])("an incoming payment from %s ends %s", async (senderName, status) => {
    const { key } = await newAccount();
    const deposit = await op("createSandboxIncomingPayment", "/sandbox/incoming-payments", {
      key,
      body: { currency: "USD", rail: "wire", amount: "500.00", senderName },
    });
    await settle(11_000);
    expect((await op("getDeposit", `/deposits/${deposit.json.id as string}`, { key })).json.status).toBe(status);
  });

  it.each([
    ["20.13", "Luis Pérez", "failed"],
    ["20.66", "Luis Pérez", "refunded"],
    ["20.77", "Luis Pérez", "expired"],
    ["20.88", "Luis Pérez", "completed"],
    ["20.00", "Fail Bank", "failed"],
    ["20.00", "Refund Ltd", "refunded"],
  ])("a payout of %s to %s ends %s, and the balance matches the statement", async (amount, name, status) => {
    const { key } = await newAccount();
    await fundAccount(key);
    const recipientId = await speiRecipient(key, name);
    const created = await payout(key, { recipientId, sourceAmount: amount, purpose: "goods" });
    await settle(11_000);
    const final = await op("getPayout", `/payouts/${created.json.id as string}`, { key });
    expect(final.json.status).toBe(status);
    await expectBalanceIsStatement(key);
    const balance = await op("listBalances", "/balances", { key });
    const available = (balance.json.data as Json[])[0]!.available;
    // Failed, refunded and expired payouts give the money back.
    expect(available).toBe(status === "completed" ? (89.55 - Number(amount)).toFixed(2) : "89.55");
  });

  it("a payout of .99 waits for approval until approveSandboxPayout", async () => {
    const { key } = await newAccount();
    await fundAccount(key);
    const recipientId = await speiRecipient(key);
    const created = await payout(key, { recipientId, sourceAmount: "20.99", purpose: "goods" });
    expect(created.json).toMatchObject({ status: "awaiting_approval", approvalUrl: null });
    expect(created.json.expiresAt).toEqual(expect.any(String));
    const held = await op("listBalances", "/balances", { key });
    expect((held.json.data as Json[])[0]).toMatchObject({ available: "68.56", pending: "20.99" });
    await settle(11_000);
    expect((await op("getPayout", `/payouts/${created.json.id as string}`, { key })).json.status).toBe("awaiting_approval");
    await tick(3_600_000 + 1_000);
    expect((await op("getPayout", `/payouts/${created.json.id as string}`, { key })).json.status).toBe("expired");
  });

  it("needs a purpose for someone else, not for the holder's own Pix key", async () => {
    const { key } = await newAccount();
    await fundAccount(key);
    const recipientId = await speiRecipient(key);
    const missing = await payout(key, { recipientId, sourceAmount: "10.00" });
    expect(missing.status).toBe(422);
    expect((missing.json.error as Json).code).toBe("purpose_required");
    const own = await op("createRecipient", "/recipients", {
      key,
      body: { type: "pix", name: "Acme Ltda", relationship: "self", pixKey: { type: "cnpj", key: "11.222.333/0001-81" } },
    });
    expect(own.json.ownAccountVerified).toBe(true);
    const toSelf = await payout(key, { recipientId: own.json.id, sourceAmount: "10.00" });
    expect(toSelf.status).toBe(201);
  });
});

describe("USDC between sandbox accounts", () => {
  it("arrives at once as a deposit with the sender's name", async () => {
    const ana = await newAccount({ name: "Ana Souza" });
    const luis = await newAccount({ name: "Luis Pérez" });
    await fundAccount(ana.key);
    const details = await op("listReceivingDetails", "/receiving-details", { key: luis.key });
    const address = ((details.json.data as Json[])[0]!.details as Json).address as string;
    const wallet = await op("createRecipient", "/recipients", {
      key: ana.key,
      body: { type: "stellar", name: "Luis", address },
    });
    const duplicate = await op("createRecipient", "/recipients", { key: ana.key, body: { type: "stellar", name: "Luis again", address } });
    expect(duplicate.status).toBe(409);
    const sent = await payout(ana.key, { recipientId: wallet.json.id, targetAmount: "5.00" });
    expect(sent.json).toMatchObject({ sourceAmount: "6.00", targetAmount: "5.00", targetCurrency: "USDC" });
    await tick(0);
    const inbound = await op("listDeposits", "/deposits?rail=stellar", { key: luis.key });
    const [deposit] = inbound.json.data as Json[];
    expect(deposit).toMatchObject({ status: "completed", amount: "5.00", sender: { name: "Ana Souza", stellarAddress: expect.any(String) } });
    expect(deposit!.stellarTxHash).toMatch(/^[0-9a-f]{64}$/u);
    await settle();
    expect((await op("getPayout", `/payouts/${sent.json.id as string}`, { key: ana.key })).json).toMatchObject({
      status: "completed",
      stellarTxHash: deposit!.stellarTxHash,
    });
    const anaBalance = await op("listBalances", "/balances", { key: ana.key });
    expect((anaBalance.json.data as Json[])[0]).toMatchObject({ available: "83.55" });
    const luisBalance = await op("listBalances", "/balances", { key: luis.key });
    expect((luisBalance.json.data as Json[])[0]).toMatchObject({ available: "5.00" });
    await expectBalanceIsStatement(ana.key);
    await expectBalanceIsStatement(luis.key);
  });
});

/** A receiver's check, written from the contract's steps (Webhooks tag). */
async function verify(header: string, body: string, secret: string, nowSeconds: number): Promise<boolean> {
  const parts = header.split(",");
  const t = Number(parts.find((part) => part.startsWith("t="))?.slice(2));
  const signatures = parts.filter((part) => part.startsWith("v1=")).map((part) => part.slice(3));
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  for (const signature of signatures) {
    const bytes = new Uint8Array(signature.match(/../gu)!.map((pair) => Number.parseInt(pair, 16)));
    if ((await crypto.subtle.verify("HMAC", key, bytes, encoder.encode(`${t}.${body}`))) && Math.abs(nowSeconds - t) <= 300) return true;
  }
  return false;
}

describe("webhooks", () => {
  it("delivers signed events that match the contract", async () => {
    const { key } = await newAccount();
    const sink = webhookSink();
    const endpoint = await op("createWebhookEndpoint", "/webhook-endpoints", {
      key,
      body: { url: "https://hooks.example.com/ok", events: ["deposit.created", "deposit.completed"] },
    });
    await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "100.00" } });
    await settle(11_000, sink.fetch);
    expect(sink.received.map((delivery) => (JSON.parse(delivery.body) as Json).type)).toEqual(["deposit.created", "deposit.completed"]);
    for (const delivery of sink.received) {
      expect(delivery.headers["content-type"]).toBe("application/json");
      expect(await verify(delivery.headers["troqpay-signature"]!, delivery.body, endpoint.json.secret as string, Math.floor(Date.now() / 1000) + 30)).toBe(true);
      expect(await verify(delivery.headers["troqpay-signature"]!, `${delivery.body} `, endpoint.json.secret as string, Math.floor(Date.now() / 1000) + 30)).toBe(false);
      expect(await verify(delivery.headers["troqpay-signature"]!, delivery.body, endpoint.json.secret as string, Math.floor(Date.now() / 1000) + 400)).toBe(false);
      const event = JSON.parse(delivery.body) as Json;
      expectSchema("DepositEvent", event);
    }
    const metrics = await call("GET", "/../internal/metrics", { headers: { authorization: "Bearer test-admin-token" } });
    expect(metrics.status).toBe(200);
  });

  it("retries a failed delivery after a minute", async () => {
    const { key } = await newAccount();
    const sink = webhookSink();
    await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: { url: "https://hooks.example.com/fail", events: ["deposit.created"] } });
    await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "10.00" } });
    await tick(0, sink.fetch);
    expect(sink.received).toHaveLength(1);
    await tick(30_000, sink.fetch);
    expect(sink.received).toHaveLength(1);
    await tick(61_000, sink.fetch);
    expect(sink.received).toHaveLength(2);
    const events = await op("listEvents", "/events?type=deposit.created", { key });
    const detail = await op("getEvent", `/events/${((events.json.data as Json[])[0] as Json).id as string}`, { key });
    expect((detail.json.deliveries as Json[]).map((delivery) => [delivery.attempt, delivery.status])).toEqual([
      [1, "failed"],
      [2, "failed"],
      [3, "pending"],
    ]);
  });

  it("signs with both secrets for 24 hours after a rotation", async () => {
    const { key } = await newAccount();
    const sink = webhookSink();
    const endpoint = await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: { url: "https://hooks.example.com/ok", events: ["deposit.created"] } });
    const rotated = await op("rotateWebhookEndpointSecret", `/webhook-endpoints/${endpoint.json.id as string}/rotate-secret`, { key });
    await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "10.00" } });
    await tick(0, sink.fetch);
    const [delivery] = sink.received;
    const header = delivery!.headers["troqpay-signature"]!;
    expect(header.match(/v1=/gu)).toHaveLength(2);
    const now = Math.floor(Date.now() / 1000);
    expect(await verify(header, delivery!.body, rotated.json.secret as string, now)).toBe(true);
    expect(await verify(header, delivery!.body, endpoint.json.secret as string, now)).toBe(true);
    expect(await verify(header, delivery!.body, `whsec_${"0".repeat(48)}`, now)).toBe(false);
  });
});

describe("requests", () => {
  it("answers 429 with Retry-After when a key sends too many requests", async () => {
    const { key } = await newAccount();
    let limited = null;
    for (let index = 0; index < 120 && !limited; index += 1) {
      const response = await call("GET", "/account", { key });
      if (response.status === 429) limited = response;
    }
    expect(limited).not.toBeNull();
    expectContract("getAccount", limited!);
    expect(Number(limited!.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("refuses a key without the scope", async () => {
    const { id } = await newAccount();
    const key = `tpk_test_${"R".repeat(40)}`;
    await env.DB.prepare("INSERT INTO api_keys (id, account_id, secret_hash, last_four, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind("key_readonly", id, await sha256Hex(key), "RRRR", JSON.stringify(["read"]), Date.now())
      .run();
    expect((await op("getAccount", "/account", { key })).status).toBe(200);
    const denied = await op("createPayout", "/payouts", { key, body: {}, headers: { "idempotency-key": "x" } });
    expect(denied.status).toBe(403);
    expect((denied.json.error as Json).code).toBe("missing_scope");
  });

  it("answers CORS preflights and unknown routes", async () => {
    const preflight = await call("OPTIONS", "/payouts", { headers: { origin: "https://stackblitz.com" } });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    expect(preflight.headers.get("access-control-allow-headers")).toContain("Idempotency-Key");
    const unknown = await call("GET", "/nothing-here");
    expect(unknown.status).toBe(404);
    expect((unknown.body as Json).error).toMatchObject({ type: "not_found_error", code: "route_not_found" });
    expect(unknown.headers.get("request-id")).toMatch(/^req_/u);
  });

  it("rejects malformed JSON with the error envelope", async () => {
    const { key } = await newAccount();
    const response = await op("createDeposit", "/deposits", { key, raw: "{not json", headers: { "content-type": "application/json" } });
    expect(response.status).toBe(400);
    expect((response.json.error as Json).code).toBe("invalid_json");
  });
});
