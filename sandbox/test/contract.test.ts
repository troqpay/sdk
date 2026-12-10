/**
 * One test per operationId of openapi/openapi.yaml. Every response is checked
 * against the contract (status, Request-Id, content type and JSON schema).
 * The last test fails if an operation of the contract has no test here.
 */
import { describe, expect, it } from "vitest";

import { call, expectContract, fundAccount, newAccount, op, operations, settle, tick, webhookSink } from "./helpers";
import contractDocument from "./generated/openapi.json";

type Json = Record<string, unknown>;

const SPEI_RECIPIENT = { type: "spei", name: "Luis Pérez", relationship: "person", clabe: "012180001183597198" };

async function speiRecipient(key: string): Promise<string> {
  const response = await op("createRecipient", "/recipients", { key, body: SPEI_RECIPIENT });
  expect(response.status).toBe(201);
  return response.json.id as string;
}

async function payout(key: string, body: Json, idempotencyKey = crypto.randomUUID()) {
  return op("createPayout", "/payouts", { key, body, headers: { "idempotency-key": idempotencyKey } });
}

/** The request examples of an operation, straight from the contract. */
function requestExamples(operationId: string): Json[] {
  const found = operations.get(operationId)!;
  const content = ((found.operation.requestBody as Json).content as Json)["application/json"] as Json;
  const examples = content.examples as Record<string, { value: Json }> | undefined;
  return examples ? Object.values(examples).map((example) => example.value) : [content.example as Json];
}

