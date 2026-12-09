/**
 * Recovery after a Stellar testnet reset. A reset removes every account on
 * the network: the issuer of the test USDC and the custodial wallets. D1
 * still has each wallet's key and movements, so the clock puts them back at
 * the same addresses. It funds the issuer again with Friendbot, then
 * recreates each wallet (createAccount and changeTrust) and mints back the
 * USDC it held, a few wallets per transaction and one transaction per cycle.
 * Other movements wait until the restore ends.
 *
 * Every step is recorded in D1, so a restore resumes after a failed cycle and
 * starts over when the network is reset again before it ends. A wallet's USDC
 * is minted back once per restore: the mint goes in the transaction that
 * recreates the wallet; before each batch the clock reads the wallets on the
 * network and takes the ones it finds as restored; and every transaction uses
 * the issuer's next sequence number, so a batch sent again and the first one
 * cannot both land.
 */
import { Keypair } from "@stellar/stellar-base";

import { MAX_SIGNATURES, TX_TIMEOUT_SECONDS, buildBatchTransaction, type BatchOp } from "./chain/batch";
import { issuerKeypair, testUsdc } from "./chain/keys";
import { accountKey, friendbot, getLedgerEntries, getTransaction, sendTransaction, trustlineKey, type FetchFn } from "./chain/rpc";
import { homeDomain, numberVar, type Env } from "./env";
import type { Db, Writes } from "./lib/db";
import { formatUsdc, toUnits } from "./lib/money";
import { decryptSecret, iso, isoOrNull } from "./lib/util";

/** What a restore step uses from the clock cycle (src/jobs.ts). */
export type RestoreCycle = {
  env: Env;
  db: Db;
  writes: Writes;
  now: number;
  fetch: FetchFn;
  soon: boolean;
  processed: Record<string, number>;
};

export type RestoreRow = {
  id: number;
  status: "funding" | "restoring" | "done" | "superseded";
  detected_at: number;
  funded_at: number | null;
  finished_at: number | null;
};

type WalletRestoreStatus = "pending" | "submitted" | "done" | "failed";

type WalletRestoreRow = {
  address: string;
  status: WalletRestoreStatus;
  amount: string | null;
  tx_hash: string | null;
  solo: number;
  attempts: number;
  submitted_at: number | null;
};

/** Not found this long after it was sent: the transaction is taken as lost. */
const LOST_AFTER_MS = 90_000;
/** After this, a transaction sent before the reset can no longer land. */
const TX_LIFETIME_MS = (TX_TIMEOUT_SECONDS + 30) * 1000;
/** Friendbot is asked again only after this long. */
const FUND_RETRY_MS = 30_000;
/** Sends of a wallet before its restore is left as failed. */
const MAX_ATTEMPTS = 5;
/** D1 queries one restore step may need. */
const STEP_QUERIES = 16;

/** Wallets that are on the network as far as D1 knows (alias w). */
const ON_NETWORK = `(w.status = 'ready' OR (w.status = 'creating' AND EXISTS (
  SELECT 1 FROM chain_ops o WHERE o.wallet_address = w.address AND o.kind = 'create_wallet' AND o.status = 'done')))`;

function count(cycle: RestoreCycle, key: string, amount = 1): void {
  cycle.processed[key] = (cycle.processed[key] ?? 0) + amount;
}

function batchSize(env: Env): number {
  return Math.min(Math.max(1, numberVar(env.WALLET_BATCH_SIZE, 4)), MAX_SIGNATURES - 1);
}

export async function activeRestore(db: Db): Promise<RestoreRow | null> {
  return db.first<RestoreRow>("SELECT * FROM testnet_restores WHERE status IN ('funding', 'restoring') ORDER BY id DESC LIMIT 1");
}

/**
 * The issuer is missing from the network. When D1 has wallets that were on
 * it, the network was reset: starts a restore of all of them, unless one is
 * running, and returns true. Without such wallets the sandbox was never
 * bootstrapped and there is nothing to restore. `replacing` ends a restore
 * that the new reset interrupted.
 */
