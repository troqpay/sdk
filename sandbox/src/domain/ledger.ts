/**
 * The statement is the account's ledger: the balance is always the sum of its
 * lines. Pending debits are held; failed and cancelled lines do not count.
 */
import type { Db, Writes } from "../lib/db";
import { formatUsdc, toUnits } from "../lib/money";
import { newId } from "../lib/util";

export async function usdcBalance(db: Db, accountId: string): Promise<{ available: bigint; pending: bigint }> {
  const rows = await db.all<{ direction: string; amount: string; status: string }>(
    "SELECT direction, amount, status FROM transactions WHERE account_id = ? AND currency = 'USDC' AND status IN ('pending', 'completed')",
    accountId,
  );
  let available = 0n;
  let pending = 0n;
  for (const row of rows) {
    const amount = toUnits(row.amount);
    if (row.status === "completed") available += row.direction === "credit" ? amount : -amount;
    else if (row.direction === "debit") {
      available -= amount;
      pending += amount;
    } else pending += amount;
  }
  return { available, pending };
}

export type Counterparty = {
  name?: string | null;
  bankName?: string | null;
  accountMask?: string | null;
  stellarAddress?: string | null;
  memo?: string | null;
};

export function addTransaction(
  writes: Writes,
  line: {
    accountId: string;
    type: "deposit" | "payout" | "fee" | "refund" | "earnings" | "other";
    direction: "credit" | "debit";
    amount: bigint;
    status: "pending" | "completed";
    description: string;
    counterparty?: Counterparty | null;
    resourceType?: "deposit" | "payout" | null;
    resourceId?: string | null;
    feeOf?: string | null;
    stellarTxHash?: string | null;
    receiptAvailable?: boolean;
    now: number;
    id?: string;
  },
): string {
  const id = line.id ?? newId("txn");
  writes.add(
    `INSERT INTO transactions (id, account_id, type, direction, amount, currency, status, description,
       counterparty, resource_type, resource_id, fee_of, stellar_tx_hash, receipt_available, created_at)
     VALUES (?, ?, ?, ?, ?, 'USDC', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    line.accountId,
    line.type,
    line.direction,
    formatUsdc(line.amount),
    line.status,
    line.description,
    line.counterparty ? JSON.stringify(line.counterparty) : null,
    line.resourceType ?? null,
    line.resourceId ?? null,
    line.feeOf ?? null,
    line.stellarTxHash ?? null,
    line.receiptAvailable ? 1 : 0,
    line.now,
  );
  return id;
}

/** A movement and, right after it, its TroqPay fee as its own line. */
export function addMovementWithFee(
  writes: Writes,
  input: Omit<Parameters<typeof addTransaction>[1], "type" | "feeOf"> & {
    type: "deposit" | "payout";
    fee: bigint;
  },
): void {
  const movement = addTransaction(writes, { ...input, receiptAvailable: true });
  if (input.fee > 0n) {
    addTransaction(writes, {
      accountId: input.accountId,
      type: "fee",
      direction: "debit",
      amount: input.fee,
      status: input.status,
      description: "TroqPay fee",
      resourceType: input.resourceType ?? null,
      resourceId: input.resourceId ?? null,
      feeOf: movement,
      now: input.now,
    });
  }
}

export function setResourceLines(
  writes: Writes,
  resourceType: "deposit" | "payout",
  resourceId: string,
  from: "pending",
  to: "completed" | "failed" | "cancelled",
  stellarTxHash?: string | null,
): void {
  writes.add(
    `UPDATE transactions SET status = ?, stellar_tx_hash = COALESCE(?, stellar_tx_hash)
     WHERE resource_type = ? AND resource_id = ? AND status = ? AND type IN ('deposit', 'payout', 'fee')`,
    to,
    stellarTxHash ?? null,
    resourceType,
    resourceId,
    from,
  );
}
