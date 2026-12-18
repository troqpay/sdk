/**
 * One clock cycle. The Clock Durable Object runs it on its alarm; tests run it
 * with a chosen `now`. Each cycle stays within the platform's per-invocation
 * limits: few subrequests (RPC calls and webhook deliveries are capped) and a
 * D1 query budget, leaving the rest for the next cycle. After a testnet reset
 * the cycle restores the issuer and the wallets first (src/restore.ts).
 */
import { Keypair } from "@stellar/stellar-base";

import {
  buildBatchTransaction,
  assetContractId,
  isSendableAmount,
  operationCount,
  parseTransferEvent,
  warmUpSigning,
  type BatchOp,
} from "./chain/batch";
import { issuerKeypair, newWalletKeypair, testUsdc } from "./chain/keys";
import {
  accountSequence,
  accountXlm,
  getLatestLedger,
  getTransaction,
  getTransferEvents,
  RpcError,
  sendTransaction,
  type FetchFn,
} from "./chain/rpc";
import { numberVar, stellarMode, type Env } from "./env";
import type { DepositRow, PayoutRow } from "./domain/model";
import {
  completeDeposit,
  creditInternalTransfer,
  emitDeposit,
  failDepositSettlement,
  failPayout,
  insertDeposit,
  onDepositDue,
  onPayoutDue,
  type Flow,
} from "./domain/flows";
import { addTransaction } from "./domain/ledger";
import { deliverDue, type EndpointCache } from "./domain/webhooks";
import { Db, Writes } from "./lib/db";
import { RATE_WINDOW_RETENTION_MS, recordRowsWritten, rowsSpent } from "./http";
import { formatUsdc } from "./lib/money";
import { decryptSecret, encryptSecret, newId, parseJson, sha256Hex } from "./lib/util";
import { activeRestore, advanceRestore, startRestore } from "./restore";
import { deleteIdleAccounts, IDLE_PURGE_QUERIES } from "./retention";

warmUpSigning();

export type TickDeps = { fetch: FetchFn };
/** `errors`: the steps that failed in this cycle. The other steps still ran. */
export type TickResult = { next: number | null; processed: Record<string, number>; queries: number; errors: string[] };

const DUE_PER_CYCLE = 8;
const DELIVERIES_PER_CYCLE = 10;
const OPS_PER_CYCLE = 20;
const INGEST_EVERY_MS = 60_000;
const DAY_MS = 86_400_000;

/** A step that failed waits this long: a failure that persists must not spin the clock. */
export const STEP_RETRY_MS = 30_000;
/** Leave room for the bookkeeping at the end of the cycle. */
const RESERVE_QUERIES = 12;

type Cycle = Flow & {
  mode: "testnet" | "offline";
  fetch: FetchFn;
  processed: Record<string, number>;
  soon: boolean;
  /** A step failed: the next cycle waits STEP_RETRY_MS. */
  failed: boolean;
  /** A testnet restore is running: other movements wait. */
  restoring: boolean;
  /** The sandbox wrote its rows for the day: webhooks and new wallets wait for 00:00 UTC. */
  rowsSpent: boolean;
};

function count(cycle: Cycle, key: string, amount = 1) {
  cycle.processed[key] = (cycle.processed[key] ?? 0) + amount;
}

function hasBudget(cycle: Cycle): boolean {
  if (cycle.db.remaining() > RESERVE_QUERIES) return true;
  cycle.soon = true;
  return false;
}

async function advanceDeposits(cycle: Cycle): Promise<void> {
  const due = await cycle.db.all<DepositRow & { wallet_address: string }>(
    `SELECT d.*, a.wallet_address FROM deposits d JOIN accounts a ON a.id = d.account_id
     WHERE d.due_at IS NOT NULL AND d.due_at <= ? ORDER BY d.due_at LIMIT ?`,
    cycle.now,
    DUE_PER_CYCLE,
  );
  if (due.length === DUE_PER_CYCLE) cycle.soon = true;
  for (const row of due) {
    if (!hasBudget(cycle)) return;
    await onDepositDue(cycle, row, row.wallet_address);
    await cycle.writes.commit();
    count(cycle, "deposits");
  }
}

