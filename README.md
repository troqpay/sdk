# @troqpay/sdk

> **Notice (December 2026):** This package targets TroqPay's previous API, which is retired: the Pix checkout API, `api-test.troqpay.com`, `trq_test_` keys and USDT withdrawals no longer exist. A new version for the TroqPay account on Stellar is in progress. See https://docs.troqpay.com.

Official JavaScript/TypeScript SDK for the troqpay API.

Use it from a backend runtime. Do not expose `trq_test_` or `trq_live_` keys in browser or mobile client code.

## Install

```bash
npm install @troqpay/sdk
```

## Quickstart

```ts
import { Troqpay } from "@troqpay/sdk";

const troqpay = new Troqpay({
  apiKey: process.env.TROQPAY_API_KEY!,
});

const checkout = await troqpay.checkouts.create(
  {
    amount: 12990,
    description: "Plano Pro",
    externalId: "order_1001",
    customer: {
      name: "Maria Silva",
      email: "maria@example.com",
    },
    metadata: {
      plan: "pro",
    },
  },
  {
    idempotencyKey: "order_1001",
  }
);

console.log(checkout.checkoutUrl);
```

The SDK selects the API from the key prefix:

- `trq_test_` uses `https://api-test.troqpay.com`.
- `trq_live_` uses `https://api.troqpay.com`.

An explicit `baseUrl` always takes precedence. Keys with another prefix require
an explicit `baseUrl`.

## Staging or local API

```ts
const troqpay = new Troqpay({
  apiKey: process.env.TROQPAY_API_KEY!,
  baseUrl: "https://troqpay-api-staging-production.up.railway.app",
});
```

## Resources

```ts
await troqpay.checkouts.create(payload, { idempotencyKey: "order_1001" });
await troqpay.checkouts.retrieve("chk_4a8b3c1d5e6f2a9b0c1d");
await troqpay.balance.retrieve();
await troqpay.health.retrieve();
await troqpay.withdrawals.create(
  { rail: "BRL_PIX", amount: "100.00" },
  { idempotencyKey: "withdrawal_1001" }
);
await troqpay.withdrawals.retrieve("wdr_4a8b3c1d5e6f2a9b0c1d");
```

## AI agents and vibecoders

Use the SDK when your agent runs inside your own backend. Keep the API key in
the server environment and pass only business intent from the AI layer.

```ts
const health = await troqpay.health.retrieve();

const checkout = await troqpay.checkouts.create(
  {
    amount: 4997,
    description: "Checkout criado pela Elisa",
    metadata: {
      source: "ai-agent",
      project: "storefront",
    },
  },
  {
    idempotencyKey: "ai_checkout_1001",
  }
);
```

For MCP clients such as Codex or Claude, use the official agent plugin:

```bash
npm install @troqpay/agent-plugin
```

LLM-friendly docs are available at:

```text
https://docs.troqpay.com/llms.txt
```

## Errors

Failed API responses throw `TroqpayAPIError`.

```ts
import { TroqpayAPIError } from "@troqpay/sdk";

try {
  await troqpay.balance.retrieve();
} catch (error) {
  if (error instanceof TroqpayAPIError) {
    console.log(error.status, error.code, error.requestId);
  }
}
```
