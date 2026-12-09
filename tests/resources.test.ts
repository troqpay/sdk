import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TroqPay, TroqPayError, TroqPayWaitTimeoutError, type Deposit, type Payout } from "../src/index.js";
import { TEST_KEY, LIVE_KEY, contractOperations, errorResponse, jsonResponse, outcome, scriptedFetch } from "./helpers.js";

beforeEach(() => {
  vi.stubEnv("TROQPAY_BASE_URL", "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const ID = "id_1";

/** One SDK call per operation of the contract (later-phase operations are not in the SDK yet). */
const calls: Record<string, (troqpay: TroqPay) => PromiseLike<unknown>> = {
  getAccount: (t) => t.account.retrieve(),
  listBalances: (t) => t.balances.list(),
  listTransactions: (t) => t.transactions.list({ type: "fee" }),
  getTransaction: (t) => t.transactions.retrieve(ID),
  getTransactionReceipt: (t) => t.transactions.receipt(ID),
  getStatement: (t) => t.statements.retrieve({ from: "2026-12-01", to: "2026-12-31" }),
  listReceivingDetails: (t) => t.receivingDetails.list(),
  createDeposit: (t) => t.deposits.create({ rail: "pix", amount: "500.00" }),
  listDeposits: (t) => t.deposits.list(),
  getDeposit: (t) => t.deposits.retrieve(ID),
  createQuote: (t) => t.quotes.create({ type: "deposit", rail: "pix", sourceAmount: "500.00" }),
  createRecipient: (t) => t.recipients.create({ type: "spei", name: "Luis Pérez", clabe: "012180001183597198" }),
  listRecipients: (t) => t.recipients.list(),
  getRecipient: (t) => t.recipients.retrieve(ID),
  deleteRecipient: (t) => t.recipients.delete(ID),
  createPayout: (t) => t.payouts.create({ recipientId: "rcp_1", sourceAmount: "10.00", purpose: "goods" }),
  listPayouts: (t) => t.payouts.list(),
  getPayout: (t) => t.payouts.retrieve(ID),
  cancelPayout: (t) => t.payouts.cancel(ID),
  createWebhookEndpoint: (t) =>
    t.webhookEndpoints.create({ url: "https://example.com/hooks", events: ["deposit.completed"] }),
  listWebhookEndpoints: (t) => t.webhookEndpoints.list(),
  getWebhookEndpoint: (t) => t.webhookEndpoints.retrieve(ID),
  updateWebhookEndpoint: (t) => t.webhookEndpoints.update(ID, { enabled: false }),
  deleteWebhookEndpoint: (t) => t.webhookEndpoints.delete(ID),
  rotateWebhookEndpointSecret: (t) => t.webhookEndpoints.rotateSecret(ID),
  listEvents: (t) => t.events.list(),
  getEvent: (t) => t.events.retrieve(ID),
  resendEvent: (t) => t.events.resend(ID, { endpointId: "we_1" }),
  createSandboxAccount: (t) => t.sandbox.createAccount({ email: "dev@example.com" }),
  createSandboxIncomingPayment: (t) =>
    t.sandbox.createIncomingPayment({ currency: "USD", rail: "ach", amount: "200.00" }),
  approveSandboxPayout: (t) => t.sandbox.approvePayout(ID),
};

/** A body every operation can parse: a page for lists, an object for the rest. */
const anyBody = () => jsonResponse({ data: [], nextCursor: null, id: ID, status: "completed" });

describe("contract coverage", () => {
  const { operations, operationIdLines } = contractOperations();
  const current = operations.filter((operation) => !operation.later);

  it("reads every operation of openapi.yaml", () => {
    expect(operations.length).toBeGreaterThan(30);
    expect(operations).toHaveLength(operationIdLines);
    expect(operations.every((operation) => operation.operationId !== "")).toBe(true);
    expect(operations.some((operation) => operation.later)).toBe(true);
  });

  it("has an SDK call for every operation that is not marked for a later phase", () => {
    expect(Object.keys(calls).sort()).toEqual(current.map((operation) => operation.operationId).sort());
  });

  it.each(current.map((operation) => [operation.operationId, operation] as const))(
    "%s calls the contract's method and path",
    async (operationId, operation) => {
      const { fetch, requests } = scriptedFetch(anyBody());
      await calls[operationId]!(new TroqPay({ apiKey: TEST_KEY, fetch }));
      expect(requests).toHaveLength(1);
      const url = new URL(requests[0]!.url);
      expect(requests[0]!.method).toBe(operation.method);
      expect(`${url.origin}${url.pathname}`).toBe(
        `https://sandbox.troqpay.com/v1${operation.path.replace(/\{[^}]+\}/gu, ID)}`,
      );
      expect(requests[0]!.headers.Authorization).toBe(
        operationId === "createSandboxAccount" ? undefined : `Bearer ${TEST_KEY}`,
      );
      expect(requests[0]!.headers["Idempotency-Key"] !== undefined).toBe(operation.method === "POST");
    },
  );

  it.each(
    current
      .filter((operation) => operation.method === "POST")
      .map((operation) => [operation.operationId, operation.idempotencyKey] as const),
  )("%s is retried after a 500 only when the contract lists Idempotency-Key (%s)", async (operationId, listed) => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { fetch, requests } = scriptedFetch(
      errorResponse(500, { type: "internal_error", code: "internal_error" }),
      anyBody(),
    );
    const result = await outcome(Promise.resolve(calls[operationId]!(new TroqPay({ apiKey: TEST_KEY, fetch }))));
    expect(requests).toHaveLength(listed ? 2 : 1);
    expect(result.error === undefined).toBe(listed);
  });
});

describe("pagination", () => {
  const deposit = (id: string) => ({ id, status: "completed" });

  it("sends nothing until awaited, then returns the first page", async () => {
    const { fetch, requests } = scriptedFetch(jsonResponse({ data: [deposit("dep_3")], nextCursor: "c3" }));
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    const list = troqpay.deposits.list({ limit: 1 });
    expect(requests).toHaveLength(0);
    const page = await list;
    expect(page).toEqual({ data: [deposit("dep_3")], nextCursor: "c3" });
    expect(requests).toHaveLength(1);
  });

  it("walks every page with for await, keeping the filters", async () => {
    const { fetch, requests } = scriptedFetch(
      jsonResponse({ data: [deposit("dep_5"), deposit("dep_4")], nextCursor: "c4" }),
      jsonResponse({ data: [deposit("dep_3"), deposit("dep_2")], nextCursor: "c2" }),
      jsonResponse({ data: [deposit("dep_1")], nextCursor: null }),
    );
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    const ids: string[] = [];
    for await (const item of troqpay.deposits.list({ status: "completed", limit: 2 })) ids.push(item.id);
    expect(ids).toEqual(["dep_5", "dep_4", "dep_3", "dep_2", "dep_1"]);
    expect(requests.map((request) => new URL(request.url).search)).toEqual([
      "?status=completed&limit=2",
      "?status=completed&limit=2&cursor=c4",
      "?status=completed&limit=2&cursor=c2",
    ]);
  });

  it("reuses a first page that was already awaited", async () => {
    const { fetch, requests } = scriptedFetch(
      jsonResponse({ data: [deposit("dep_2")], nextCursor: "c2" }),
      jsonResponse({ data: [deposit("dep_1")], nextCursor: null }),
    );
    const list = new TroqPay({ apiKey: TEST_KEY, fetch }).deposits.list();
    await list;
    const ids: string[] = [];
    for await (const item of list) ids.push(item.id);
    expect(ids).toEqual(["dep_2", "dep_1"]);
    expect(requests).toHaveLength(2);
  });

  it("stops when the API repeats a cursor", async () => {
    const { fetch } = scriptedFetch(
      jsonResponse({ data: [deposit("dep_2")], nextCursor: "c2" }),
      jsonResponse({ data: [deposit("dep_1")], nextCursor: "c2" }),
    );
    const list = new TroqPay({ apiKey: TEST_KEY, fetch }).deposits.list();
    const ids: string[] = [];
    const iterate = async () => {
      for await (const item of list) ids.push(item.id);
    };
    await expect(iterate()).rejects.toBeInstanceOf(TroqPayError);
    expect(ids).toEqual(["dep_2", "dep_1"]);
  });
});

function depositIn(status: string, extra: Partial<Deposit> = {}) {
  return jsonResponse({ id: "dep_1", livemode: false, status, creditedAmount: "89.55", ...extra });
}

function payoutIn(status: string, extra: Partial<Payout> = {}) {
  return jsonResponse({ id: "po_1", livemode: false, status, approvalUrl: null, ...extra });
}

describe("deposits.waitFor", () => {
  it("reads until the deposit completes", async () => {
    const { fetch, requests } = scriptedFetch(
      depositIn("awaiting_payment"),
      depositIn("processing"),
      depositIn("completed", { fee: { percent: "1.49", fixed: "0.00", total: "7.45", currency: "BRL" } }),
    );
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    const received = await troqpay.deposits.waitFor("dep_1", { intervalMs: 1 });
    expect(received.status).toBe("completed");
    if (received.status === "completed") expect(`${received.creditedAmount} ${received.fee.currency}`).toBe("89.55 BRL");
    expect(requests.map((request) => request.url)).toEqual(Array(3).fill("https://sandbox.troqpay.com/v1/deposits/dep_1"));
  });

  it.each(["failed", "refunded", "expired"])("returns a deposit that ends %s", async (status) => {
    const { fetch } = scriptedFetch(depositIn("processing"), depositIn(status));
    const result = await new TroqPay({ apiKey: TEST_KEY, fetch }).deposits.waitFor("dep_1", { intervalMs: 1 });
    expect(result.status).toBe(status);
  });

  it("throws TroqPayWaitTimeoutError with the last deposit read", async () => {
    const { fetch, requests } = scriptedFetch(...Array.from({ length: 50 }, () => depositIn("under_review")));
    const result = await outcome(
      new TroqPay({ apiKey: TEST_KEY, fetch }).deposits.waitFor("dep_1", { intervalMs: 5, timeoutMs: 30 }),
    );
    expect(result.error).toBeInstanceOf(TroqPayWaitTimeoutError);
    expect(result.error).toMatchObject({ status: "under_review", timeoutMs: 30, resource: { id: "dep_1" } });
    expect(requests.length).toBeGreaterThanOrEqual(2);
  });

  it("stops when the signal aborts", async () => {
    const { fetch } = scriptedFetch(...Array.from({ length: 50 }, () => depositIn("processing")));
    const controller = new AbortController();
    const waiting = outcome(
      new TroqPay({ apiKey: TEST_KEY, fetch }).deposits.waitFor("dep_1", { intervalMs: 5, signal: controller.signal }),
    );
    setTimeout(() => controller.abort(new Error("stop")), 20);
    expect(((await waiting).error as Error).message).toBe("stop");
  });
});

describe("payouts.waitFor", () => {
  it("returns as soon as the payout waits for approval", async () => {
    const approvalUrl = "https://app.troqpay.com/account/send?payment=po_1";
    const { fetch, requests } = scriptedFetch(payoutIn("awaiting_approval", { livemode: true, approvalUrl }));
    const payout = await new TroqPay({ apiKey: LIVE_KEY, fetch }).payouts.waitFor("po_1");
    expect(payout).toMatchObject({ status: "awaiting_approval", approvalUrl });
    expect(requests).toHaveLength(1);
  });

  it.each(["completed", "failed", "refunded", "cancelled", "expired"])(
    "returns a payout that ends %s",
    async (status) => {
      const { fetch } = scriptedFetch(payoutIn("processing"), payoutIn("under_review"), payoutIn(status));
      const payout = await new TroqPay({ apiKey: TEST_KEY, fetch }).payouts.waitFor("po_1", { intervalMs: 1 });
      expect(payout.status).toBe(status);
    },
  );

  it("keeps waiting through approval with throughApproval", async () => {
    const { fetch, requests } = scriptedFetch(
      payoutIn("awaiting_approval"),
      payoutIn("awaiting_approval"),
      payoutIn("processing"),
      payoutIn("completed"),
    );
    const payout = await new TroqPay({ apiKey: TEST_KEY, fetch }).payouts.waitFor("po_1", {
      throughApproval: true,
      intervalMs: 1,
    });
    expect(payout.status).toBe("completed");
    expect(requests).toHaveLength(4);
  });

  it("says where the payment is approved when the wait times out", async () => {
    const sandbox = scriptedFetch(...Array.from({ length: 50 }, () => payoutIn("awaiting_approval")));
    const inSandbox = await outcome(
      new TroqPay({ apiKey: TEST_KEY, fetch: sandbox.fetch }).payouts.waitFor("po_1", {
        throughApproval: true,
        intervalMs: 5,
        timeoutMs: 20,
      }),
    );
    expect(inSandbox.error).toBeInstanceOf(TroqPayWaitTimeoutError);
    expect((inSandbox.error as Error).message).toContain("sandbox.approvePayout()");
    const production = scriptedFetch(...Array.from({ length: 50 }, () => payoutIn("awaiting_approval", { livemode: true })));
    const inProduction = await outcome(
      new TroqPay({ apiKey: LIVE_KEY, fetch: production.fetch }).payouts.waitFor("po_1", {
        throughApproval: true,
        intervalMs: 5,
        timeoutMs: 20,
      }),
    );
    expect((inProduction.error as Error).message).toContain(
      "The account owner approves the payment in the TroqPay app.",
    );
  });

  it("checks its options", async () => {
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch: scriptedFetch().fetch });
    await expect(troqpay.payouts.waitFor("")).rejects.toBeInstanceOf(TroqPayError);
    await expect(troqpay.payouts.waitFor("po_1", { intervalMs: 0 })).rejects.toBeInstanceOf(TroqPayError);
    await expect(troqpay.deposits.waitFor("dep_1", { timeoutMs: -1 })).rejects.toBeInstanceOf(TroqPayError);
  });
});