async function advancePayouts(cycle: Cycle): Promise<void> {
  const due = await cycle.db.all<PayoutRow & { op_status: string | null; op_created_at: number | null; wallet_address: string }>(
    `SELECT p.*, o.status AS op_status, o.created_at AS op_created_at, a.wallet_address FROM payouts p
     JOIN accounts a ON a.id = p.account_id
     LEFT JOIN chain_ops o ON o.id = p.chain_op_id
     WHERE p.due_at IS NOT NULL AND p.due_at <= ? ORDER BY p.due_at LIMIT ?`,
    cycle.now,
    DUE_PER_CYCLE,
  );
  if (due.length === DUE_PER_CYCLE) cycle.soon = true;
  for (const row of due) {
    if (!hasBudget(cycle)) return;
    await onPayoutDue(cycle, row, row.wallet_address);
    await cycle.writes.commit();
    count(cycle, "payouts");
  }
}

export type OpRow = {
  id: string;
  kind: "create_wallet" | "mint" | "burn" | "pay";
  account_id: string | null;
  wallet_address: string;
  destination: string | null;
  amount: string | null;
  memo: string | null;
  role: string;
  resource_id: string | null;
  status: string;
  tx_hash: string | null;
  solo: number;
  attempts: number;
  submitted_at: number | null;
};

/** Offline mode: every pending movement settles at once with a simulated hash. */
async function settleOffline(cycle: Cycle): Promise<void> {
  const pending = await cycle.db.all<{ id: string }>(
    "SELECT id FROM chain_ops WHERE status = 'pending' ORDER BY created_at LIMIT ?",
    OPS_PER_CYCLE,
  );
  for (const op of pending) {
    cycle.writes.add("UPDATE chain_ops SET status = 'done', tx_hash = ? WHERE id = ?", await sha256Hex(`offline:${op.id}`), op.id);
  }
  await cycle.writes.commit();
  count(cycle, "chainOps", pending.length);
}

function toBatchOp(op: OpRow): BatchOp {
  switch (op.kind) {
    case "create_wallet":
      return { kind: "create_wallet", wallet: op.wallet_address };
    case "mint":
      return { kind: "mint", wallet: op.wallet_address, amount: op.amount ?? "0" };
    case "burn":
      return { kind: "burn", wallet: op.wallet_address, amount: op.amount ?? "0" };
    case "pay":
      return {
        kind: "pay",
        wallet: op.wallet_address,
        destination: op.destination ?? "",
        amount: op.amount ?? "0",
        memo: parseJson<{ type: "text" | "id"; value: string } | null>(op.memo, null),
      };
  }
}

/** Picks what fits one transaction: operations, signers and the memo rule. */
export function pickBatch(ops: OpRow[], readyWallets: Set<string>, maxSigners: number): OpRow[] {
  const picked: OpRow[] = [];
  const signers = new Set<string>();
  let operations = 0;
  for (const op of ops) {
    const needsWallet = op.kind !== "create_wallet";
    if (needsWallet && !readyWallets.has(op.wallet_address)) continue;
    const signs = op.kind !== "mint";
    const alone = op.solo === 1 || (op.kind === "pay" && op.memo !== null);
    if (alone) {
      if (picked.length === 0) return [op];
      continue;
    }
    const newSigner = signs && !signers.has(op.wallet_address);
    if (newSigner && signers.size >= maxSigners) continue;
    if (operations + operationCount(toBatchOp(op)) > 100) break;
    picked.push(op);
    operations += operationCount(toBatchOp(op));
    if (newSigner) signers.add(op.wallet_address);
  }
  return picked;
}

/**
 * The issuer is missing on the network. If D1 has wallets that were on it,
 * the testnet was reset and a restore starts; returns whether it did.
 */
async function restoreIfReset(cycle: Cycle): Promise<boolean> {
  if (!(await startRestore(cycle.db, cycle.now))) return false;
  cycle.restoring = true;
  cycle.soon = true;
  return true;
}

