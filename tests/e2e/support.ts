/** Helpers for the end-to-end tests: sandbox accounts and a local webhook receiver. */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { inject } from "vitest";

import { TroqPay, type CompletedDeposit } from "../../src/index.js";

let accounts = 0;

/** A new approved sandbox account and a client with its key. */
export async function newAccount(name = "Acme Ltda"): Promise<{ apiKey: string; troqpay: TroqPay }> {
  accounts += 1;
  const baseUrl = inject("sandboxUrl");
  const { apiKey } = await TroqPay.createSandboxAccount(
    { email: `sdk-e2e-${Date.now()}-${accounts}@example.com`, name },
    { baseUrl },
  );
  return { apiKey, troqpay: new TroqPay({ apiKey, baseUrl }) };
}

/** Polls often: in the offline sandbox, payments settle in about a second. */
export const often = { intervalMs: 250 };

/** Adds reais by Pix and waits for the USDC. BRL 500 becomes 89.55 USDC. */
export async function fund(troqpay: TroqPay, amount = "500.00"): Promise<CompletedDeposit> {
  const deposit = await troqpay.deposits.create({ rail: "pix", amount });
  const received = await troqpay.deposits.waitFor(deposit.id, often);
  if (received.status !== "completed") throw new Error(`The deposit ${received.id} ended ${received.status}`);
  return received;
}

export type Delivery = { headers: Record<string, string>; rawBody: Buffer };

/** An HTTP server on this machine that records webhook deliveries and answers 200. */
export async function webhookReceiver() {
  const deliveries: Delivery[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
      }
      deliveries.push({ headers, rawBody: Buffer.concat(chunks) });
      response.writeHead(200, { "content-type": "text/plain" }).end("ok");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    deliveries,
    /** The first delivery that matches, waiting up to `timeoutMs`. */
    async next(match: (delivery: Delivery) => boolean, timeoutMs = 30_000): Promise<Delivery> {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = deliveries.find(match);
        if (found) return found;
        if (Date.now() > deadline) throw new Error(`No matching delivery within ${timeoutMs} ms`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The event type of a delivery body. */
export function eventType(delivery: Delivery): string {
  return (JSON.parse(delivery.rawBody.toString("utf8")) as { type: string }).type;
}