export async function startRestore(db: Db, now: number, replacing: number | null = null): Promise<boolean> {
  const found = await db.first<{ wallets: number }>(`SELECT COUNT(*) AS wallets FROM wallets w WHERE ${ON_NETWORK}`);
  const wallets = found?.wallets ?? 0;
  if (wallets === 0) return false;
  await db.batch([
    ...(replacing === null
      ? []
      : [
          db.stmt(
            "UPDATE testnet_restores SET status = 'superseded', finished_at = ? WHERE id = ? AND status = 'restoring'",
            now,
            replacing,
          ),
        ]),
    db.stmt(
      `INSERT INTO testnet_restores (status, detected_at) SELECT 'funding', ?
       WHERE NOT EXISTS (SELECT 1 FROM testnet_restores WHERE status IN ('funding', 'restoring'))`,
      now,
    ),
    db.stmt(
      `INSERT OR IGNORE INTO wallet_restores (restore_id, address, status)
       SELECT r.id, w.address, 'pending' FROM wallets w
       JOIN (SELECT MAX(id) AS id FROM testnet_restores WHERE status = 'funding') r ON r.id IS NOT NULL
       WHERE ${ON_NETWORK}`,
    ),
    // The events cursor points into the old network.
    db.stmt("DELETE FROM clock_state WHERE key = 'events_cursor'"),
  ]);
  console.warn(`[clock] testnet reset detected: restoring ${wallets} wallets`);
  return true;
}

/** One step: reads the transaction in flight, or sends the next batch, or ends the restore. */
export async function advanceRestore(cycle: RestoreCycle, restore: RestoreRow): Promise<void> {
  if (cycle.db.remaining() < STEP_QUERIES) {
    cycle.soon = true;
    return;
  }
  const submitted = await cycle.db.all<WalletRestoreRow>(
    "SELECT * FROM wallet_restores WHERE restore_id = ? AND status = 'submitted'",
    restore.id,
  );
  if (submitted.length > 0) {
    await pollRestore(cycle, restore, submitted);
    return;
  }
  const pending = await cycle.db.all<WalletRestoreRow & { secret_enc: string }>(
    `SELECT r.*, w.secret_enc FROM wallet_restores r JOIN wallets w ON w.address = r.address
     WHERE r.restore_id = ? AND r.status = 'pending'
     ORDER BY r.solo DESC, w.account_id IS NULL, w.created_at LIMIT ?`,
    restore.id,
    batchSize(cycle.env),
  );
  if (pending.length > 0) await sendBatch(cycle, restore, pending);
  else await finishRestore(cycle, restore);
}

async function pollRestore(cycle: RestoreCycle, restore: RestoreRow, submitted: WalletRestoreRow[]): Promise<void> {
  const hash = submitted[0]!.tx_hash ?? "";
  const rows = submitted.filter((row) => row.tx_hash === hash);
  const result = await getTransaction(cycle.env, cycle.fetch, hash);
  if (result.status === "SUCCESS") {
    for (const row of rows) markDone(cycle, restore.id, row.address, null);
    count(cycle, "walletsRestored", rows.length);
  } else if (result.status === "FAILED") retryRows(cycle, restore.id, rows, true);
  else if ((rows[0]!.submitted_at ?? 0) < cycle.now - LOST_AFTER_MS) retryRows(cycle, restore.id, rows, false);
  await cycle.writes.commit();
  cycle.soon = true;
}

function markDone(cycle: RestoreCycle, restoreId: number, address: string, amount: bigint | null): void {
  cycle.writes.add(
    "UPDATE wallet_restores SET status = 'done', amount = COALESCE(amount, ?), restored_at = ? WHERE restore_id = ? AND address = ?",
    amount === null ? null : formatUsdc(amount),
    cycle.now,
    restoreId,
    address,
  );
}

/**
 * A refused batch is retried one wallet at a time; a lost one as it was. A
 * wallet refused alone, or lost, too many times is left as failed.
 */
function retryRows(cycle: RestoreCycle, restoreId: number, rows: WalletRestoreRow[], refused: boolean): void {
  const split = refused && rows.length > 1;
  for (const row of rows) {
    const failed = !split && row.attempts >= MAX_ATTEMPTS;
    if (failed) console.warn(`[clock] wallet ${row.address} could not be restored after ${row.attempts} attempts`);
    cycle.writes.add(
      `UPDATE wallet_restores SET status = ?, solo = ?, attempts = ?, tx_hash = NULL, submitted_at = NULL
       WHERE restore_id = ? AND address = ?`,
      failed ? "failed" : "pending",
      split ? 1 : row.solo,
      row.attempts,
      restoreId,
      row.address,
    );
  }
}