async function issuerMissing(cycle: Cycle): Promise<boolean> {
  const issuer = await issuerKeypair(cycle.env);
  return (await accountSequence(cycle.env, cycle.fetch, issuer.publicKey())) === null;
}

/**
 * Testnet: one transaction in flight; poll it, or build and send the next
 * batch. While a restore runs, the restore uses the cycle instead.
 */
async function settleTestnet(cycle: Cycle): Promise<void> {
  const env = cycle.env;
  const restore = await activeRestore(cycle.db);
  if (restore) {
    cycle.restoring = true;
    await advanceRestore(cycle, restore);
    return;
  }
  const submitted = await cycle.db.all<OpRow>("SELECT * FROM chain_ops WHERE status = 'submitted'");
  if (submitted.length > 0) {
    const hash = submitted[0]!.tx_hash ?? "";
    const result = await getTransaction(env, cycle.fetch, hash);
    if (result.status === "SUCCESS") {
      cycle.writes.add("UPDATE chain_ops SET status = 'done' WHERE status = 'submitted' AND tx_hash = ?", hash);
    } else if (result.status === "FAILED") retryOrFail(cycle, submitted);
    else if ((submitted[0]!.submitted_at ?? 0) < cycle.now - 90_000) {
      // Not found for a while: lost, or the network was reset under it. The
      // restore sends it again once it can no longer land.
      if ((await issuerMissing(cycle)) && (await restoreIfReset(cycle))) return;
      retryOrFail(cycle, submitted);
    }
    await cycle.writes.commit();
    cycle.soon = true;
    return;
  }
  const queued = await cycle.db.all<OpRow>(
    "SELECT * FROM chain_ops WHERE status = 'pending' ORDER BY created_at LIMIT ?",
    OPS_PER_CYCLE * 3,
  );
  // A movement Stellar can never take fails now, on its own; the rest go on.
  const unsendable = queued.filter((op) => op.kind !== "create_wallet" && !isSendableAmount(op.amount));
  if (unsendable.length > 0) {
    for (const op of unsendable) {
      cycle.writes.add("UPDATE chain_ops SET status = 'failed', tx_hash = NULL WHERE id = ?", op.id);
    }
    await cycle.writes.commit();
    count(cycle, "unsendableOps", unsendable.length);
    cycle.soon = true;
  }
  const pending = queued.filter((op) => !unsendable.includes(op));
  if (pending.length === 0) return;
  const wallets = [...new Set(pending.map((op) => op.wallet_address))];
  const walletRows = await cycle.db.all<{ address: string; secret_enc: string; status: string }>(
    `SELECT address, secret_enc, status FROM wallets WHERE address IN (${wallets.map(() => "?").join(",")})`,
    ...wallets,
  );
  const ready = new Set(walletRows.filter((row) => row.status === "ready").map((row) => row.address));
  const batch = pickBatch(pending, ready, numberVar(env.WALLET_BATCH_SIZE, 4));
  if (batch.length === 0) return;
  const issuer = await issuerKeypair(env);
  const sequence = await accountSequence(env, cycle.fetch, issuer.publicKey());
  if (sequence === null) {
    if (await restoreIfReset(cycle)) return;
    throw new Error("The issuer account does not exist on testnet. Run /internal/bootstrap.");
  }
  const walletKeys = new Map<string, Keypair>();
  for (const row of walletRows) {
    if (batch.some((op) => op.wallet_address === row.address && op.kind !== "mint")) {
      walletKeys.set(row.address, Keypair.fromSecret(await decryptSecret(row.secret_enc, env.WALLET_KEY, false)));
    }
  }
  let built: { envelope: string; hash: string };
  try {
    built = buildBatchTransaction({
      issuer,
      sequence,
      asset: testUsdc(issuer.publicKey()),
      ops: batch.map(toBatchOp),
      walletKeys,
    });
  } catch (error) {
    // The transaction cannot be built: same as a refused batch, one
    // movement at a time until the one that cannot go fails alone.
    console.error("[clock] batch could not be built", error);
    retryOrFail(cycle, batch);
    await cycle.writes.commit();
    cycle.soon = true;
    return;
  }
  const { envelope, hash } = built;
  const sent = await sendTransaction(env, cycle.fetch, envelope);
  if (sent.status === "PENDING" || sent.status === "DUPLICATE") {
    for (const op of batch) {
      cycle.writes.add(
        "UPDATE chain_ops SET status = 'submitted', tx_hash = ?, submitted_at = ?, attempts = attempts + 1 WHERE id = ?",
        hash,
        cycle.now,
        op.id,
      );
    }
  } else if (sent.status === "ERROR") retryOrFail(cycle, batch);
  await cycle.writes.commit();
  count(cycle, "chainOps", batch.length);
  cycle.soon = true;
}