const tests: Record<string, () => Promise<void>> = {
  async getAccount() {
    const { key, id } = await newAccount();
    const response = await op("getAccount", "/account", { key });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ id, type: "business", status: "active", livemode: false });
    expectContract("getAccount", await call("GET", "/account"));
    expectContract("getAccount", await call("GET", "/account", { key: "tpk_live_" + "a".repeat(40) }));
  },

  async listBalances() {
    const { key } = await newAccount();
    await fundAccount(key);
    const response = await op("listBalances", "/balances", { key });
    expect(response.json.data).toEqual([{ currency: "USDC", available: "89.55", pending: "0.00", livemode: false }]);
  },

  async listTransactions() {
    const { key } = await newAccount();
    await fundAccount(key);
    const first = await op("listTransactions", "/transactions?limit=1", { key });
    const [fee] = first.json.data as Json[];
    expect(fee).toMatchObject({ type: "fee", direction: "debit", amount: "1.35", status: "completed" });
    expect(first.json.nextCursor).toEqual(expect.any(String));
    const second = await op("listTransactions", `/transactions?limit=1&cursor=${first.json.nextCursor as string}`, { key });
    const [deposit] = second.json.data as Json[];
    expect(deposit).toMatchObject({ type: "deposit", direction: "credit", amount: "90.90", receiptAvailable: true });
    expect(fee!.feeOf).toBe(deposit!.id);
    const filtered = await op("listTransactions", "/transactions?type=deposit", { key });
    expect((filtered.json.data as Json[]).map((line) => line.type)).toEqual(["deposit"]);
    expectContract("listTransactions", await call("GET", "/transactions?limit=500", { key }));
  },

  async getTransaction() {
    const { key } = await newAccount();
    await fundAccount(key);
    const list = await op("listTransactions", "/transactions?type=deposit", { key });
    const id = ((list.json.data as Json[])[0] as Json).id as string;
    const response = await op("getTransaction", `/transactions/${id}`, { key });
    expect(response.json.id).toBe(id);
    const missing = await op("getTransaction", "/transactions/txn_0000000000000000", { key });
    expect(missing.status).toBe(404);
  },

  async getTransactionReceipt() {
    const { key } = await newAccount();
    await fundAccount(key);
    const list = await op("listTransactions", "/transactions", { key });
    const [fee, deposit] = list.json.data as Json[];
    const receipt = await op("getTransactionReceipt", `/transactions/${deposit!.id as string}/receipt`, { key });
    expect(receipt.status).toBe(200);
    expect(receipt.text.startsWith("%PDF-1.4")).toBe(true);
    const none = await op("getTransactionReceipt", `/transactions/${fee!.id as string}/receipt`, { key });
    expect(none.status).toBe(409);
    expect((none.json.error as Json).code).toBe("receipt_not_available");
  },

  async getStatement() {
    const { key } = await newAccount();
    await fundAccount(key);
    const today = new Date().toISOString().slice(0, 10);
    const pdf = await op("getStatement", `/statements?from=${today}&to=${today}`, { key });
    expect(pdf.text.startsWith("%PDF-1.4")).toBe(true);
    const sheet = await op("getStatement", `/statements?from=${today}&to=${today}&format=xlsx`, { key });
    expect([...sheet.bytes.slice(0, 2)]).toEqual([0x50, 0x4b]);
    const bad = await op("getStatement", "/statements?from=yesterday&to=today", { key });
    expect(bad.status).toBe(400);
  },

  async listReceivingDetails() {
    const { key } = await newAccount({ type: "personal" });
    const response = await op("listReceivingDetails", "/receiving-details", { key });
    const rows = response.json.data as Json[];
    expect(rows.map((row) => row.currency)).toEqual(["USDC", "USD", "EUR", "BRL", "MXN"]);
    expect((rows[0]!.details as Json).address).toMatch(/^G[A-Z2-7]{55}$/u);
    expect(rows.find((row) => row.currency === "EUR")!.payers).toBe("account_holder_only");
    expect(rows.find((row) => row.currency === "MXN")).toMatchObject({ method: "deposit", details: null });
  },

  async createDeposit() {
    const { key } = await newAccount();
    for (const body of requestExamples("createDeposit")) {
      const { quoteId: _ignored, ...withoutQuote } = body;
      const response = await op("createDeposit", "/deposits", { key, body: withoutQuote });
      expect(response.status).toBe(201);
      expect(response.json).toMatchObject({ status: "awaiting_payment", rail: body.rail });
    }
    const quote = await op("createQuote", "/quotes", { key, body: { type: "deposit", rail: "pix", sourceAmount: "500.00" } });
    const quoted = await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "500.00", quoteId: quote.json.id } });
    expect(quoted.json).toMatchObject({ quoteId: quote.json.id, creditedAmount: "89.55" });
    const badClabe = await op("createDeposit", "/deposits", {
      key,
      body: { rail: "spei", amount: "1000.00", payerClabe: "002180012345678900" },
    });
    expect(badClabe.status).toBe(400);
    expect((badClabe.json.error as Json).details).toEqual([expect.objectContaining({ field: "payerClabe" })]);
  },

  async listDeposits() {
    const { key } = await newAccount();
    await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "10.00" } });
    await op("createDeposit", "/deposits", { key, body: { rail: "spei", amount: "100.00", payerClabe: "002180012345678906" } });
    const all = await op("listDeposits", "/deposits", { key });
    expect((all.json.data as Json[]).map((row) => row.rail)).toEqual(["spei", "pix"]);
    const pix = await op("listDeposits", "/deposits?rail=pix&status=awaiting_payment", { key });
    expect((pix.json.data as Json[]).length).toBe(1);
  },

  async getDeposit() {
    const { key } = await newAccount();
    const id = await fundAccount(key);
    const response = await op("getDeposit", `/deposits/${id}`, { key });
    expect(response.json).toMatchObject({ status: "completed", creditedAmount: "89.55", amount: "500.00" });
    expect(response.json.stellarTxHash).toMatch(/^[0-9a-f]{64}$/u);
  },

  async createQuote() {
    const { key } = await newAccount();
    const deposit = await op("createQuote", "/quotes", { key, body: { type: "deposit", rail: "pix", sourceAmount: "500.00" } });
    expect(deposit.status).toBe(201);
    expect(deposit.json).toMatchObject({ targetAmount: "89.55", rate: "5.50", fee: { total: "7.45", currency: "BRL" } });
    const recipientId = await speiRecipient(key);
    const payoutQuote = await op("createQuote", "/quotes", { key, body: { type: "payout", recipientId, sourceAmount: "89.55" } });
    expect(payoutQuote.json).toMatchObject({
      rail: "spei",
      targetCurrency: "MXN",
      targetAmount: "1551.96",
      fee: { percent: "1.49", fixed: "2.00", total: "3.33", currency: "USDC" },
    });
    const both = await op("createQuote", "/quotes", { key, body: { type: "payout", recipientId, sourceAmount: "1", targetAmount: "1" } });
    expect(both.status).toBe(400);
    const unknown = await op("createQuote", "/quotes", { key, body: { type: "payout", recipientId: "rcp_0000000000000000", sourceAmount: "1" } });
    expect(unknown.status).toBe(404);
  },

  async createRecipient() {
    const { key } = await newAccount();
    for (const body of requestExamples("createRecipient")) {
      const response = await op("createRecipient", "/recipients", { key, body });
      expect(response.status, JSON.stringify(response.json)).toBe(201);
      expect(response.json.type).toBe(body.type);
    }
    // SPEI without bankCode and bankName: the bank comes from the CLABE (Banxico list).
    const spei = await op("createRecipient", "/recipients", { key, body: SPEI_RECIPIENT });
    expect(spei.json.account).toEqual({ mask: "••••7198", bankName: "BBVA MEXICO", pixKeyType: null });
    const invalid = await op("createRecipient", "/recipients", { key, body: { ...SPEI_RECIPIENT, clabe: "012180001183597190" } });
    expect(invalid.status).toBe(400);
    // The account's own wallet is never a recipient, as in production (10/12).
    const details = await op("listReceivingDetails", "/receiving-details", { key });
    const own = ((details.json.data as Json[])[0]!.details as Json).address as string;
    const refused = await op("createRecipient", "/recipients", {
      key, body: { type: "stellar", name: "Own wallet", relationship: "self", address: own },
    });
    expect(refused.status).toBe(422);
    expect((refused.json.error as Json).code).toBe("recipient_is_own_wallet");
  },

  async listRecipients() {
    const { key } = await newAccount();
    await speiRecipient(key);
    await op("createRecipient", "/recipients", { key, body: requestExamples("createRecipient").find((body) => body.type === "ach")! });
    const all = await op("listRecipients", "/recipients", { key });
    expect((all.json.data as Json[]).length).toBe(2);
    const spei = await op("listRecipients", "/recipients?type=spei", { key });
    expect((spei.json.data as Json[]).map((row) => row.type)).toEqual(["spei"]);
  },

  async getRecipient() {
    const { key } = await newAccount();
    const id = await speiRecipient(key);
    const response = await op("getRecipient", `/recipients/${id}`, { key });
    expect(response.json).toMatchObject({ id, currency: "MXN", country: "MX", status: "active" });
  },

  async deleteRecipient() {
    const { key } = await newAccount();
    const id = await speiRecipient(key);
    const response = await op("deleteRecipient", `/recipients/${id}`, { key });
    expect(response.json).toEqual({ id, deleted: true });
    expect((await op("getRecipient", `/recipients/${id}`, { key })).status).toBe(404);
    expect((await op("deleteRecipient", `/recipients/${id}`, { key })).status).toBe(404);
  },

  async createPayout() {
    const { key } = await newAccount();
    await fundAccount(key);
    const recipientId = await speiRecipient(key);
    const quote = await op("createQuote", "/quotes", { key, body: { type: "payout", recipientId, sourceAmount: "89.55" } });
    const idempotencyKey = crypto.randomUUID();
    const body = { quoteId: quote.json.id, recipientId, purpose: "other_services" };
    const created = await payout(key, body, idempotencyKey);
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ status: "processing", targetAmount: "1551.96", approvalUrl: null });
    const replay = await payout(key, body, idempotencyKey);
    expect(replay.json.id).toBe(created.json.id);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const reused = await payout(key, { ...body, purpose: "goods" }, idempotencyKey);
    expect(reused.status).toBe(409);
    expect((reused.json.error as Json).code).toBe("idempotency_key_reused");
    const noKey = await op("createPayout", "/payouts", { key, body });
    expect(noKey.status).toBe(400);
    const broke = await payout(key, { recipientId, sourceAmount: "50.00", purpose: "goods" });
    expect(broke.status).toBe(422);
    expect((broke.json.error as Json).code).toBe("insufficient_balance");
  },

  async listPayouts() {
    const { key } = await newAccount();
    await fundAccount(key);
    const recipientId = await speiRecipient(key);
    await payout(key, { recipientId, sourceAmount: "10.00", purpose: "goods" });
    await payout(key, { recipientId, sourceAmount: "10.99", purpose: "goods" });
    const all = await op("listPayouts", "/payouts", { key });
    expect((all.json.data as Json[]).map((row) => row.status)).toEqual(["awaiting_approval", "processing"]);
    const waiting = await op("listPayouts", `/payouts?status=awaiting_approval&recipientId=${recipientId}`, { key });
    expect((waiting.json.data as Json[]).length).toBe(1);
  },

  async getPayout() {
    const { key } = await newAccount();
    await fundAccount(key);
    const recipientId = await speiRecipient(key);
    const created = await payout(key, { recipientId, sourceAmount: "89.55", purpose: "other_services" });
    await settle();
    const response = await op("getPayout", `/payouts/${created.json.id as string}`, { key });
    expect(response.json).toMatchObject({ status: "completed", targetAmount: "1551.96" });
    expect(response.json.stellarTxHash).toMatch(/^[0-9a-f]{64}$/u);
  },

  async cancelPayout() {
    const { key } = await newAccount();
    await fundAccount(key);
    const recipientId = await speiRecipient(key);
    const waiting = await payout(key, { recipientId, sourceAmount: "20.99", purpose: "goods" });
    expect(waiting.json.status).toBe("awaiting_approval");
    const cancelled = await op("cancelPayout", `/payouts/${waiting.json.id as string}/cancel`, { key });
    expect(cancelled.json.status).toBe("cancelled");
    const again = await op("cancelPayout", `/payouts/${waiting.json.id as string}/cancel`, { key });
    expect(again.status).toBe(409);
    const balance = await op("listBalances", "/balances", { key });
    expect((balance.json.data as Json[])[0]).toMatchObject({ available: "89.55", pending: "0.00" });
  },

  async createWebhookEndpoint() {
    const { key } = await newAccount();
    const body = requestExamples("createWebhookEndpoint")[0]!;
    const response = await op("createWebhookEndpoint", "/webhook-endpoints", { key, body });
    expect(response.status).toBe(201);
    expect(response.json.secret).toMatch(/^whsec_[0-9a-f]{48}$/u);
    // Offline mode (tests, plan B) also takes plain HTTP on a local network; never other schemes.
    const ftp = await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: { ...body, url: "ftp://example.com/hook" } });
    expect(ftp.status).toBe(400);
  },

  async listWebhookEndpoints() {
    const { key } = await newAccount();
    await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: requestExamples("createWebhookEndpoint")[0]! });
    const response = await op("listWebhookEndpoints", "/webhook-endpoints", { key });
    const [endpoint] = response.json.data as Json[];
    expect(endpoint).not.toHaveProperty("secret");
  },

  async getWebhookEndpoint() {
    const { key } = await newAccount();
    const created = await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: requestExamples("createWebhookEndpoint")[0]! });
    const response = await op("getWebhookEndpoint", `/webhook-endpoints/${created.json.id as string}`, { key });
    expect(response.json).toMatchObject({ id: created.json.id, enabled: true });
  },

  async updateWebhookEndpoint() {
    const { key } = await newAccount();
    const created = await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: requestExamples("createWebhookEndpoint")[0]! });
    const response = await op("updateWebhookEndpoint", `/webhook-endpoints/${created.json.id as string}`, {
      key,
      body: { enabled: false, events: ["payout.completed"] },
    });
    expect(response.json).toMatchObject({ enabled: false, events: ["payout.completed"] });
    const empty = await op("updateWebhookEndpoint", `/webhook-endpoints/${created.json.id as string}`, { key, body: {} });
    expect(empty.status).toBe(400);
  },

  async deleteWebhookEndpoint() {
    const { key } = await newAccount();
    const created = await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: requestExamples("createWebhookEndpoint")[0]! });
    const response = await op("deleteWebhookEndpoint", `/webhook-endpoints/${created.json.id as string}`, { key });
    expect(response.json).toEqual({ id: created.json.id, deleted: true });
    expect((await op("getWebhookEndpoint", `/webhook-endpoints/${created.json.id as string}`, { key })).status).toBe(404);
  },

  async rotateWebhookEndpointSecret() {
    const { key } = await newAccount();
    const created = await op("createWebhookEndpoint", "/webhook-endpoints", { key, body: requestExamples("createWebhookEndpoint")[0]! });
    const response = await op("rotateWebhookEndpointSecret", `/webhook-endpoints/${created.json.id as string}/rotate-secret`, { key });
    expect(response.json.secret).not.toBe(created.json.secret);
    expect(Date.parse(response.json.previousSecretExpiresAt as string) - Date.now()).toBeGreaterThan(23 * 3_600_000);
  },

  async listEvents() {
    const { key } = await newAccount();
    const id = await fundAccount(key);
    const response = await op("listEvents", `/events?resourceId=${id}`, { key });
    expect((response.json.data as Json[]).map((event) => event.type)).toEqual(["deposit.completed", "deposit.created"]);
    const completed = await op("listEvents", "/events?type=deposit.completed", { key });
    expect((completed.json.data as Json[]).length).toBe(1);
  },

  async getEvent() {
    const { key } = await newAccount();
    const sink = webhookSink();
    await op("createWebhookEndpoint", "/webhook-endpoints", {
      key,
      body: { url: "https://hooks.example.com/ok", events: ["deposit.created"] },
    });
    await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "10.00" } });
    await tick(0, sink.fetch);
    const list = await op("listEvents", "/events?type=deposit.created", { key });
    const id = ((list.json.data as Json[])[0] as Json).id as string;
    const response = await op("getEvent", `/events/${id}`, { key });
    const [delivery] = response.json.deliveries as Json[];
    expect(delivery).toMatchObject({ status: "succeeded", responseStatus: 200, attempt: 1 });
    expect((delivery!.request as Json).body).toBe(sink.received[0]!.body);
  },

  async resendEvent() {
    const { key } = await newAccount();
    const endpoint = await op("createWebhookEndpoint", "/webhook-endpoints", {
      key,
      body: { url: "https://hooks.example.com/ok", events: ["deposit.created"] },
    });
    await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: "10.00" } });
    const list = await op("listEvents", "/events", { key });
    const id = ((list.json.data as Json[])[0] as Json).id as string;
    const response = await op("resendEvent", `/events/${id}/resend`, { key, body: { endpointId: endpoint.json.id } });
    expect(response.status).toBe(202);
    expect((response.json.deliveries as Json[]).length).toBe(2);
    const all = await op("resendEvent", `/events/${id}/resend`, { key });
    expect((all.json.deliveries as Json[]).length).toBe(3);
  },

  async createSandboxAccount() {
    const created = await newAccount({ type: "personal", name: "Ana Souza" });
    expect(created.key).toMatch(/^tpk_test_[A-Za-z0-9]{40}$/u);
    expect(created.account).toMatchObject({ type: "personal", name: "Ana Souza", status: "active" });
    const invalid = await op("createSandboxAccount", "/sandbox/accounts", { body: { email: "not-an-email" } });
    expect(invalid.status).toBe(400);
  },

  async createSandboxIncomingPayment() {
    const { key } = await newAccount();
    const body = requestExamples("createSandboxIncomingPayment")[0]!;
    const response = await op("createSandboxIncomingPayment", "/sandbox/incoming-payments", { key, body });
    expect(response.status).toBe(201);
    expect(response.json).toMatchObject({ status: "processing", rail: "ach", creditedAmount: "196.02" });
    await settle();
    const deposit = await op("getDeposit", `/deposits/${response.json.id as string}`, { key });
    expect(deposit.json.status).toBe("completed");
    const wrongRail = await op("createSandboxIncomingPayment", "/sandbox/incoming-payments", {
      key,
      body: { currency: "EUR", rail: "ach", amount: "50.00" },
    });
    expect(wrongRail.status).toBe(400);
  },

  async approveSandboxPayout() {
    const { key } = await newAccount();
    await fundAccount(key);
    const recipientId = await speiRecipient(key);
    const waiting = await payout(key, { recipientId, sourceAmount: "20.99", purpose: "goods" });
    const approved = await op("approveSandboxPayout", `/sandbox/payouts/${waiting.json.id as string}/approve`, { key });
    expect(approved.json.status).toBe("processing");
    await settle();
    expect((await op("getPayout", `/payouts/${waiting.json.id as string}`, { key })).json.status).toBe("completed");
    const again = await op("approveSandboxPayout", `/sandbox/payouts/${waiting.json.id as string}/approve`, { key });
    expect(again.status).toBe(409);
  },
};