async function sendBatch(
  cycle: RestoreCycle,
  restore: RestoreRow,
  pending: Array<WalletRestoreRow & { secret_enc: string }>,
): Promise<void> {
  const env = cycle.env;
  const issuer = await issuerKeypair(env);
  const asset = testUsdc(issuer.publicKey());
  // A wallet that failed in a batch goes alone.
  const batch = pending[0]!.solo === 1 ? [pending[0]!] : pending.filter((row) => row.solo === 0);
  // One read of the network: the issuer, and each wallet's account and trustline.
  const issuerKey = accountKey(issuer.publicKey());
  const keys = batch.map((row) => ({ account: accountKey(row.address), trustline: trustlineKey(row.address, asset) }));
  const entries = await getLedgerEntries(env, cycle.fetch, [issuerKey, ...keys.flatMap((key) => [key.account, key.trustline])]);
  const issuerEntry = entries.get(issuerKey.toXDR("base64"));
  if (!issuerEntry) {
    await fundIssuer(cycle, restore, issuer.publicKey());
    return;
  }
  if (restore.status === "funding") {
    cycle.writes.add("UPDATE testnet_restores SET status = 'restoring' WHERE id = ? AND status = 'funding'", restore.id);
  }
  const amounts = await restoreAmounts(cycle.db, batch.map((row) => row.address));
  const ops: BatchOp[] = [];
  const sent: Array<WalletRestoreRow & { secret_enc: string; units: bigint }> = [];
  batch.forEach((row, index) => {
    const units = amounts.get(row.address) ?? 0n;
    const key = keys[index]!;
    if (entries.has(key.trustline.toXDR("base64"))) {
      // Back already: an earlier transaction landed and its result was not recorded.
      markDone(cycle, restore.id, row.address, units);
      count(cycle, "walletsRestored");
      return;
    }
    // The account may exist without the trustline when someone else created it.
    ops.push({ kind: entries.has(key.account.toXDR("base64")) ? "trust" : "create_wallet", wallet: row.address });
    if (units > 0n) ops.push({ kind: "mint", wallet: row.address, amount: formatUsdc(units) });
    sent.push({ ...row, units });
  });
  if (sent.length === 0) {
    await cycle.writes.commit();
    cycle.soon = true;
    return;
  }
  const walletKeys = new Map<string, Keypair>();
  for (const row of sent) walletKeys.set(row.address, Keypair.fromSecret(await decryptSecret(row.secret_enc, env.WALLET_KEY, false)));
  const account = issuerEntry.account();
  const domain = homeDomain(env);
  const { envelope, hash } = buildBatchTransaction({
    issuer,
    sequence: account.seqNum().toString(),
    asset,
    ops,
    walletKeys,
    homeDomain: account.homeDomain().toString() === domain ? undefined : domain,
  });
  const result = await sendTransaction(env, cycle.fetch, envelope);
  if (result.status === "PENDING" || result.status === "DUPLICATE") {
    for (const row of sent) {
      cycle.writes.add(
        `UPDATE wallet_restores SET status = 'submitted', tx_hash = ?, submitted_at = ?, amount = ?, attempts = attempts + 1
         WHERE restore_id = ? AND address = ?`,
        hash,
        cycle.now,
        formatUsdc(row.units),
        restore.id,
        row.address,
      );
    }
  } else if (result.status === "ERROR") {
    retryRows(cycle, restore.id, sent.map((row) => ({ ...row, attempts: row.attempts + 1 })), true);
  }
  // TRY_AGAIN_LATER: nothing changes, the batch goes again next cycle.
  await cycle.writes.commit();
  count(cycle, "restoreBatches");
  cycle.soon = true;
}

/**
 * The issuer is not on the network. While funding, Friendbot funds it. If it
 * was back already, the network was reset again: the restore starts over.
 */
async function fundIssuer(cycle: RestoreCycle, restore: RestoreRow, issuer: string): Promise<void> {
  cycle.soon = true;
  if (restore.status === "restoring") {
    await startRestore(cycle.db, cycle.now, restore.id);
    return;
  }
  if (restore.funded_at !== null && cycle.now - restore.funded_at < FUND_RETRY_MS) return;
  try {
    const status = await friendbot(cycle.env, cycle.fetch, issuer);
    if (status !== 200) console.warn(`[clock] Friendbot answered ${status} for the issuer`);
  } catch (error) {
    console.warn("[clock] Friendbot failed", error);
  }
  cycle.writes.add("UPDATE testnet_restores SET funded_at = ? WHERE id = ?", cycle.now, restore.id);
  await cycle.writes.commit();
}

/**
 * Every wallet is back. Movements whose transaction was in flight at the
 * reset are queued again once that transaction can no longer land; then the
 * restore ends and the other movements go out.
 */