/** A refused batch is retried one operation at a time to find the culprit. */
function retryOrFail(cycle: Cycle, ops: OpRow[]): void {
  for (const op of ops) {
    if (op.solo === 1 || ops.length === 1) {
      cycle.writes.add("UPDATE chain_ops SET status = 'failed', tx_hash = NULL WHERE id = ?", op.id);
    } else {
      cycle.writes.add("UPDATE chain_ops SET status = 'pending', solo = 1, tx_hash = NULL WHERE id = ?", op.id);
    }
  }
}

/** Applies settled and failed movements to deposits, payouts and wallets. */
async function applySettlements(cycle: Cycle): Promise<void> {
  const ops = await cycle.db.all<OpRow>(
    "SELECT * FROM chain_ops WHERE status IN ('done', 'failed') ORDER BY created_at LIMIT ?",
    OPS_PER_CYCLE,
  );
  for (const op of ops) {
    if (!hasBudget(cycle)) return;
    const done = op.status === "done";
    if (op.role === "wallet_create") {
      cycle.writes.add("UPDATE wallets SET status = ? WHERE address = ?", done ? "ready" : "broken", op.wallet_address);
    } else if (op.role === "deposit_settle" && op.resource_id) {
      const deposit = await cycle.db.first<DepositRow>("SELECT * FROM deposits WHERE id = ?", op.resource_id);
      if (deposit && deposit.status === "processing") {
        if (done) await completeDeposit(cycle, deposit, op.tx_hash);
        else await failDepositSettlement(cycle, deposit);
      }
    } else if (op.role === "payout_send" && op.resource_id) {
      const payout = await cycle.db.first<PayoutRow>("SELECT * FROM payouts WHERE id = ?", op.resource_id);
      if (payout && done) {
        cycle.writes.add("UPDATE payouts SET stellar_tx_hash = ? WHERE id = ?", op.tx_hash, payout.id);
        cycle.writes.add(
          "UPDATE transactions SET stellar_tx_hash = ? WHERE resource_type = 'payout' AND resource_id = ? AND type = 'payout'",
          op.tx_hash,
          payout.id,
        );
        if (op.kind === "pay" && op.destination) {
          const receiver = await cycle.db.first<{ id: string }>(
            "SELECT id FROM accounts WHERE wallet_address = ?",
            op.destination,
          );
          const sender = await cycle.db.first<{ name: string }>("SELECT name FROM accounts WHERE id = ?", payout.account_id);
          if (receiver && sender && op.tx_hash) {
            await creditInternalTransfer(cycle, {
              payout,
              receiverAccountId: receiver.id,
              senderName: sender.name,
              senderAddress: op.wallet_address,
              txHash: op.tx_hash,
              memo: parseJson<{ value: string } | null>(op.memo, null)?.value ?? null,
            });
          }
        }
      } else if (payout && !done && payout.status === "processing") {
        await failPayout(cycle, payout, op.wallet_address, { code: "network_error", message: "The payment could not leave the wallet." }, false);
      }
    }
    cycle.writes.add("UPDATE chain_ops SET status = ? WHERE id = ?", done ? "applied" : "failed_applied", op.id);
    await cycle.writes.commit();
    count(cycle, "settlements");
  }
}

