/**
 * The SDK against the sandbox: USDC between two accounts, a payout that waits
 * for approval, signed webhooks, pagination and API errors.
 */
import { describe, expect, inject, it } from "vitest";

import {
  TroqPayAPIError,
  TroqPayWaitTimeoutError,
  type EventDetail,
  type TroqPay,
  type Transaction,
  type WebhookDelivery,
} from "../../src/index.js";
import { eventType, fund, newAccount, often, webhookReceiver } from "./support.js";

const CLABE = "012180001183597198";

const cents = (amount: string) => Math.round(Number(amount) * 100);

describe("USDC between two sandbox accounts", () => {
  it("sends 5 USDC to another account's Stellar address", async () => {
    const ana = await newAccount("Ana Souza");
    const luis = await newAccount("Luis Pérez");
    await fund(ana.troqpay);

    const details = await luis.troqpay.receivingDetails.list();
    const usdc = details.data.find((detail) => detail.currency === "USDC");
    const address = usdc?.details && "address" in usdc.details ? usdc.details.address : "";
    expect(address).toMatch(/^G[A-Z2-7]{55}$/u);

    const wallet = await ana.troqpay.recipients.create({ type: "stellar", name: "Luis", address });
    const quote = await ana.troqpay.quotes.create({ type: "payout", recipientId: wallet.id, targetAmount: "5.00" });
    expect(quote).toMatchObject({
      rail: "stellar",
      sourceAmount: "6.00",
      targetAmount: "5.00",
      targetCurrency: "USDC",
      fee: { total: "1.00", currency: "USDC" },
    });
    const payout = await ana.troqpay.payouts.create({ quoteId: quote.id, recipientId: wallet.id });
    const sent = await ana.troqpay.payouts.waitFor(payout.id, often);
    expect(sent.status).toBe("completed");
    expect(sent.stellarTxHash).toMatch(/^[0-9a-f]{64}$/u);

    const incoming = await luis.troqpay.deposits.list({ rail: "stellar" });
    expect(incoming.data[0]).toMatchObject({
      status: "completed",
      amount: "5.00",
      currency: "USDC",
      stellarTxHash: sent.stellarTxHash,
      sender: { name: "Ana Souza" },
    });
    const [anaBalance] = (await ana.troqpay.balances.list()).data;
    const [luisBalance] = (await luis.troqpay.balances.list()).data;
    expect(anaBalance).toMatchObject({ available: "83.55", pending: "0.00" });
    expect(luisBalance).toMatchObject({ available: "5.00", pending: "0.00" });

    // Every statement line, two per page; the balance is their sum.
    const lines: Transaction[] = [];
    for await (const line of ana.troqpay.transactions.list({ limit: 2 })) lines.push(line);
    expect(lines.map((line) => [line.type, line.direction, line.amount, line.status])).toEqual([
      ["fee", "debit", "1.00", "completed"],
      ["payout", "debit", "5.00", "completed"],
      ["fee", "debit", "1.35", "completed"],
      ["deposit", "credit", "90.90", "completed"],
    ]);
    const sum = lines.reduce((total, line) => total + (line.direction === "credit" ? 1 : -1) * cents(line.amount), 0);
    expect(sum).toBe(cents(anaBalance!.available));
  });
});

describe("approval", () => {
  it("keeps a payout of .99 in awaiting_approval until sandbox.approvePayout", async () => {
    const { troqpay } = await newAccount();
    await fund(troqpay);
    const luis = await troqpay.recipients.create({ type: "spei", name: "Luis Pérez", clabe: CLABE });
    const payout = await troqpay.payouts.create({ recipientId: luis.id, sourceAmount: "20.99", purpose: "goods" });
    expect(payout).toMatchObject({ status: "awaiting_approval", approvalUrl: null });

    // By default waitFor returns while the payout waits for approval, as it would in production.
    const waiting = await troqpay.payouts.waitFor(payout.id, often);
    expect(waiting.status).toBe("awaiting_approval");

    // Through approval, it keeps waiting, and the payout does not move on its own.
    const timedOut = await troqpay.payouts
      .waitFor(payout.id, { ...often, throughApproval: true, timeoutMs: 3_000 })
      .catch((error: unknown) => error);
    expect(timedOut).toBeInstanceOf(TroqPayWaitTimeoutError);
    expect(timedOut).toMatchObject({ status: "awaiting_approval", resource: { id: payout.id } });

    const approved = await troqpay.sandbox.approvePayout(payout.id);
    expect(approved.status).toBe("processing");
    const done = await troqpay.payouts.waitFor(payout.id, { ...often, throughApproval: true });
    expect(done).toMatchObject({ status: "completed", sourceAmount: "20.99", targetCurrency: "MXN" });
  });
});

