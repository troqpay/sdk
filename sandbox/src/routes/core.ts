/** Account, balances, statement and receiving details. */
import type { Hono } from "hono";
import { z } from "zod";

import { issuerKeypair } from "../chain/keys";
import { usdcBalance } from "../domain/ledger";
import { serializeAccount, serializeTransaction, type TransactionRow } from "../domain/model";
import { receivingDetails } from "../domain/receiving";
import { auth, parseQuery, type AppEnv } from "../http";
import { textPdf, xlsx } from "../lib/documents";
import { conflict, notFound } from "../lib/errors";
import { formatUsdc } from "../lib/money";
import { page, pageFilters, pageQuery } from "../lib/pagination";
import { iso } from "../lib/util";

const TRANSACTION_TYPES = ["deposit", "payout", "fee", "refund", "earnings", "other"] as const;

export function registerCore(app: Hono<AppEnv>): void {
  app.get("/v1/account", auth("read"), (c) => c.json(serializeAccount(c.get("account"))));

  app.get("/v1/balances", auth("read"), async (c) => {
    const balance = await usdcBalance(c.get("db"), c.get("account").id);
    return c.json({
      data: [{ currency: "USDC", available: formatUsdc(balance.available), pending: formatUsdc(balance.pending), livemode: false }],
    });
  });

  app.get("/v1/transactions", auth("read"), async (c) => {
    const query = parseQuery(
      c,
      z.object({ ...pageQuery, type: z.enum(TRANSACTION_TYPES).optional(), currency: z.enum(["USDC", "BRL"]).optional() }),
    );
    const { where, params } = pageFilters(c.get("account").id, query);
    if (query.type) {
      where.push("type = ?");
      params.push(query.type);
    }
    if (query.currency) {
      where.push("currency = ?");
      params.push(query.currency);
    }
    const rows = await c.get("db").all<TransactionRow & { rowid: number }>(
      `SELECT rowid, * FROM transactions WHERE ${where.join(" AND ")} ORDER BY rowid DESC LIMIT ?`,
      ...params,
      query.limit + 1,
    );
    return c.json(page(rows, query.limit, serializeTransaction));
  });

  app.get("/v1/transactions/:transactionId", auth("read"), async (c) => {
    const row = await c.get("db").first<TransactionRow>(
      "SELECT * FROM transactions WHERE id = ? AND account_id = ?",
      c.req.param("transactionId"),
      c.get("account").id,
    );
    if (!row) throw notFound("transaction");
    return c.json(serializeTransaction(row));
  });

  app.get("/v1/transactions/:transactionId/receipt", auth("read"), async (c) => {
    const row = await c.get("db").first<TransactionRow>(
      "SELECT * FROM transactions WHERE id = ? AND account_id = ?",
      c.req.param("transactionId"),
      c.get("account").id,
    );
    if (!row) throw notFound("transaction");
    if (!serializeTransaction(row).receiptAvailable) {
      throw conflict("receipt_not_available", "This transaction has no receipt. Receipts exist for completed deposits and payouts.");
    }
    const account = c.get("account");
    const counterparty = row.counterparty ? (JSON.parse(row.counterparty) as Record<string, string | null>) : {};
    const lines = [
      "TroqPay receipt (SANDBOX, TEST MONEY, NO VALUE)",
      "",
      `Account: ${account.name} (${account.id})`,
      `Transaction: ${row.id}`,
      `Date: ${iso(row.created_at)}`,
      `Type: ${row.description}`,
      `Amount: ${row.direction === "debit" ? "-" : ""}${row.amount} ${row.currency}`,
      ...(counterparty.name ? [`Counterparty: ${counterparty.name}`] : []),
      ...(counterparty.stellarAddress ? [`Stellar address: ${counterparty.stellarAddress}`] : []),
      ...(row.stellar_tx_hash ? [`Stellar transaction (testnet): ${row.stellar_tx_hash}`] : []),
    ];
    return c.body(textPdf(lines), 200, {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="receipt-${row.id}.pdf"`,
    });
  });

  app.get("/v1/statements", auth("read"), async (c) => {
    const query = parseQuery(
      c,
      z.object({
        from: z.iso.date(),
        to: z.iso.date(),
        format: z.enum(["pdf", "xlsx"]).default("pdf"),
        currency: z.enum(["USDC", "BRL"]).default("USDC"),
      }),
    );
    const start = Date.parse(`${query.from}T00:00:00Z`);
    const end = Date.parse(`${query.to}T00:00:00Z`) + 86_400_000;
    const account = c.get("account");
    const rows = await c.get("db").all<TransactionRow>(
      `SELECT * FROM transactions WHERE account_id = ? AND currency = ? AND created_at >= ? AND created_at < ?
       ORDER BY rowid ASC`,
      account.id,
      query.currency,
      start,
      end,
    );
    const table = [
      ["Date", "Transaction", "Description", "Direction", "Amount", "Currency", "Status"],
      ...rows.map((row) => [iso(row.created_at), row.id, row.description, row.direction, row.amount, row.currency, row.status]),
    ];
    if (query.format === "xlsx") {
      return c.body(xlsx(table), 200, {
        "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "content-disposition": `attachment; filename="statement-${query.from}-${query.to}.xlsx"`,
      });
    }
    const lines = [
      "TroqPay statement (SANDBOX, TEST MONEY, NO VALUE)",
      `Account: ${account.name} (${account.id})`,
      `Period: ${query.from} to ${query.to}, ${query.currency}`,
      "",
      ...table.slice(1).map((row) => row.join("  ")),
    ];
    return c.body(textPdf(lines), 200, {
      "content-type": "application/pdf",
      "content-disposition": `attachment; filename="statement-${query.from}-${query.to}.pdf"`,
    });
  });

  app.get("/v1/receiving-details", auth("read"), async (c) => {
    const issuer = await issuerKeypair(c.env);
    return c.json({ data: await receivingDetails(c.get("account"), issuer.publicKey()) });
  });
}