/** clock_state key: the issuer's XLM in stroops, read before each new batch of wallets. */
export const ISSUER_XLM_KEY = "issuer_xlm";
/** The issuer keeps this much XLM for its own fees: no new wallet below it. */
const ISSUER_XLM_FLOOR_STROOPS = 100n * 10_000_000n;

/** Testnet: keeps a stock of ready wallets so a new account gets one at once. */
async function fillWalletPool(cycle: Cycle): Promise<void> {
  const env = cycle.env;
  const stock = await cycle.db.first<{ free: number; creating: number }>(
    `SELECT SUM(CASE WHEN status = 'ready' AND account_id IS NULL THEN 1 ELSE 0 END) AS free,
            SUM(CASE WHEN status = 'creating' THEN 1 ELSE 0 END) AS creating FROM wallets`,
  );
  const missing = numberVar(env.POOL_TARGET, 50) - (stock?.free ?? 0) - (stock?.creating ?? 0);
  if (missing <= 0 || (stock?.creating ?? 0) > 0) return;
  // Each wallet costs the issuer XLM. Record what is left (for /health) and
  // stop at the floor, where creating a wallet would only fail on chain.
  const xlm = await accountXlm(env, cycle.fetch, (await issuerKeypair(env)).publicKey());
  if (xlm === null) return;
  await cycle.db.run(
    "INSERT INTO clock_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    ISSUER_XLM_KEY,
    xlm.toString(),
  );
  if (xlm < ISSUER_XLM_FLOOR_STROOPS) return;
  for (let index = 0; index < Math.min(missing, numberVar(env.WALLET_BATCH_SIZE, 4)); index += 1) {
    const wallet = newWalletKeypair();
    cycle.writes.add(
      "INSERT INTO wallets (address, secret_enc, status, account_id, created_at) VALUES (?, ?, 'creating', NULL, ?)",
      wallet.address,
      await encryptSecret(wallet.secret, env.WALLET_KEY, false),
      cycle.now,
    );
    cycle.writes.add(
      `INSERT INTO chain_ops (id, kind, wallet_address, role, status, created_at)
       VALUES (?, 'create_wallet', ?, 'wallet_create', 'pending', ?)`,
      newId("op"),
      wallet.address,
      cycle.now,
    );
  }
  await cycle.writes.commit();
  cycle.soon = true;
}

/**
 * Testnet: USDC that arrives from outside the sandbox. One getEvents call per
 * cycle on the test USDC's asset contract finds every transfer to a sandbox
 * wallet (CAP-67 events cover classic payments).
 */
