# @troqpay/sdk

The official TypeScript SDK for the TroqPay API. Read balances and the statement, share receiving details, add money by Pix or SPEI, quote and send payments to bank accounts and Stellar wallets, and verify signed webhooks.

The API is open in production for approved TroqPay accounts, and the whole API runs in a sandbox on Stellar testnet with test money. Some operations are in the sandbox only for now; see [Going live](https://docs.troqpay.com/guides/going-live). Versions before 0.2.0 target TroqPay's previous API, which is retired.

The contract is [`openapi/openapi.yaml`](openapi/openapi.yaml) (OpenAPI 3.1). The SDK's types are generated from it.

## Install

```bash
npm install @troqpay/sdk
```

Node.js 20 or later, or any runtime with `fetch` and Web Crypto. The package is ESM only.

## Quickstart

Create a sandbox account. No key is needed for this call, and the key it returns is shown only once:

```ts
import { TroqPay } from "@troqpay/sdk";

const { apiKey } = await TroqPay.createSandboxAccount({ email: "you@example.com" });
console.log(apiKey); // tpk_test_... Save it as TROQPAY_API_KEY.
```

Then pay across borders: reais arrive by Pix and become USDC, and pesos go to a recipient in Mexico by SPEI.

```ts
import { TroqPay } from "@troqpay/sdk";

const troqpay = new TroqPay({ apiKey: process.env.TROQPAY_API_KEY! }); // tpk_test_...

// 1. BRL arrives by Pix and becomes USDC. Pay the Pix code from a bank app;
//    in the sandbox, the Pix pays itself in about 10 seconds.
const deposit = await troqpay.deposits.create({ rail: "pix", amount: "500.00" });
console.log(`Pix code: ${deposit.instructions.pixCode}`);
const received = await troqpay.deposits.waitFor(deposit.id);
if (received.status !== "completed") throw new Error(`Deposit ${received.id} ended ${received.status}`);
console.log(`Received ${received.creditedAmount} USDC, fee ${received.fee.total} ${received.fee.currency}`);

// 2. A recipient in Mexico (TroqPay finds the bank from the CLABE)
const luis = await troqpay.recipients.create({
  type: "spei", name: "Luis Pérez", relationship: "person", clabe: "012180001183597198",
});

// 3. Quote with the public fee table
const quote = await troqpay.quotes.create({
  type: "payout", recipientId: luis.id, sourceAmount: received.creditedAmount,
});
console.log(`Luis gets ${quote.targetAmount} MXN, fee ${quote.fee.total} ${quote.fee.currency}`);

// 4. Send pesos by SPEI. In production, the payout waits until the account
//    owner approves the payment in the TroqPay app.
const payout = await troqpay.payouts.create({
  quoteId: quote.id, recipientId: luis.id, purpose: "other_services",
});
const done = await troqpay.payouts.waitFor(payout.id);
if (done.status === "awaiting_approval") {
  console.log(`Payout ${done.id} waits until the account owner approves the payment in the TroqPay app: ${done.approvalUrl}`);
} else {
  console.log(`Payout ${done.id}: ${done.status}`);
}
```

```text
Pix code: 000201...
Received 89.55 USDC, fee 7.45 BRL
Luis gets 1551.96 MXN, fee 3.33 USDC
Payout po_...: completed
```

The same code is in [`examples/quickstart.ts`](examples/quickstart.ts): `TROQPAY_API_KEY=tpk_test_... npx tsx examples/quickstart.ts`. The sandbox uses fixed test exchange rates.

## Keys and environments

| Key | API | Money |
| --- | --- | --- |
| `tpk_test_...` | `https://sandbox.troqpay.com/v1` | Test USDC on Stellar testnet, with no value |
| `tpk_live_...` | `https://api.troqpay.com/v1` | Real money |

- The SDK picks the API from the key prefix, so the same code runs in both.
- `baseUrl` points the SDK to another API root, with or without `/v1`. For example, this repository serves an offline sandbox with `npm run sandbox:offline` (Node.js 22) at `http://localhost:8787`: `new TroqPay({ apiKey, baseUrl: "http://localhost:8787" })`. With a test key, the SDK also reads `TROQPAY_BASE_URL` from the environment.
- A live key always goes to production unless you pass `baseUrl` in code, and it needs `https`.
- Keep live keys on your server. In a browser, the SDK refuses `tpk_live_` keys; `tpk_test_` keys work, and the sandbox accepts calls from web pages.
- Other options: `timeoutMs` (each attempt, default 30 seconds), `maxRetries` (default 2) and `fetch` (default: the global `fetch`).

## Calls

```ts
await troqpay.account.retrieve();
await troqpay.balances.list();
await troqpay.receivingDetails.list();

troqpay.transactions.list({ type: "fee" });
await troqpay.transactions.retrieve("txn_...");
await troqpay.transactions.receipt("txn_..."); // PDF bytes
await troqpay.statements.retrieve({ from: "2026-12-01", to: "2026-12-31", format: "xlsx" }); // bytes

await troqpay.deposits.create({ rail: "spei", amount: "1000.00", payerClabe: "002180012345678906" });
troqpay.deposits.list({ status: "completed" });
await troqpay.deposits.retrieve("dep_...");
await troqpay.deposits.waitFor("dep_...");

await troqpay.quotes.create({ type: "deposit", rail: "pix", sourceAmount: "500.00" });

await troqpay.recipients.create({ type: "pix", name: "Maria Silva", pixKey: { type: "email", key: "maria@example.com" } });
troqpay.recipients.list();
await troqpay.recipients.retrieve("rcp_...");
await troqpay.recipients.delete("rcp_...");

await troqpay.payouts.create({ recipientId: "rcp_...", targetAmount: "5.00" }); // USDC to a Stellar wallet
troqpay.payouts.list({ status: "completed" });
await troqpay.payouts.retrieve("po_...");
await troqpay.payouts.cancel("po_...");
await troqpay.payouts.waitFor("po_...");

await troqpay.webhookEndpoints.create({ url: "https://example.com/troqpay", events: ["payout.completed"] });
troqpay.webhookEndpoints.list();
await troqpay.webhookEndpoints.retrieve("we_...");
await troqpay.webhookEndpoints.update("we_...", { enabled: false });
await troqpay.webhookEndpoints.delete("we_...");
await troqpay.webhookEndpoints.rotateSecret("we_...");

troqpay.events.list({ type: "payout.completed" });
await troqpay.events.retrieve("evt_...");
await troqpay.events.resend("evt_...");

// Sandbox only (tpk_test_ keys)
await troqpay.sandbox.createAccount({ email: "colleague@example.com" });
await troqpay.sandbox.createIncomingPayment({ currency: "USD", rail: "ach", amount: "200.00", senderName: "Example Customer LLC" });
await troqpay.sandbox.approvePayout("po_...");
```

API calls take options as their last argument: `timeoutMs`, `maxRetries`, `signal` and, on calls that create or change something with a POST, `idempotencyKey`. `waitFor` has its own options, below.

### Idempotency and retries

Every POST carries an `Idempotency-Key`. The SDK creates one per call and reuses it on each retry, so a retry never pays twice. To make your own retries safe too, pass your own key, such as your order ID: `troqpay.payouts.create(params, { idempotencyKey: "order-1001" })`.

After a network error, a timeout, a 429 or a 5xx, the SDK tries again up to 2 times, with exponential backoff. When the API sends `Retry-After`, the SDK waits that long; if it asks for more than a minute, the error goes to you instead. Rotating a webhook secret, creating a sandbox account and approving a sandbox payout are retried only after a 429, since the API does not deduplicate them.

### Pagination

`list` calls return the first page when awaited, and every item when iterated:

```ts
const { data, nextCursor } = await troqpay.payouts.list({ limit: 20 });

for await (const payout of troqpay.payouts.list({ status: "completed" })) {
  console.log(payout.id, payout.targetAmount, payout.targetCurrency);
}
```

### Waiting for deposits and payouts

- `deposits.waitFor(id)` returns the deposit when it is `completed`, `failed`, `refunded` or `expired`. Check `status`: once it is `completed`, `creditedAmount` is the USDC added to your balance.
- `payouts.waitFor(id)` returns the payout when it reaches a final status (`completed`, `failed`, `refunded`, `cancelled` or `expired`), or as soon as it is `awaiting_approval`, with its `approvalUrl`. To keep waiting while the account owner approves the payment in the TroqPay app, pass `{ throughApproval: true, timeoutMs }`.
- Options: `timeoutMs` (default 2 minutes), `intervalMs` (default 1 second) and `signal`. When the time runs out, `waitFor` throws `TroqPayWaitTimeoutError` with the last `status` it read.

For long waits, webhooks are a better fit.

## Webhook verification

Each delivery has a `TroqPay-Signature` header. `webhooks.verify` checks it and returns the event:

```ts
import { TroqPay, TroqPaySignatureError } from "@troqpay/sdk";

const troqpay = new TroqPay({ apiKey: process.env.TROQPAY_API_KEY! });

// A handler for any runtime with Request and Response.
export async function POST(request: Request): Promise<Response> {
  const rawBody = await request.text();
  try {
    const event = await troqpay.webhooks.verify(
      rawBody,
      request.headers.get("troqpay-signature"),
      process.env.TROQPAY_WEBHOOK_SECRET!, // whsec_...
    );
    if (event.type === "payout.completed") console.log(`Paid: ${event.data.payout.id}`);
    return new Response(null, { status: 200 });
  } catch (error) {
    if (error instanceof TroqPaySignatureError) return new Response(error.reason, { status: 400 });
    throw error;
  }
}
```

- Pass the raw body exactly as it arrived, as a string or bytes. A body that was parsed and serialized again does not match. With Express, for example, use `express.raw({ type: "application/json" })` on the webhook route.
- The SDK computes HMAC-SHA256 with Web Crypto, compares it in constant time with every `v1` value (after a secret rotation there are two for 24 hours), and accepts a timestamp up to 5 minutes away from your clock.
- On failure it throws `TroqPaySignatureError`, whose `reason` is `malformed_header`, `signature_mismatch` or `timestamp_outside_tolerance`.
- Without a client: `import { verifyWebhook } from "@troqpay/sdk"`, with the same arguments.
- TroqPay tries a failed delivery again later. Use the event `id` to skip one you already processed.
- `events.retrieve(id)` keeps each delivery as sent (`deliveries[].request`), so you can verify a signature even when your URL is not public. `events.resend(id)` sends the event again.

## Errors

Every error the SDK throws extends `TroqPayError`.

| Error | When | Fields |
| --- | --- | --- |
| `TroqPayAPIError` | The API answered with an error status. | `status`, `type`, `code`, `message`, `requestId`, `details`, `retryable`, `amountRange`, `retryAfter` |
| `TroqPayConnectionError` | No answer came back: the network failed. | `cause` |
| `TroqPayTimeoutError` | An attempt took longer than `timeoutMs`. It extends `TroqPayConnectionError`. | `timeoutMs` |
| `TroqPayWaitTimeoutError` | `waitFor` ran out of time. | `status`, `resource`, `timeoutMs` |
| `TroqPaySignatureError` | A webhook delivery failed verification. | `reason` |
| `TroqPayConfigurationError` | The SDK cannot work as set up: no key, a live key in a browser, a sandbox call with a live key. | |

```ts
import { TroqPayAPIError } from "@troqpay/sdk";

try {
  await troqpay.payouts.create({ recipientId: "rcp_...", sourceAmount: "100.00", purpose: "goods" });
} catch (error) {
  if (!(error instanceof TroqPayAPIError)) throw error;
  if (error.code === "insufficient_balance") console.log("Add money first.");
  else console.error(error.status, error.type, error.code, error.message, error.requestId);
}
```

Use `type` and `code` in your logic: `message` is for people and can change. On validation errors, `details` lists each field with a problem. Include `requestId` when you contact support.

## Sandbox

- A new sandbox account is approved at once, and all its receiving details are active, with test numbers.
- Pix and SPEI deposits pay themselves, and payouts complete, in about 10 seconds. Quotes use the public fee table and fixed test exchange rates.
- `sandbox.createIncomingPayment` simulates money arriving at your receiving details.
- Special values force other outcomes. They work on the cents of an amount, or on a word in the sender's or the recipient's name:

| Cents | Name contains | Deposit | Payout |
| --- | --- | --- | --- |
| `.13` | `Fail` | `failed` | `failed` |
| `.66` | `Refund` | `refunded` | `completed`, then `refunded` |
| `.77` | | `expired` | `expired` |
| `.88` | `Review` | `under_review`, then `completed` | `under_review`, then `completed` |
| `.99` | | | `awaiting_approval` until `sandbox.approvePayout` |

## Going live

Production is open for approved TroqPay accounts. Going live takes these steps:

1. Get your account approved in the TroqPay app.
2. Create a `tpk_live_` key in the developer settings of the TroqPay app. It is shown once and is valid for one year.
3. Swap the key. The SDK picks the production API from the key prefix, so the code stays the same. If you pass `baseUrl` for a local sandbox, drop it.
4. In production, each payout waits until the account owner approves it in the TroqPay app, within 24 hours. `payouts.waitFor` returns it with status `awaiting_approval` and its `approvalUrl`. Until webhooks open in production, follow the payout by reading it.
5. Rehearse that path in the sandbox: a payout with an amount ending in `.99` waits in `awaiting_approval` until you call `sandbox.approvePayout`.
6. Production moves real money at real exchange rates, and `sandbox.*` calls do not exist there. Deposits, receiving details, the statement and webhooks answer 501 `not_available_yet` in production for now.

See [Going live](https://docs.troqpay.com/guides/going-live) for what production has today and what it checks.

## Development

```bash
npm install
npm run lint    # types, contract lint, generated types up to date, sandbox typecheck
npm test        # unit tests, sandbox tests and the end-to-end tests
npm run build
```

- `npm run generate:types` regenerates `src/generated/openapi.ts` from the contract. Commit it: `npm run lint` fails when it is out of date.
- `npm run e2e` starts the offline sandbox of this repository on free ports (Node.js 22), runs `examples/quickstart.ts` unchanged, and checks USDC between two accounts, approval, signed webhooks, pagination and errors. To run the same tests against another sandbox: `TROQPAY_E2E_BASE_URL=https://sandbox.troqpay.com npm run e2e`.

## Trademarks

This SDK is independent software, not affiliated with, sponsored or endorsed by the Stellar Development Foundation. “Stellar” is a trademark of the Stellar Development Foundation.

## License

MIT
