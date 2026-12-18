/**
 * Operator routes (ADMIN_TOKEN): fund the issuer on testnet, run a clock
 * cycle, read the program metrics and the progress of a testnet restore.
 * Not part of the public contract.
 */
import type { Hono } from "hono";

import { Operation, TransactionBuilder, Account } from "@stellar/stellar-base";

import { issuerKeypair } from "../chain/keys";
import { NETWORK_ID, NETWORK_PASSPHRASE } from "../chain/network";
import { accountSequence, friendbot, sendTransaction } from "../chain/rpc";
import { signupCapacity } from "../domain/accounts";
import { homeDomain as homeDomainOf, stellarMode } from "../env";
import { rowsSpent, wakeClock, type AppEnv, type Ctx } from "../http";
import { ISSUER_XLM_KEY, runTick } from "../jobs";
import { ApiError, providerUnavailable, unauthorized } from "../lib/errors";
import { restoreProgress, startRestore } from "../restore";
import { deletedAccounts } from "../retention";

/** Below this the issuer has XLM for about 300 more wallets: /health says so. */
const ISSUER_XLM_LOW_STROOPS = 1_000n * 10_000_000n;

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

/** Compares digests in constant time, so the answer time says nothing about the token. */
async function requireAdmin(c: Ctx): Promise<void> {
  const token = c.env.ADMIN_TOKEN;
  const [expected, given] = await Promise.all([digest(`Bearer ${token ?? ""}`), digest(c.req.header("authorization") ?? "")]);
  let difference = token ? 0 : 1;
  for (let index = 0; index < expected.length; index += 1) difference |= (expected[index] ?? 0) ^ (given[index] ?? 0);
  if (difference !== 0) throw unauthorized("invalid_admin_token", "This route needs the operator token.");
}

export function registerInternal(app: Hono<AppEnv>): void {
  app.get("/", (c) =>
    c.json({ name: "TroqPay API sandbox", network: NETWORK_ID, mode: stellarMode(c.env), docs: "https://docs.troqpay.com" }),
  );

  /**
   * For the uptime monitor: 503 when work waits longer than it ever should.
   * A movement still on its way to the chain after 10 minutes, a simulated
   * payment due 10 minutes ago, or a webhook due 15 minutes ago means the
   * clock is stuck. Also 503 when new accounts are refused (the sign-up cap
   * is reached), the issuer runs low on XLM for new wallets, or outside
   * payments have not been read for 10 minutes (testnet), and when the
   * sandbox wrote its rows for the day and refuses writes until 00:00 UTC.
   * Says which part, never what or whose.
   */
  app.get("/health", async (c) => {
    const now = c.get("now");
    const row = await c.get("db").first<{ chain: number | null; due: number | null; webhooks: number | null }>(
      `SELECT
         (SELECT MIN(created_at) FROM chain_ops WHERE status IN ('pending', 'submitted')) AS chain,
         (SELECT MIN(t) FROM (SELECT MIN(due_at) AS t FROM deposits WHERE due_at IS NOT NULL
                              UNION ALL SELECT MIN(due_at) FROM payouts WHERE due_at IS NOT NULL)) AS due,
         (SELECT MIN(next_attempt_at) FROM deliveries WHERE status = 'pending') AS webhooks`,
    );
    const issuerXlm = await c.get("db").first<{ value: string }>("SELECT value FROM clock_state WHERE key = ?", ISSUER_XLM_KEY);
    const incomingAt = await c.get("db").first<{ value: string }>("SELECT value FROM clock_state WHERE key = 'events_checked_at'");
    const capacity = await signupCapacity(c.get("db"), c.env, now);
    const closed = await rowsSpent(c.get("db"), c.env, now);
    const state = (since: number | null | undefined, limitMs: number) =>
      since !== null && since !== undefined && since < now - limitMs ? "stalled" : "ok";
    const checks = {
      chain: state(row?.chain, 10 * 60_000),
      clock: state(row?.due, 10 * 60_000),
      webhooks: state(row?.webhooks, 15 * 60_000),
      // Testnet reads outside payments once a minute; 10 minutes without a
      // read means that step keeps failing.
      incoming: stellarMode(c.env) === "testnet" ? state(incomingAt ? Number(incomingAt.value) : null, 10 * 60_000) : "ok",
      signups: capacity.open ? "ok" : "limited",
      funding: issuerXlm && BigInt(issuerXlm.value) < ISSUER_XLM_LOW_STROOPS ? "low" : "ok",
      writes: closed ? "closed" : "ok",
    };
    const ok = Object.values(checks).every((value) => value === "ok");
    c.header("Cache-Control", "no-store");
    return c.json({ status: ok ? "ok" : "degraded", checks }, ok ? 200 : 503);
  });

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

  /**
   * Testnet: funds the issuer with Friendbot and sets its home domain. After a
   * testnet reset (wallets in D1, no issuer on the network) it starts the
   * restore instead, which also brings the wallets and their USDC back.
   */
  app.post("/internal/bootstrap", async (c) => {
    await requireAdmin(c);
    if (stellarMode(c.env) !== "testnet") throw new ApiError(409, "conflict_error", "offline_mode", "Offline mode has no chain.");
    const issuer = await issuerKeypair(c.env);
    let sequence = await accountSequence(c.env, fetch, issuer.publicKey());
    if (sequence === null && (await startRestore(c.get("db"), c.get("now")))) {
      wakeClock(c, c.get("now"));
      return c.json({ issuer: issuer.publicKey(), restore: await restoreProgress(c.get("db")) }, 202);
    }
    if (sequence === null) {
      const funded = await friendbot(c.env, fetch, issuer.publicKey());
      if (funded !== 200) throw providerUnavailable(`Friendbot answered ${funded}.`);
      sequence = await accountSequence(c.env, fetch, issuer.publicKey());
      if (sequence === null) throw providerUnavailable("The issuer account is not on testnet yet. Try again.");
    }
    const homeDomain = homeDomainOf(c.env);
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
    await requireAdmin(c);
    return c.json(await runTick(c.env, Date.now()));
  });

  /**
   * Program metrics (keys issued, first call, activated, first webhook),
   * counting the idle accounts deleted, and the latest testnet restore.
   */
  app.get("/internal/metrics", async (c) => {
    await requireAdmin(c);
    const db = c.get("db");
    const row = await db.first<Record<string, number | null>>(
      `SELECT COUNT(*) AS accounts,
              SUM(CASE WHEN first_call_at IS NOT NULL THEN 1 ELSE 0 END) AS called,
              SUM(CASE WHEN first_deposit_completed_at IS NOT NULL THEN 1 ELSE 0 END) AS activated,
              SUM(CASE WHEN first_webhook_ok_at IS NOT NULL THEN 1 ELSE 0 END) AS webhook_ok
       FROM accounts`,
    );
    const deleted = await deletedAccounts(db);
    return c.json({
      accounts: (row?.accounts ?? 0) + deleted.accounts,
      called: (row?.called ?? 0) + deleted.called,
      activated: (row?.activated ?? 0) + deleted.activated,
      webhook_ok: (row?.webhook_ok ?? 0) + deleted.webhook_ok,
      deleted: deleted.accounts,
      restore: await restoreProgress(db),
    });
  });
}