async function finishRestore(cycle: RestoreCycle, restore: RestoreRow): Promise<void> {
  const inFlight = await cycle.db.all<{ tx_hash: string; submitted_at: number }>(
    "SELECT DISTINCT tx_hash, submitted_at FROM chain_ops WHERE status = 'submitted' AND tx_hash IS NOT NULL",
  );
  if (inFlight.some((tx) => tx.submitted_at > cycle.now - TX_LIFETIME_MS)) return;
  for (const tx of inFlight) {
    const result = await getTransaction(cycle.env, cycle.fetch, tx.tx_hash);
    if (result.status === "NOT_FOUND") {
      cycle.writes.add(
        "UPDATE chain_ops SET status = 'pending', tx_hash = NULL, submitted_at = NULL WHERE status = 'submitted' AND tx_hash = ?",
        tx.tx_hash,
      );
    }
    // One that landed or failed is read as usual after the restore.
  }
  const summary = await cycle.db.first<{ done: number | null; failed: number | null }>(
    `SELECT SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done, SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
     FROM wallet_restores WHERE restore_id = ?`,
    restore.id,
  );
  cycle.writes.add(
    "UPDATE testnet_restores SET status = 'done', finished_at = ? WHERE id = ? AND status IN ('funding', 'restoring')",
    cycle.now,
    restore.id,
  );
  await cycle.writes.commit();
  cycle.soon = true;
  console.warn(`[clock] restore ${restore.id} finished: ${summary?.done ?? 0} wallets back, ${summary?.failed ?? 0} failed`);
}

/**
 * The USDC each wallet held on the network, from its movements in D1: settled
 * mints and incoming payments, minus settled burns and outgoing payments,
 * plus USDC received from outside the sandbox. Movements not settled yet stay
 * queued and run after the restore. With none queued, this is the balance on
 * the account's statement.
 */
export async function restoreAmounts(db: Db, addresses: string[]): Promise<Map<string, bigint>> {
  const amounts = new Map(addresses.map((address) => [address, 0n]));
  if (addresses.length === 0) return amounts;
  const marks = addresses.map(() => "?").join(",");
  const moves = await db.all<{ kind: string; wallet_address: string; destination: string | null; amount: string | null }>(
    `SELECT kind, wallet_address, destination, amount FROM chain_ops
     WHERE status IN ('done', 'applied') AND kind IN ('mint', 'burn', 'pay')
       AND (wallet_address IN (${marks}) OR destination IN (${marks}))`,
    ...addresses,
    ...addresses,
  );
  const outside = await db.all<{ wallet_address: string; amount: string }>(
    `SELECT a.wallet_address, d.amount FROM deposits d JOIN accounts a ON a.id = d.account_id
     WHERE a.wallet_address IN (${marks}) AND d.external_ref LIKE 'event:%' AND d.status = 'completed'`,
    ...addresses,
  );
  const add = (address: string | null, units: bigint) => {
    const current = address === null ? undefined : amounts.get(address);
    if (address !== null && current !== undefined) amounts.set(address, current + units);
  };
  for (const move of moves) {
    const units = toUnits(move.amount ?? "0");
    if (move.kind === "mint") add(move.wallet_address, units);
    else {
      add(move.wallet_address, -units);
      if (move.kind === "pay") add(move.destination, units);
    }
  }
  for (const row of outside) add(row.wallet_address, toUnits(row.amount));
  for (const [address, units] of amounts) {
    if (units < 0n) {
      console.warn(`[clock] wallet ${address} adds up to a negative USDC total; it is restored empty`);
      amounts.set(address, 0n);
    }
  }
  return amounts;
}

/** The latest restore and how far it got (/internal/metrics). Null before the first reset. */
export async function restoreProgress(db: Db) {
  const restore = await db.first<RestoreRow>("SELECT * FROM testnet_restores ORDER BY id DESC LIMIT 1");
  if (!restore) return null;
  const rows = await db.all<{ status: WalletRestoreStatus; amount: string | null }>(
    "SELECT status, amount FROM wallet_restores WHERE restore_id = ?",
    restore.id,
  );
  const wallets: Record<WalletRestoreStatus | "total", number> = { total: rows.length, pending: 0, submitted: 0, done: 0, failed: 0 };
  let minted = 0n;
  for (const row of rows) {
    wallets[row.status] += 1;
    if (row.status === "done" && row.amount) minted += toUnits(row.amount);
  }
  return {
    id: restore.id,
    status: restore.status,
    detectedAt: iso(restore.detected_at),
    finishedAt: isoOrNull(restore.finished_at),
    wallets,
    minted: formatUsdc(minted),
  };
}