describe("downloads", () => {
  it("returns the receipt and the statement as bytes", async () => {
    const pdf = new TextEncoder().encode("%PDF-1.4 test");
    const { fetch, requests } = scriptedFetch(
      new Response(pdf, { headers: { "content-type": "application/pdf" } }),
      new Response(new Uint8Array([0x50, 0x4b]), { headers: { "content-type": "application/octet-stream" } }),
    );
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    const receipt = await troqpay.transactions.receipt("txn_1");
    expect(receipt).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(receipt)).toBe("%PDF-1.4 test");
    expect(requests[0]!.headers.Accept).toBe("application/pdf, application/json");
    const sheet = await troqpay.statements.retrieve({ from: "2026-12-01", to: "2026-12-31", format: "xlsx" });
    expect(Array.from(sheet)).toEqual([0x50, 0x4b]);
    expect(requests[1]!.url).toBe(
      "https://sandbox.troqpay.com/v1/statements?from=2026-12-01&to=2026-12-31&format=xlsx",
    );
    expect(requests[1]!.headers.Accept).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet, application/json",
    );
  });

  it("reads an error on a download as JSON", async () => {
    const { fetch } = scriptedFetch(errorResponse(409, { type: "conflict_error", code: "receipt_not_available" }));
    const result = await outcome(new TroqPay({ apiKey: TEST_KEY, fetch }).transactions.receipt("txn_1"));
    expect(result.error).toMatchObject({ status: 409, code: "receipt_not_available" });
  });
});
