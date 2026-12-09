/**
 * Operator routes (ADMIN_TOKEN): fund the issuer on testnet, run a clock
 * cycle, read the program metrics. Not part of the public contract.
 */
import type { Hono } from "hono";

import { Operation, TransactionBuilder, Account } from "@stellar/stellar-base";

import { issuerKeypair } from "../chain/keys";
import { DEFAULT_FRIENDBOT_URL, NETWORK_ID, NETWORK_PASSPHRASE } from "../chain/network";
import { accountSequence, sendTransaction } from "../chain/rpc";
import { stellarMode } from "../env";
import type { AppEnv, Ctx } from "../http";
import { runTick } from "../jobs";
import { ApiError, providerUnavailable, unauthorized } from "../lib/errors";

function requireAdmin(c: Ctx): void {
  const token = c.env.ADMIN_TOKEN;
  if (!token || c.req.header("authorization") !== `Bearer ${token}`) {
    throw unauthorized("invalid_admin_token", "This route needs the operator token.");
  }
}

export function registerInternal(app: Hono<AppEnv>): void {
  app.get("/", (c) =>
    c.json({ name: "TroqPay API sandbox", network: NETWORK_ID, mode: stellarMode(c.env), docs: "https://docs.troqpay.com" }),
  );

  /** SEP-1: describes the test USDC, so wallets show where it comes from. */
  app.get("/.well-known/stellar.toml", async (c) => {
    const issuer = await issuerKeypair(c.env);
    const toml = [
      `NETWORK_PASSPHRASE = "${NETWORK_PASSPHRASE}"`,
      "",
      "[DOCUMENTATION]",
      'ORG_NAME = "TroqPay sandbox"',
      'ORG_URL = "https://docs.troqpay.com"',
      "",
      "[[CURRENCIES]]",
      'code = "USDC"',
      `issuer = "${issuer.publicKey()}"`,
      "is_asset_anchored = false",
      'desc = "Test USDC from the TroqPay sandbox on Stellar testnet. It has no value."',
      "",
    ].join("\n");
    return c.body(toml, 200, { "content-type": "text/plain; charset=utf-8", "access-control-allow-origin": "*" });
  });

  /** Testnet: funds the issuer with Friendbot and sets its home domain. */
  app.post("/internal/bootstrap", async (c) => {
    requireAdmin(c);
    if (stellarMode(c.env) !== "testnet") throw new ApiError(409, "conflict_error", "offline_mode", "Offline mode has no chain.");
    const issuer = await issuerKeypair(c.env);
    let sequence = await accountSequence(c.env, fetch, issuer.publicKey());
    if (sequence === null) {
      const funded = await fetch(`${c.env.FRIENDBOT_URL ?? DEFAULT_FRIENDBOT_URL}/?addr=${issuer.publicKey()}`);
      if (!funded.ok) throw providerUnavailable(`Friendbot answered ${funded.status}.`);
      sequence = await accountSequence(c.env, fetch, issuer.publicKey());
      if (sequence === null) throw providerUnavailable("The issuer account is not on testnet yet. Try again.");
    }
    const homeDomain = new URL(c.env.PUBLIC_BASE_URL ?? "https://sandbox.troqpay.com").host;
    const transaction = new TransactionBuilder(new Account(issuer.publicKey(), sequence), {
      fee: "200",
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(Operation.setOptions({ homeDomain }))
      .setTimeout(120)
      .build();
    transaction.sign(issuer);
    const sent = await sendTransaction(c.env, fetch, transaction.toXDR());
    return c.json({ issuer: issuer.publicKey(), homeDomain, setOptions: sent.status, hash: sent.hash });
  });

  app.post("/internal/tick", async (c) => {
    requireAdmin(c);
    return c.json(await runTick(c.env, Date.now()));
  });

  /** Program metrics: keys issued, first call, activated, first webhook. */
  app.get("/internal/metrics", async (c) => {
    requireAdmin(c);
    const row = await c.get("db").first<Record<string, number>>(
      `SELECT COUNT(*) AS accounts,
              SUM(CASE WHEN first_call_at IS NOT NULL THEN 1 ELSE 0 END) AS called,
              SUM(CASE WHEN first_deposit_completed_at IS NOT NULL THEN 1 ELSE 0 END) AS activated,
              SUM(CASE WHEN first_webhook_ok_at IS NOT NULL THEN 1 ELSE 0 END) AS webhook_ok
       FROM accounts`,
    );
    return c.json(row ?? {});
  });
}