describe("contract: one test per operation", () => {
  for (const [operationId, run] of Object.entries(tests)) it(operationId, run, 20_000);

  it("covers every operationId of the contract", () => {
    const paths = (contractDocument as unknown as { paths: Record<string, Record<string, { operationId?: string }>> }).paths;
    const inContract = Object.values(paths).flatMap((item) => Object.values(item).flatMap((entry) => (entry.operationId ? [entry.operationId] : [])));
    const missing = inContract.filter((operationId) => !(operationId in tests));
    expect(missing, "operations without a test").toEqual([]);
    expect(Object.keys(tests).filter((operationId) => !inContract.includes(operationId)), "tests without an operation").toEqual([]);
    expect(inContract.length).toBe(31);
  });

  it("answers 404 route_not_found outside the contract", async () => {
    const { key } = await newAccount();
    for (const [method, path] of [
      ["GET", "/collections"],
      ["POST", "/collections"],
      ["GET", "/earnings"],
      ["POST", "/earnings/enable"],
    ] as const) {
      const response = await call(method, path, { key, ...(method === "POST" ? { body: {} } : {}) });
      expect(response.status, `${method} ${path}`).toBe(404);
      expect((response.body as Json).error).toMatchObject({ type: "not_found_error", code: "route_not_found" });
    }
  });
});
