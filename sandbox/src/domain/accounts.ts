/** Sandbox accounts: approved at once, with a custodial testnet wallet and a key with every scope. */
import { newWalletKeypair } from "../chain/keys";
import { stellarMode, type Env } from "../env";
import { ALL_SCOPES } from "../http";
import type { Db } from "../lib/db";
import { encryptSecret, newId, randomBase62, sha256Hex } from "../lib/util";
import type { AccountRow } from "./model";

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
    first_deposit_completed_at: null,
    first_webhook_ok_at: null,
  };
  const apiKey = `tpk_test_${randomBase62(40)}`;
  await db.batch([
    db.stmt(
      `INSERT INTO accounts (id, email, type, name, country, status, wallet_address, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      account.id,
      account.email,
      account.type,
      account.name,
      account.country,
      account.status,
      account.wallet_address,
      account.created_at,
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
