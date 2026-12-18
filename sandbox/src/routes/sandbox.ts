/** Sandbox-only routes: create an account, simulate money arriving, approve a payout. */
import type { Hono } from "hono";
import { z } from "zod";

import { createSandboxAccount, signupCapacity } from "../domain/accounts";
import { emitDeposit, insertDeposit, processPayout, type Flow } from "../domain/flows";
import { serializeAccount, serializeDeposit, serializePayout, type DepositRow, type PayoutRow, type RecipientRow } from "../domain/model";
import { priceDeposit, type DepositRail } from "../domain/pricing";
import { scenarioFor } from "../domain/special";
import { simulationDelayMs, stellarMode } from "../env";
import { auth, consumeWindows, idempotent, readBody, signupWindows, wakeClock, type AppEnv, type Ctx } from "../http";
import { Writes } from "../lib/db";
import { ApiError, business, conflict, invalidField, notFound } from "../lib/errors";
import { format, formatUsdc } from "../lib/money";
import { addressHash, newId } from "../lib/util";

/** Which rail each currency arrives by on the receiving details. */
const INCOMING: Record<string, readonly DepositRail[]> = {
  USD: ["ach", "wire", "swift"],
  EUR: ["sepa"],
  BRL: ["pix"],
  USDC: ["stellar"],
};

function flowOf(c: Ctx): Flow {
  const db = c.get("db");
  return { env: c.env, db, writes: new Writes(db), now: c.get("now"), cache: new Map() };
}

export function registerSandbox(app: Hono<AppEnv>): void {
  app.post("/v1/sandbox/accounts", async (c) => {
    // Counted in D1, exact on every instance; the address is kept only as a
    // keyed hash. A classroom shares one address: raise SIGNUPS_PER_IP_PER_HOUR
    // (and SIGNUPS_PER_HOUR, SIGNUPS_PER_DAY) for a workshop.
    const address = await addressHash(c.env.WALLET_KEY, stellarMode(c.env) === "offline", c.req.header("cf-connecting-ip") ?? "local");
    await consumeWindows(c.get("db"), signupWindows(c.env, address), c.get("now"));
    const body = await readBody(
      c,
      z.object({
        email: z.email().max(254),
        type: z.enum(["business", "personal"]).default("business"),
        name: z.string().min(2).max(200).optional(),
        country: z.string().regex(/^[A-Z]{2}$/u, "Use an ISO 3166-1 alpha-2 code.").optional(),
      }),
    );
    const capacity = await signupCapacity(c.get("db"), c.env, c.get("now"));
    if (!capacity.open) {
      throw new ApiError(429, "rate_limit_error", "rate_limited", "The sandbox is opening many accounts now. Try again later.", {
        retryAfterSeconds: capacity.retryAfterSeconds,
      });
    }
    const created = await createSandboxAccount(c.get("db"), c.env, body, c.get("now"));
    return c.json({ account: serializeAccount(created.account), apiKey: created.apiKey }, 201);
  });

  app.post("/v1/sandbox/incoming-payments", auth("deposits:write"), idempotent(false), async (c) => {
    const body = await readBody(
      c,
      z.object({
        currency: z.enum(["USD", "EUR", "BRL", "USDC"]),
        rail: z.enum(["ach", "wire", "swift", "sepa", "pix", "stellar"]),
        amount: z.string().regex(/^\d+(\.\d{1,7})?$/u, "Use a decimal string."),
        senderName: z.string().min(2).max(200).optional(),
        metadata: z.record(z.string().max(40), z.string().max(500)).optional(),
      }),
    );
    if (!INCOMING[body.currency]?.includes(body.rail)) {
      throw invalidField("rail", "rail_not_available", `${body.currency} does not arrive by ${body.rail}.`);
    }
    if (body.currency !== "USDC" && !/^\d+(\.\d{1,2})?$/u.test(body.amount)) {
      throw invalidField("amount", "invalid_amount", "Use up to 2 decimal places.");
    }
    const price = priceDeposit(body.rail, body.amount);
    if (price.amount <= 0n) throw business("amount_out_of_range", "The amount must be greater than zero.");
    const now = c.get("now");
    const amount = body.currency === "USDC" ? formatUsdc(price.amount) : format(price.amount, 2);
    const row: DepositRow = {
      id: newId("dep"),
      account_id: c.get("account").id,
      status: "processing",
      rail: body.rail,
      currency: price.currency,
      amount,
      fee: JSON.stringify(price.fee),
      rate: price.rate,
      credited_amount: formatUsdc(price.credited),
      fee_usdc: formatUsdc(price.feeUsdc),
      sender: JSON.stringify({ name: body.senderName ?? null, accountMask: null, stellarAddress: null, memo: null }),
      instructions: null,
      stellar_tx_hash: null,
      quote_id: null,
      metadata: JSON.stringify(body.metadata ?? {}),
      expires_at: null,
      created_at: now,
      completed_at: null,
      due_at: now + simulationDelayMs(c.env),
      scenario: scenarioFor("deposit", amount, [body.senderName]),
      reviewed: 0,
      settle_op_id: null,
      external_ref: null,
    };
    const flow = flowOf(c);
    insertDeposit(flow.writes, row);
    await emitDeposit(flow, row, "deposit.created");
    await flow.writes.commit();
    wakeClock(c, row.due_at ?? now);
    return c.json(serializeDeposit(row), 201);
  });

  app.post("/v1/sandbox/payouts/:payoutId/approve", auth("payouts:write"), async (c) => {
    const db = c.get("db");
    const account = c.get("account");
    const row = await db.first<PayoutRow>("SELECT * FROM payouts WHERE id = ? AND account_id = ?", c.req.param("payoutId"), account.id);
    if (!row) throw notFound("payout");
    if (row.status !== "awaiting_approval") {
      throw conflict("payout_not_awaiting_approval", "Only a payout in awaiting_approval can be approved.");
    }
    const recipient = await db.first<RecipientRow>("SELECT * FROM recipients WHERE id = ?", row.recipient_id);
    if (!recipient) throw notFound("recipient");
    const flow = flowOf(c);
    const next = await processPayout(flow, { ...row, scenario: null }, recipient, account.wallet_address);
    flow.writes.add("UPDATE payouts SET scenario = NULL WHERE id = ?", row.id);
    await flow.writes.commit();
    wakeClock(c, c.get("now"));
    return c.json(serializePayout(next));
  });
}