async function ingestExternalUsdc(cycle: Cycle): Promise<void> {
  const env = cycle.env;
  const state = await cycle.db.all<{ key: string; value: string }>(
    "SELECT key, value FROM clock_state WHERE key IN ('events_cursor', 'events_checked_at')",
  );
  const checkedAt = Number(state.find((row) => row.key === "events_checked_at")?.value ?? "0");
  if (cycle.now - checkedAt < INGEST_EVERY_MS) return;
  // Once a minute, also check that the issuer is still there: a reset removes it.
  if (!cycle.restoring && (await issuerMissing(cycle)) && (await restoreIfReset(cycle))) return;
  const issuer = await issuerKeypair(env);
  const cursor = state.find((row) => row.key === "events_cursor")?.value;
  const from = cursor ? { cursor } : { startLedger: Math.max(1, (await getLatestLedger(env, cycle.fetch)) - 10) };
  let result: Awaited<ReturnType<typeof getTransferEvents>>;
  try {
    result = await getTransferEvents(env, cycle.fetch, assetContractId(testUsdc(issuer.publicKey())), from);
  } catch (error) {
    // The RPC keeps about 7 days of events, and refuses a cursor older than
    // that on every call. Start again from the latest ledgers: the balances
    // are on chain, only the record of older outside payments is skipped.
    if (cursor && error instanceof RpcError && /ledger range/iu.test(error.message)) {
      console.warn("[clock] the events cursor is older than the RPC history; starting again from the latest ledgers");
      cycle.writes.add("DELETE FROM clock_state WHERE key = 'events_cursor'");
      await cycle.writes.commit();
      cycle.soon = true;
      return;
    }
    throw error;
  }
  const transfers = result.events
    .map((event) => ({ event, transfer: parseTransferEvent(event) }))
    .filter((item): item is { event: (typeof result.events)[number]; transfer: NonNullable<ReturnType<typeof parseTransferEvent>> } =>
      item.transfer !== null && item.transfer.from !== issuer.publicKey(),
    );
  const addresses = [...new Set(transfers.flatMap((item) => [item.transfer.to, item.transfer.from]))];
  const accounts =
    addresses.length === 0
      ? []
      : await cycle.db.all<{ id: string; wallet_address: string }>(
          `SELECT id, wallet_address FROM accounts WHERE wallet_address IN (${addresses.map(() => "?").join(",")})`,
          ...addresses,
        );
  const byAddress = new Map(accounts.map((row) => [row.wallet_address, row.id]));
  for (const { event, transfer } of transfers) {
    const receiver = byAddress.get(transfer.to);
    // Transfers between sandbox wallets are recorded when they are sent.
    if (!receiver || byAddress.has(transfer.from) || !hasBudget(cycle)) continue;
    const amount = formatUsdc(transfer.amount);
    const row: DepositRow = {
      id: newId("dep"),
      account_id: receiver,
      status: "completed",
      rail: "stellar",
      currency: "USDC",
      amount,
      fee: JSON.stringify({ percent: "0.00", fixed: "0.00", total: "0.00", currency: "USDC" }),
      rate: null,
      credited_amount: amount,
      fee_usdc: "0.00",
      sender: JSON.stringify({ name: null, accountMask: null, stellarAddress: transfer.from, memo: null }),
      instructions: null,
      stellar_tx_hash: event.txHash,
      quote_id: null,
      metadata: "{}",
      expires_at: null,
      created_at: cycle.now,
      completed_at: cycle.now,
      due_at: null,
      scenario: null,
      reviewed: 0,
      settle_op_id: null,
      external_ref: `event:${event.id}`,
    };
    const exists = await cycle.db.first("SELECT id FROM deposits WHERE external_ref = ?", row.external_ref);
    if (exists) continue;
    insertDeposit(cycle.writes, row);
    addTransaction(cycle.writes, {
      accountId: receiver,
      type: "deposit",
      direction: "credit",
      amount: transfer.amount,
      status: "completed",
      description: "USDC received",
      counterparty: { stellarAddress: transfer.from },
      resourceType: "deposit",
      resourceId: row.id,
      stellarTxHash: event.txHash,
      receiptAvailable: true,
      now: cycle.now,
    });
    await emitDeposit(cycle, { ...row, status: "processing", completed_at: null }, "deposit.created");
    await emitDeposit(cycle, row, "deposit.completed");
    await cycle.writes.commit();
    count(cycle, "externalDeposits");
  }
  cycle.writes.add(
    "INSERT INTO clock_state (key, value) VALUES ('events_checked_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    String(cycle.now),
  );
  if (result.cursor) {
    cycle.writes.add(
      "INSERT INTO clock_state (key, value) VALUES ('events_cursor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      result.cursor,
    );
  }
  await cycle.writes.commit();
}

async function nextDue(cycle: Cycle): Promise<number | null> {
  const row = await cycle.db.first<{ next: number | null; ops: number }>(
    `SELECT MIN(t) AS next, (SELECT COUNT(*) FROM chain_ops WHERE status IN ('pending', 'submitted', 'done', 'failed')) AS ops
     FROM (
       SELECT MIN(due_at) AS t FROM deposits WHERE due_at IS NOT NULL
       UNION ALL SELECT MIN(due_at) FROM payouts WHERE due_at IS NOT NULL
       UNION ALL SELECT MIN(next_attempt_at) FROM deliveries WHERE status = 'pending' AND ? = 0
     )`,
    cycle.rowsSpent ? 1 : 0,
  );
  const candidates: number[] = [];
  if (row?.next !== null && row?.next !== undefined) candidates.push(row.next);
  if ((row?.ops ?? 0) > 0) candidates.push(cycle.now + (cycle.mode === "offline" ? 250 : 3_000));
  // Webhooks wait for the next UTC day, when the rows count starts again.
  if (cycle.rowsSpent) candidates.push(Math.floor(cycle.now / DAY_MS) * DAY_MS + DAY_MS);
  if (cycle.soon) candidates.push(cycle.now + 1_000);
  else if (cycle.failed) candidates.push(cycle.now + STEP_RETRY_MS);
  return candidates.length === 0 ? null : Math.min(...candidates);
}