/** Waits until a delivery of the event has been sent, so its request is stored. */
async function sentDelivery(troqpay: TroqPay, eventId: string): Promise<WebhookDelivery> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const event: EventDetail = await troqpay.events.retrieve(eventId);
    const sent = event.deliveries.find((delivery) => delivery.request.headers["troqpay-signature"]);
    if (sent) return sent;
    if (Date.now() > deadline) throw new Error(`No delivery of ${eventId} was sent`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe("webhooks", () => {
  it("delivers signed events that webhooks.verify accepts", async () => {
    const { troqpay } = await newAccount();
    // The offline sandbox runs on this machine and can reach a local server.
    const receiver = inject("offline") ? await webhookReceiver() : null;
    try {
      const endpoint = await troqpay.webhookEndpoints.create({
        url: receiver ? `${receiver.url}/troqpay` : "https://troqpay-sdk-e2e.invalid/webhooks",
        events: ["deposit.created", "deposit.completed"],
      });
      expect(endpoint.secret).toMatch(/^whsec_[0-9a-f]{48}$/u);
      const deposit = await troqpay.deposits.create({ rail: "pix", amount: "100.00" });
      await troqpay.deposits.waitFor(deposit.id, often);

      if (receiver) {
        const delivery = await receiver.next((item) => eventType(item) === "deposit.completed");
        const header = delivery.headers["troqpay-signature"];
        const event = await troqpay.webhooks.verify(delivery.rawBody, header, endpoint.secret);
        expect(event).toMatchObject({
          type: "deposit.completed",
          livemode: false,
          data: { deposit: { id: deposit.id, status: "completed" } },
        });
        const altered = Buffer.from(delivery.rawBody.toString("utf8").replace('"100.00"', '"900.00"'));
        await expect(troqpay.webhooks.verify(altered, header, endpoint.secret)).rejects.toMatchObject({
          reason: "signature_mismatch",
        });
      }

      // Each delivery keeps the request as sent, so it verifies without a public URL.
      const events = await troqpay.events.list({ type: "deposit.completed", resourceId: deposit.id });
      const eventId = events.data[0]!.id;
      const stored = await sentDelivery(troqpay, eventId);
      const event = await troqpay.webhooks.verify(
        stored.request.body,
        stored.request.headers["troqpay-signature"],
        endpoint.secret,
      );
      expect(event.id).toBe(eventId);

      const before = (await troqpay.events.retrieve(eventId)).deliveries.length;
      const resent = await troqpay.events.resend(eventId, { endpointId: endpoint.id });
      expect(resent.id).toBe(eventId);
      expect(resent.deliveries.length).toBe(before + 1);
    } finally {
      await receiver?.close();
    }
  });
});

describe("errors from the sandbox", () => {
  it("maps validation, idempotency and balance errors", async () => {
    const { troqpay } = await newAccount();
    const invalid = await troqpay.recipients
      .create({ type: "spei", name: "Luis Pérez", clabe: "012180001183597190" })
      .catch((error: unknown) => error);
    expect(invalid).toBeInstanceOf(TroqPayAPIError);
    expect(invalid).toMatchObject({
      status: 400,
      type: "validation_error",
      code: "invalid_request",
      details: [{ field: "clabe", code: "invalid_clabe" }],
      requestId: expect.stringMatching(/^req_/u),
    });

    const first = await troqpay.deposits.create({ rail: "pix", amount: "10.00" }, { idempotencyKey: "order-1001" });
    const replay = await troqpay.deposits.create({ rail: "pix", amount: "10.00" }, { idempotencyKey: "order-1001" });
    expect(replay.id).toBe(first.id);
    await expect(
      troqpay.deposits.create({ rail: "pix", amount: "20.00" }, { idempotencyKey: "order-1001" }),
    ).rejects.toMatchObject({ status: 409, type: "conflict_error", code: "idempotency_key_reused" });

    const luis = await troqpay.recipients.create({ type: "spei", name: "Luis Pérez", clabe: CLABE });
    await expect(
      troqpay.payouts.create({ recipientId: luis.id, sourceAmount: "10.00", purpose: "goods" }),
    ).rejects.toMatchObject({ status: 422, type: "business_error", code: "insufficient_balance" });
  });
});
