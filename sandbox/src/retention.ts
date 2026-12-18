/**
 * Sandbox accounts with no API call for 90 days are deleted, with their keys,
 * history and test wallet (guides/sandbox in the docs). An API call writes
 * last_call_at at most once a day. The program metrics keep counting them
 * under clock_state 'deleted_accounts'.
 */
import type { Db } from "./lib/db";

const DAY_MS = 24 * 3_600_000;
export const IDLE_ACCOUNT_MS = 90 * DAY_MS;
/** How old last_call_at gets before an API call writes it again. */
export const LAST_CALL_REFRESH_MS = DAY_MS;
export const IDLE_ACCOUNTS_PER_RUN = 20;
/** Queries one run takes: the lookup and the deletion batch. */
export const IDLE_PURGE_QUERIES = 1 + 15;

/** Tables whose rows belong to one account. */
const OWNED = ["deliveries", "events", "transactions", "payouts", "deposits", "recipients", "quotes", "idempotency",
  "webhook_endpoints", "api_keys"] as const;

export type DeletedAccounts = { accounts: number; called: number; activated: number; webhook_ok: number };

/**
 * Deletes up to `limit` idle accounts in one transaction and returns how
 * many it took. Waits while a testnet restore runs or while the account has
 * a movement on the chain that is not settled.
 */
export async function deleteIdleAccounts(db: Db, now: number, limit = IDLE_ACCOUNTS_PER_RUN): Promise<number> {
  const cutoff = now - IDLE_ACCOUNT_MS;
  // An account opened before last_call_at existed counts from its opening.
  const rows = await db.all<{ id: string }>(
    `SELECT a.id FROM accounts a
     WHERE (a.last_call_at < ? OR (a.last_call_at IS NULL AND a.created_at < ?))
       AND NOT EXISTS (SELECT 1 FROM testnet_restores WHERE status IN ('funding', 'restoring'))
       AND NOT EXISTS (
         SELECT 1 FROM chain_ops o WHERE o.status IN ('pending', 'submitted', 'done', 'failed')
           AND (o.account_id = a.id OR o.wallet_address = a.wallet_address OR o.destination = a.wallet_address))
     ORDER BY a.last_call_at LIMIT ?`,
    cutoff,
    cutoff,
    limit,
  );
  if (rows.length === 0) return 0;
  const args = [...rows.map((row) => row.id), cutoff, cutoff];
  // Every statement checks again that the account is idle: a call that came
  // in after the lookup keeps it whole (and auth refuses a call whose account
  // went in between).
  const which = `id IN (${rows.map(() => "?").join(", ")}) AND (last_call_at < ? OR (last_call_at IS NULL AND created_at < ?))`;
  const idle = `SELECT id FROM accounts WHERE ${which}`;
  const wallets = `SELECT wallet_address FROM accounts WHERE ${which}`;
  const add = (field: string) =>
    `'${field}', COALESCE(json_extract(clock_state.value, '$.${field}'), 0) + json_extract(excluded.value, '$.${field}')`;
  const results = await db.batch([
    db.stmt(
      `INSERT INTO clock_state (key, value)
       SELECT 'deleted_accounts', json_object('accounts', COUNT(*), 'called', COUNT(first_call_at),
         'activated', COUNT(first_deposit_completed_at), 'webhook_ok', COUNT(first_webhook_ok_at))
       FROM accounts WHERE ${which}
       ON CONFLICT (key) DO UPDATE SET value = json_object(${["accounts", "called", "activated", "webhook_ok"].map(add).join(", ")})`,
      ...args,
    ),
    db.stmt(`DELETE FROM wallet_restores WHERE address IN (${wallets})`, ...args),
    // A payment to an account that stays is part of that account's balance
    // after a testnet restore (restoreAmounts): it is kept.
    db.stmt(
      `DELETE FROM chain_ops WHERE (account_id IN (${idle}) OR wallet_address IN (${wallets}))
         AND NOT (kind = 'pay' AND destination IS NOT NULL AND destination IN (SELECT wallet_address FROM accounts WHERE id NOT IN (${idle})))`,
      ...args,
      ...args,
      ...args,
    ),
    db.stmt(`DELETE FROM wallets WHERE address IN (${wallets}) OR account_id IN (${idle})`, ...args, ...args),
    ...OWNED.map((table) => db.stmt(`DELETE FROM ${table} WHERE account_id IN (${idle})`, ...args)),
    db.stmt(`DELETE FROM accounts WHERE ${which}`, ...args),
  ]);
  return results.at(-1)?.meta.changes ?? 0;
}

/** Totals of the accounts deleted so far, for the program metrics. */
export async function deletedAccounts(db: Db): Promise<DeletedAccounts> {
  const row = await db.first<{ value: string }>("SELECT value FROM clock_state WHERE key = 'deleted_accounts'");
  const parsed = row ? (JSON.parse(row.value) as Partial<DeletedAccounts>) : {};
  return {
    accounts: parsed.accounts ?? 0,
    called: parsed.called ?? 0,
    activated: parsed.activated ?? 0,
    webhook_ok: parsed.webhook_ok ?? 0,
  };
}
