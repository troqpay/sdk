/** Sandbox accounts: approved at once, with a custodial testnet wallet and a key with every scope. */
import { newWalletKeypair } from "../chain/keys";
import { numberVar, stellarMode, type Env } from "../env";
import { ALL_SCOPES } from "../http";
import type { Db } from "../lib/db";
import { encryptSecret, newId, randomBase62, sha256Hex } from "../lib/util";
import type { AccountRow } from "./model";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** New accounts across every server; the busiest day so far opened 30. SIGNUPS_PER_HOUR and SIGNUPS_PER_DAY change them. */
export const SIGNUPS_PER_HOUR = 20;
export const SIGNUPS_PER_DAY = 50;

/**
 * Sign-ups across every server: each new account takes a funded testnet
 * wallet, so a script cannot open thousands and drain the issuer. When a cap
 * is reached, `retryAfterSeconds` is when the oldest account leaves the window.
 */
export async function signupCapacity(
  db: Db,
  env: Env,
  now: number,
): Promise<{ open: true } | { open: false; retryAfterSeconds: number }> {
  const perHour = numberVar(env.SIGNUPS_PER_HOUR, SIGNUPS_PER_HOUR);
  const perDay = numberVar(env.SIGNUPS_PER_DAY, SIGNUPS_PER_DAY);
  const row = await db.first<{ hour: number; day: number; hourStart: number | null; dayStart: number | null }>(
    `SELECT SUM(CASE WHEN created_at > ? THEN 1 ELSE 0 END) AS hour, COUNT(*) AS day,
            MIN(CASE WHEN created_at > ? THEN created_at END) AS hourStart, MIN(created_at) AS dayStart
     FROM accounts WHERE created_at > ?`,
    now - HOUR_MS,
    now - HOUR_MS,
    now - DAY_MS,
  );
  const wait = (start: number | null | undefined, windowMs: number) =>
    Math.max(1, Math.ceil(((start ?? now) + windowMs - now) / 1000));
  if ((row?.day ?? 0) >= perDay) return { open: false, retryAfterSeconds: wait(row?.dayStart, DAY_MS) };
  if ((row?.hour ?? 0) >= perHour) return { open: false, retryAfterSeconds: wait(row?.hourStart, HOUR_MS) };
  return { open: true };
}

/**
 * Testnet: takes a ready wallet from the pool, or creates one (the account
 * works at once; its movements wait for the wallet). Offline: a new key.
 */
async function assignWallet(db: Db, env: Env, accountId: string, now: number): Promise<string> {
  const offline = stellarMode(env) === "offline";
  if (!offline) {
    const taken = await db.first<{ address: string }>(
      `UPDATE wallets SET account_id = ?
       WHERE address = (SELECT address FROM wallets WHERE status = 'ready' AND account_id IS NULL ORDER BY created_at LIMIT 1)
       RETURNING address`,
      accountId,
    );
    if (taken) return taken.address;
  }
  const wallet = newWalletKeypair();
  await db.batch([
    db.stmt(
      "INSERT INTO wallets (address, secret_enc, status, account_id, created_at) VALUES (?, ?, ?, ?, ?)",
      wallet.address,
      await encryptSecret(wallet.secret, env.WALLET_KEY, offline),
      offline ? "ready" : "creating",
      accountId,
      now,
    ),
    ...(offline
      ? []
      : [
          db.stmt(
            `INSERT INTO chain_ops (id, kind, wallet_address, role, status, created_at)
             VALUES (?, 'create_wallet', ?, 'wallet_create', 'pending', ?)`,
            newId("op"),
            wallet.address,
            now,
          ),
        ]),
  ]);
  return wallet.address;
}

export async function createSandboxAccount(
  db: Db,
  env: Env,
  input: { email: string; type: "business" | "personal"; name?: string | undefined; country?: string | undefined },
  now: number,
): Promise<{ account: AccountRow; apiKey: string }> {
  const id = newId("acc");
  const wallet = await assignWallet(db, env, id, now);
  const account: AccountRow = {
    id,
    email: input.email.toLowerCase(),
    type: input.type,
    name: input.name ?? input.email.split("@")[0] ?? "Sandbox account",
    country: input.country ?? "BR",
    status: "active",
    wallet_address: wallet,
    created_at: now,
    first_call_at: null,
    last_call_at: now,
    first_deposit_completed_at: null,
    first_webhook_ok_at: null,
  };
  const apiKey = `tpk_test_${randomBase62(40)}`;
  await db.batch([
    db.stmt(
      `INSERT INTO accounts (id, email, type, name, country, status, wallet_address, created_at, last_call_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      account.id,
      account.email,
      account.type,
      account.name,
      account.country,
      account.status,
      account.wallet_address,
      account.created_at,
      account.last_call_at,
    ),
    db.stmt(
      "INSERT INTO api_keys (id, account_id, secret_hash, last_four, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      newId("key"),
      account.id,
      await sha256Hex(apiKey),
      apiKey.slice(-4),
      JSON.stringify(ALL_SCOPES),
      now,
    ),
  ]);
  return { account, apiKey };
}
