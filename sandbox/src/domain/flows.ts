/**
 * How deposits and payouts move from one status to the next. Requests start
 * them; the clock (src/jobs.ts) moves them when they are due. Every change
 * writes the statement lines, the event and its deliveries together.
 */
import type { Env } from "../env";
import { reviewDelayMs, simulationDelayMs } from "../env";
import type { Db, Writes } from "../lib/db";
import { formatUsdc, toUnits } from "../lib/money";
import { newId, parseJson } from "../lib/util";
import { addMovementWithFee, addTransaction, setResourceLines, type Counterparty } from "./ledger";
import { serializeDeposit, serializePayout, type DepositRow, type PayoutRow, type RecipientRow } from "./model";
import { queueEvent, type EndpointCache, type EventType } from "./webhooks";

export type Flow = { env: Env; db: Db; writes: Writes; now: number; cache: EndpointCache };

export type ChainRole = "deposit_settle" | "payout_send" | "payout_fee" | "payout_refund" | "wallet_create";

export function addChainOp(
  flow: Flow,
  op: {
    kind: "mint" | "burn" | "pay" | "create_wallet";
    role: ChainRole;
    accountId?: string | null;
    wallet: string;
    destination?: string | null;
    amount?: bigint | null;
    memo?: { type: string; value: string } | null;
    resourceId?: string | null;
  },
): string {
  const id = newId("op");
  flow.writes.add(
    `INSERT INTO chain_ops (id, kind, account_id, wallet_address, destination, amount, memo, role, resource_id, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    id,
    op.kind,
    op.accountId ?? null,
    op.wallet,
    op.destination ?? null,
    op.amount === undefined || op.amount === null ? null : formatUsdc(op.amount),
    op.memo ? JSON.stringify(op.memo) : null,
    op.role,
    op.resourceId ?? null,
    flow.now,
  );
  return id;
}

async function emit(flow: Flow, accountId: string, type: EventType, resourceId: string, data: Record<string, unknown>) {
  await queueEvent(flow.db, flow.writes, { accountId, type, resourceId, data, now: flow.now, cache: flow.cache });
}

export async function emitDeposit(flow: Flow, row: DepositRow, type: EventType): Promise<void> {
  await emit(flow, row.account_id, type, row.id, { deposit: serializeDeposit(row) });
}

export async function emitPayout(flow: Flow, row: PayoutRow, type: EventType): Promise<void> {
  await emit(flow, row.account_id, type, row.id, { payout: serializePayout(row) });
}

const DEPOSIT_DESCRIPTIONS: Record<string, string> = {
  pix: "Pix deposit",
  spei: "SPEI deposit",
  ach: "ACH deposit",
  wire: "Wire deposit",
  swift: "SWIFT deposit",
  sepa: "SEPA deposit",
  stellar: "USDC received",
};

function updateDeposit(flow: Flow, row: DepositRow, changes: Partial<DepositRow>): DepositRow {
  const next = { ...row, ...changes };
  flow.writes.add(
    `UPDATE deposits SET status = ?, due_at = ?, reviewed = ?, settle_op_id = ?, stellar_tx_hash = ?, completed_at = ?
     WHERE id = ?`,
    next.status,
    next.due_at,
    next.reviewed,
    next.settle_op_id,
    next.stellar_tx_hash,
    next.completed_at,
    next.id,
  );
  return next;
}

/** The deposit's USDC is in the balance: statement lines and the event. */
export async function completeDeposit(flow: Flow, row: DepositRow, stellarTxHash: string | null): Promise<DepositRow> {
  const next = updateDeposit(flow, row, {
    status: "completed",
    due_at: null,
    stellar_tx_hash: stellarTxHash,
    completed_at: flow.now,
  });
  const credited = toUnits(row.credited_amount ?? "0");
  const fee = toUnits(row.fee_usdc ?? "0");
  addMovementWithFee(flow.writes, {
    accountId: row.account_id,
    type: "deposit",
    direction: "credit",
    amount: credited + fee,
    fee,
    status: "completed",
    description: DEPOSIT_DESCRIPTIONS[row.rail] ?? "Deposit",
    counterparty: parseJson<Counterparty | null>(row.sender, null),
    resourceType: "deposit",
    resourceId: row.id,
    stellarTxHash,
    now: flow.now,
  });
  flow.writes.add(
    "UPDATE accounts SET first_deposit_completed_at = COALESCE(first_deposit_completed_at, ?) WHERE id = ?",
    flow.now,
    row.account_id,
  );
  await emitDeposit(flow, next, "deposit.completed");
  return next;
}

/** Money arrived: settle it on the chain first (a mint), or complete at once if nothing is credited. */
async function settleDeposit(flow: Flow, row: DepositRow, wallet: string): Promise<void> {
  const credited = toUnits(row.credited_amount ?? "0");
  if (credited === 0n) {
    await completeDeposit(flow, row, null);
    return;
  }
  const opId = addChainOp(flow, {
    kind: "mint",
    role: "deposit_settle",
    accountId: row.account_id,
    wallet,
    amount: credited,
    resourceId: row.id,
  });
  updateDeposit(flow, row, { status: "processing", due_at: null, settle_op_id: opId });
}

/** A deposit is due: its simulated payment arrives, or a special value decides. */
export async function onDepositDue(flow: Flow, row: DepositRow, wallet: string): Promise<void> {
  if (row.status === "under_review") {
    await settleDeposit(flow, row, wallet);
    return;
  }
  switch (row.scenario) {
    case "expire":
      await emitDeposit(flow, updateDeposit(flow, row, { status: "expired", due_at: null }), "deposit.expired");
      return;
    case "fail":
      await emitDeposit(flow, updateDeposit(flow, row, { status: "failed", due_at: null }), "deposit.failed");
      return;
    case "refund":
      await emitDeposit(flow, updateDeposit(flow, row, { status: "refunded", due_at: null }), "deposit.refunded");
      return;
    case "review":
      if (row.reviewed === 0) {
        const next = updateDeposit(flow, row, {
          status: "under_review",
          reviewed: 1,
          due_at: flow.now + reviewDelayMs(flow.env),
        });
        await emitDeposit(flow, next, "deposit.under_review");
        return;
      }
      break;
    default:
      break;
  }
  await settleDeposit(flow, row, wallet);
}

export async function failDepositSettlement(flow: Flow, row: DepositRow): Promise<void> {
  await emitDeposit(flow, updateDeposit(flow, row, { status: "failed", due_at: null }), "deposit.failed");
}

function updatePayout(flow: Flow, row: PayoutRow, changes: Partial<PayoutRow>): PayoutRow {
  const next = { ...row, ...changes, updated_at: flow.now };
  flow.writes.add(
    `UPDATE payouts SET status = ?, due_at = ?, reviewed = ?, chain_op_id = ?, refund_op_id = ?, stellar_tx_hash = ?,
       failure = ?, expires_at = ?, completed_at = ?, updated_at = ?
     WHERE id = ?`,
    next.status,
    next.due_at,
    next.reviewed,
    next.chain_op_id,
    next.refund_op_id,
    next.stellar_tx_hash,
    next.failure,
    next.expires_at,
    next.completed_at,
    next.updated_at,
    next.id,
  );
  return next;
}

/**
 * The payout leaves the wallet: a burn for a bank or Pix payout, a payment
 * (and the 1 USDC fee, burned) for USDC sent to a Stellar wallet.
 */
export function startPayoutSend(flow: Flow, row: PayoutRow, recipient: RecipientRow, wallet: string): string {
  if (row.rail === "stellar") {
    const sendOp = addChainOp(flow, {
      kind: "pay",
      role: "payout_send",
      accountId: row.account_id,
      wallet,
      destination: recipient.stellar_address,
      amount: toUnits(row.target_amount),
      memo: parseJson<{ type: string; value: string } | null>(recipient.stellar_memo, null),
      resourceId: row.id,
    });
    addChainOp(flow, {
      kind: "burn",
      role: "payout_fee",
      accountId: row.account_id,
      wallet,
      amount: toUnits(parseJson<{ total: string }>(row.fee, { total: "0" }).total),
      resourceId: row.id,
    });
    return sendOp;
  }
  return addChainOp(flow, {
    kind: "burn",
    role: "payout_send",
    accountId: row.account_id,
    wallet,
    amount: toUnits(row.source_amount),
    resourceId: row.id,
  });
}

/** Starts processing: the money leaves now and the payout completes when due. */
export async function processPayout(
  flow: Flow,
  row: PayoutRow,
  recipient: RecipientRow,
  wallet: string,
): Promise<PayoutRow> {
  const opId = startPayoutSend(flow, row, recipient, wallet);
  const next = updatePayout(flow, row, {
    status: "processing",
    chain_op_id: opId,
    due_at: flow.now + simulationDelayMs(flow.env),
    expires_at: null,
  });
  await emitPayout(flow, next, "payout.processing");
  return next;
}

export async function failPayout(
  flow: Flow,
  row: PayoutRow,
  wallet: string,
  failure: { code: string; message: string },
  moneyLeft: boolean,
): Promise<void> {
  const refundOp = moneyLeft
    ? addChainOp(flow, {
        kind: "mint",
        role: "payout_refund",
        accountId: row.account_id,
        wallet,
        amount: toUnits(row.source_amount),
        resourceId: row.id,
      })
    : null;
  const next = updatePayout(flow, row, {
    status: "failed",
    due_at: null,
    failure: JSON.stringify(failure),
    refund_op_id: refundOp,
  });
  setResourceLines(flow.writes, "payout", row.id, "pending", "failed");
  await emitPayout(flow, next, "payout.failed");
}

export async function completePayout(flow: Flow, row: PayoutRow): Promise<void> {
  const next = updatePayout(flow, row, {
    status: "completed",
    completed_at: flow.now,
    due_at: row.scenario === "refund" ? flow.now + simulationDelayMs(flow.env) : null,
  });
  setResourceLines(flow.writes, "payout", row.id, "pending", "completed", row.stellar_tx_hash);
  await emitPayout(flow, next, "payout.completed");
}

/** The bank sent the money back: it returns to the balance as its own line. */
export async function refundPayout(flow: Flow, row: PayoutRow, wallet: string): Promise<void> {
  const refundOp = addChainOp(flow, {
    kind: "mint",
    role: "payout_refund",
    accountId: row.account_id,
    wallet,
    amount: toUnits(row.source_amount),
    resourceId: row.id,
  });
  const next = updatePayout(flow, row, { status: "refunded", due_at: null, refund_op_id: refundOp });
  addTransaction(flow.writes, {
    accountId: row.account_id,
    type: "refund",
    direction: "credit",
    amount: toUnits(row.source_amount),
    status: "completed",
    description: "Payout returned",
    resourceType: "payout",
    resourceId: row.id,
    now: flow.now,
  });
  await emitPayout(flow, next, "payout.refunded");
}

export async function expirePayout(flow: Flow, row: PayoutRow): Promise<void> {
  const next = updatePayout(flow, row, { status: "expired", due_at: null });
  setResourceLines(flow.writes, "payout", row.id, "pending", "cancelled");
  await emitPayout(flow, next, "payout.expired");
}

export async function cancelPayout(flow: Flow, row: PayoutRow): Promise<PayoutRow> {
  const next = updatePayout(flow, row, { status: "cancelled", due_at: null, expires_at: null });
  setResourceLines(flow.writes, "payout", row.id, "pending", "cancelled");
  await emitPayout(flow, next, "payout.cancelled");
  return next;
}

/**
 * A payout whose money has not left the wallet yet is checked again soon for
 * its first minute, then every 30 seconds: a slow network must not rewrite
 * it every few seconds for hours.
 */
export const PAYOUT_RECHECK_MS = 3_000;
export const PAYOUT_SLOW_RECHECK_MS = 30_000;
export const PAYOUT_FAST_RECHECK_FOR_MS = 60_000;

/** A payout is due: complete it, or follow its special value. */
export async function onPayoutDue(
  flow: Flow,
  row: PayoutRow & { op_status: string | null; op_created_at?: number | null },
  wallet: string,
): Promise<void> {
  if (row.status === "awaiting_approval") {
    await expirePayout(flow, row);
    return;
  }
  if (row.status === "completed") {
    if (row.scenario === "refund") await refundPayout(flow, row, wallet);
    else updatePayout(flow, row, { due_at: null });
    return;
  }
  if (row.status === "processing") {
    // The money has to leave the wallet before the payout can complete.
    if (row.op_status !== null && !["done", "applied"].includes(row.op_status)) {
      if (row.op_status === "failed") {
        await failPayout(flow, row, wallet, { code: "network_error", message: "The payment could not leave the wallet." }, false);
      } else {
        const waited = flow.now - (row.op_created_at ?? flow.now);
        const delay = waited < PAYOUT_FAST_RECHECK_FOR_MS ? PAYOUT_RECHECK_MS : PAYOUT_SLOW_RECHECK_MS;
        updatePayout(flow, row, { due_at: flow.now + delay });
      }
      return;
    }
    if (row.scenario === "fail") {
      await failPayout(flow, row, wallet, { code: "rejected_by_bank", message: "The receiving bank rejected the payment." }, true);
      return;
    }
    if (row.scenario === "review" && row.reviewed === 0) {
      const next = updatePayout(flow, row, {
        status: "under_review",
        reviewed: 1,
        due_at: flow.now + reviewDelayMs(flow.env),
      });
      await emitPayout(flow, next, "payout.under_review");
      return;
    }
  }
  await completePayout(flow, row);
}

/**
 * USDC sent to another sandbox account arrives there at once, as a deposit
 * with the sender's name.
 */
export async function creditInternalTransfer(
  flow: Flow,
  input: { payout: PayoutRow; receiverAccountId: string; senderName: string; senderAddress: string; txHash: string; memo: string | null },
): Promise<void> {
  const amount = toUnits(input.payout.target_amount);
  const row: DepositRow = {
    id: newId("dep"),
    account_id: input.receiverAccountId,
    status: "completed",
    rail: "stellar",
    currency: "USDC",
    amount: formatUsdc(amount),
    fee: JSON.stringify({ percent: "0.00", fixed: "0.00", total: "0.00", currency: "USDC" }),
    rate: null,
    credited_amount: formatUsdc(amount),
    fee_usdc: "0.00",
    sender: JSON.stringify({ name: input.senderName, accountMask: null, stellarAddress: input.senderAddress, memo: input.memo }),
    instructions: null,
    stellar_tx_hash: input.txHash,
    quote_id: null,
    metadata: "{}",
    expires_at: null,
    created_at: flow.now,
    completed_at: flow.now,
    due_at: null,
    scenario: null,
    reviewed: 0,
    settle_op_id: null,
    external_ref: `payout:${input.payout.id}`,
  };
  insertDeposit(flow.writes, row);
  await emitDeposit(flow, { ...row, status: "processing", completed_at: null }, "deposit.created");
  addTransaction(flow.writes, {
    accountId: row.account_id,
    type: "deposit",
    direction: "credit",
    amount,
    status: "completed",
    description: DEPOSIT_DESCRIPTIONS.stellar ?? "USDC received",
    counterparty: { name: input.senderName, stellarAddress: input.senderAddress, memo: input.memo },
    resourceType: "deposit",
    resourceId: row.id,
    stellarTxHash: input.txHash,
    receiptAvailable: true,
    now: flow.now,
  });
  await emitDeposit(flow, row, "deposit.completed");
}

export function insertDeposit(writes: Writes, row: DepositRow): void {
  writes.add(
    `INSERT INTO deposits (id, account_id, status, rail, currency, amount, fee, rate, credited_amount, fee_usdc, sender,
       instructions, stellar_tx_hash, quote_id, metadata, expires_at, created_at, completed_at, due_at, scenario, reviewed,
       settle_op_id, external_ref)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.account_id,
    row.status,
    row.rail,
    row.currency,
    row.amount,
    row.fee,
    row.rate,
    row.credited_amount,
    row.fee_usdc,
    row.sender,
    row.instructions,
    row.stellar_tx_hash,
    row.quote_id,
    row.metadata,
    row.expires_at,
    row.created_at,
    row.completed_at,
    row.due_at,
    row.scenario,
    row.reviewed,
    row.settle_op_id,
    row.external_ref,
  );
}

export function insertPayout(writes: Writes, row: PayoutRow): void {
  writes.add(
    `INSERT INTO payouts (id, account_id, status, recipient_id, rail, quote_id, source_amount, target_amount,
       target_currency, rate, fee, purpose, stellar_tx_hash, failure, metadata, expires_at, created_at, updated_at,
       completed_at, due_at, scenario, reviewed, chain_op_id, refund_op_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id,
    row.account_id,
    row.status,
    row.recipient_id,
    row.rail,
    row.quote_id,
    row.source_amount,
    row.target_amount,
    row.target_currency,
    row.rate,
    row.fee,
    row.purpose,
    row.stellar_tx_hash,
    row.failure,
    row.metadata,
    row.expires_at,
    row.created_at,
    row.updated_at,
    row.completed_at,
    row.due_at,
    row.scenario,
    row.reviewed,
    row.chain_op_id,
    row.refund_op_id,
  );
}