export async function runTick(env: Env, now: number, deps: TickDeps = { fetch: (input, init) => fetch(input, init) }): Promise<TickResult> {
  const db = new Db(env.DB, numberVar((env as unknown as Record<string, string | undefined>).D1_QUERY_BUDGET, 45));
  const cycle: Cycle = {
    env,
    db,
    writes: new Writes(db),
    now,
    cache: new Map() as EndpointCache,
    mode: stellarMode(env),
    fetch: deps.fetch,
    processed: {},
    soon: false,
    failed: false,
    restoring: false,
    rowsSpent: false,
  };
  try {
    cycle.rowsSpent = await rowsSpent(db, env, now);
  } catch (error) {
    console.error("[clock] could not read the rows written today", error);
  }
  // Each step on its own: one that fails drops what it had not committed and
  // the cycle goes on, so a stuck movement never stops webhooks or deposits.
  const errors: string[] = [];
  const step = async (name: string, run: () => Promise<void>) => {
    const soonBefore = cycle.soon;
    try {
      await run();
    } catch (error) {
      cycle.writes.discard();
      // Retry later, not at once: a failure that does not go away by itself
      // (an RPC refusing the same request) would otherwise run the clock
      // every second and spend the daily D1 and Workers quotas. Earlier
      // steps that asked for a quick cycle keep it.
      cycle.soon = soonBefore;
      cycle.failed = true;
      errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      console.error("[clock] step failed", name, error);
    }
  };
  await step("deposits", () => advanceDeposits(cycle));
  await step("payouts", () => advancePayouts(cycle));
  if (cycle.mode === "offline") await step("chain", () => settleOffline(cycle));
  else {
    await step("chain", () => settleTestnet(cycle));
    await step("incoming", () => ingestExternalUsdc(cycle));
    if (!cycle.restoring && !cycle.rowsSpent) await step("wallets", () => fillWalletPool(cycle));
  }
  await step("settlements", () => applySettlements(cycle));
  // Once an hour: rate windows no request will look at again.
  if (now % 3_600_000 < 60_000) {
    await step("limits", async () => {
      await db.run("DELETE FROM rate_windows WHERE window_start < ?", now - RATE_WINDOW_RETENTION_MS);
    });
  }
  await step("webhooks", async () => {
    if (cycle.rowsSpent || !hasBudget(cycle)) return;
    const delivered = await deliverDue(db, cycle.writes, {
      now,
      limit: DELIVERIES_PER_CYCLE,
      fetch: deps.fetch,
      allowPrivateUrls: cycle.mode === "offline",
    });
    await cycle.writes.commit();
    if (delivered === DELIVERIES_PER_CYCLE) cycle.soon = true;
    count(cycle, "deliveries", delivered);
  });
  // Once an hour, last: accounts with no API call for 90 days. Waits for the
  // next hour when the cycle has no room left.
  if (now % 3_600_000 < 60_000) {
    await step("idle_accounts", async () => {
      if (db.remaining() <= RESERVE_QUERIES + IDLE_PURGE_QUERIES) return;
      const deleted = await deleteIdleAccounts(db, now);
      if (deleted > 0) count(cycle, "idle_accounts_deleted", deleted);
    });
  }
  const next = await nextDue(cycle);
  await recordRowsWritten(db, now);
  return { next, processed: cycle.processed, queries: db.used, errors };
}
