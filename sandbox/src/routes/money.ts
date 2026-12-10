/** Deposits, quotes, recipients and payouts. */
import type { Hono } from "hono";
import { z } from "zod";

import { issuerKeypair, testUsdc } from "../chain/keys";
import { checkDestination } from "../chain/rpc";
import { emitDeposit, emitPayout, insertDeposit, insertPayout, startPayoutSend, cancelPayout, type Flow } from "../domain/flows";
import { addMovementWithFee, usdcBalance } from "../domain/ledger";
import {
  serializeDeposit,
  serializePayout,
  serializeQuote,
  serializeRecipient,
  type DepositRow,
  type PayoutRow,
  type QuoteRow,
  type RecipientRow,
} from "../domain/model";
import {
  formatAmount,
  priceDeposit,
  pricePayout,
  RECIPIENT_CURRENCY,
  type PayoutPrice,
  type RecipientType,
} from "../domain/pricing";
import { pixInstructions, speiInstructions } from "../domain/receiving";
import { scenarioFor } from "../domain/special";
import { speiBankForClabe } from "../domain/spei-banks";
import {
  isValidBic,
  isValidClabe,
  isValidIban,
  isValidMemo,
  isValidStellarAddress,
  isValidUsRoutingNumber,
  maskEnd,
  maskPixKey,
  normalizeBrazilianDocument,
  normalizeIban,
  normalizePixKey,
  SEPA_COUNTRIES,
  SWIFT_COUNTRIES,
} from "../domain/validation";
import { simulationDelayMs, stellarMode } from "../env";
import { auth, idempotent, parseQuery, readBody, wakeClock, type AppEnv, type Ctx } from "../http";
import { Writes } from "../lib/db";
import { business, conflict, invalidField, notFound, providerUnavailable } from "../lib/errors";
import { format, formatUsdc, toUnits } from "../lib/money";
import { page, pageFilters, pageQuery } from "../lib/pagination";
import { newId } from "../lib/util";

const fiatAmount = z.string().regex(/^\d+(\.\d{1,2})?$/u, "Use a decimal string with up to 2 decimal places.");
const decimalAmount = z.string().regex(/^\d+(\.\d{1,7})?$/u, "Use a decimal string with up to 7 decimal places.");
const metadata = z
  .record(z.string().max(40), z.string().max(500))
  .refine((value) => Object.keys(value).length <= 20, "Use at most 20 keys.")
  .optional();
const countryCode = z.string().regex(/^[A-Z]{2}$/u, "Use an ISO 3166-1 alpha-2 code.");

const QUOTE_TTL_MS = 15 * 60_000;
const APPROVAL_WINDOW_MS = 60 * 60_000;
const PIX_DEPOSIT_TTL_MS = 30 * 60_000;
const SPEI_DEPOSIT_TTL_MS = 24 * 60 * 60_000;

function flowOf(c: Ctx): Flow {
  const db = c.get("db");
  return { env: c.env, db, writes: new Writes(db), now: c.get("now"), cache: new Map() };
}

async function loadQuote(c: Ctx, quoteId: string): Promise<QuoteRow> {
  const quote = await c.get("db").first<QuoteRow>(
    "SELECT * FROM quotes WHERE id = ? AND account_id = ?",
    quoteId,
    c.get("account").id,
  );
  if (!quote) throw notFound("quote");
  if (quote.used_at !== null) throw conflict("quote_already_used", "This quote was already used.");
  if (quote.expires_at <= c.get("now")) throw business("quote_expired", "This quote expired. Create a new one.");
  return quote;
}

async function loadRecipient(c: Ctx, recipientId: string): Promise<RecipientRow> {
  const recipient = await c.get("db").first<RecipientRow>(
    "SELECT * FROM recipients WHERE id = ? AND account_id = ? AND deleted_at IS NULL",
    recipientId,
    c.get("account").id,
  );
  if (!recipient) throw notFound("recipient");
  if (recipient.status !== "active") throw business("rail_not_available", "This recipient cannot receive payments now.");
  return recipient;
}

// ---------------------------------------------------------------- deposits

const depositCreate = z.discriminatedUnion("rail", [
  z.object({ rail: z.literal("pix"), amount: fiatAmount, quoteId: z.string().min(1).optional(), metadata }),
  z.object({
    rail: z.literal("spei"),
    amount: fiatAmount,
    payerClabe: z.string().regex(/^\d{18}$/u, "Use the 18-digit CLABE."),
    quoteId: z.string().min(1).optional(),
    metadata,
  }),
]);

const DEPOSIT_STATUSES = ["awaiting_payment", "processing", "under_review", "completed", "failed", "refunded", "expired"] as const;
const DEPOSIT_RAILS = ["pix", "spei", "ach", "wire", "swift", "sepa", "stellar"] as const;

function registerDeposits(app: Hono<AppEnv>): void {
  app.post("/v1/deposits", auth("deposits:write"), idempotent(false), async (c) => {
    const body = await readBody(c, depositCreate);
    if (body.rail === "spei" && !isValidClabe(body.payerClabe)) {
      throw invalidField("payerClabe", "invalid_clabe", "The CLABE check digit does not match.");
    }
    const price = priceDeposit(body.rail, body.amount);
    if (price.credited <= 0n) throw business("amount_out_of_range", "The amount is too small to add money.");
    const now = c.get("now");
    const account = c.get("account");
    const flow = flowOf(c);
    let quoteId: string | null = null;
    if (body.quoteId) {
      const quote = await loadQuote(c, body.quoteId);
      if (quote.type !== "deposit" || quote.rail !== body.rail || quote.source_amount !== format(price.amount, 2)) {
        throw invalidField("quoteId", "quote_mismatch", "The quote is for another method or amount.");
      }
      quoteId = quote.id;
      flow.writes.add("UPDATE quotes SET used_at = ? WHERE id = ?", now, quote.id);
    }
    const id = newId("dep");
    const amount = format(price.amount, 2);
    const expiresAt = now + (body.rail === "pix" ? PIX_DEPOSIT_TTL_MS : SPEI_DEPOSIT_TTL_MS);
    const instructions =
      body.rail === "pix" ? await pixInstructions(id, amount, expiresAt) : await speiInstructions(id, amount, expiresAt);
    const row: DepositRow = {
      id,
      account_id: account.id,
      status: "awaiting_payment",
      rail: body.rail,
      currency: price.currency,
      amount,
      fee: JSON.stringify(price.fee),
      rate: price.rate,
      credited_amount: formatUsdc(price.credited),
      fee_usdc: formatUsdc(price.feeUsdc),
      sender: null,
      instructions: JSON.stringify(instructions),
      stellar_tx_hash: null,
      quote_id: quoteId,
      metadata: JSON.stringify(body.metadata ?? {}),
      expires_at: expiresAt,
      created_at: now,
      completed_at: null,
      due_at: now + simulationDelayMs(c.env),
      scenario: scenarioFor("deposit", amount),
      reviewed: 0,
      settle_op_id: null,
      external_ref: null,
    };
    insertDeposit(flow.writes, row);
    await emitDeposit(flow, row, "deposit.created");
    await flow.writes.commit();
    wakeClock(c, row.due_at ?? now);
    return c.json(serializeDeposit(row), 201);
  });

  app.get("/v1/deposits", auth("read"), async (c) => {
    const query = parseQuery(
      c,
      z.object({ ...pageQuery, status: z.enum(DEPOSIT_STATUSES).optional(), rail: z.enum(DEPOSIT_RAILS).optional() }),
    );
    const { where, params } = pageFilters(c.get("account").id, query);
    if (query.status) {
      where.push("status = ?");
      params.push(query.status);
    }
    if (query.rail) {
      where.push("rail = ?");
      params.push(query.rail);
    }
    const rows = await c.get("db").all<DepositRow & { rowid: number }>(
      `SELECT rowid, * FROM deposits WHERE ${where.join(" AND ")} ORDER BY rowid DESC LIMIT ?`,
      ...params,
      query.limit + 1,
    );
    return c.json(page(rows, query.limit, serializeDeposit));
  });

  app.get("/v1/deposits/:depositId", auth("read"), async (c) => {
    const row = await c.get("db").first<DepositRow>(
      "SELECT * FROM deposits WHERE id = ? AND account_id = ?",
      c.req.param("depositId"),
      c.get("account").id,
    );
    if (!row) throw notFound("deposit");
    return c.json(serializeDeposit(row));
  });
}

// ------------------------------------------------------------------ quotes

const quoteCreate = z.discriminatedUnion("type", [
  z.object({ type: z.literal("deposit"), rail: z.enum(["pix", "spei"]), sourceAmount: fiatAmount }),
  z.object({
    type: z.literal("payout"),
    recipientId: z.string().min(1),
    sourceAmount: decimalAmount.optional(),
    targetAmount: decimalAmount.optional(),
  }),
]);

function registerQuotes(app: Hono<AppEnv>): void {
  app.post("/v1/quotes", auth("read"), idempotent(false), async (c) => {
    const body = await readBody(c, quoteCreate);
    const now = c.get("now");
    const account = c.get("account");
    let row: QuoteRow;
    if (body.type === "deposit") {
      const price = priceDeposit(body.rail, body.sourceAmount);
      if (price.credited <= 0n) throw business("amount_out_of_range", "The amount is too small to add money.");
      row = {
        id: newId("quo"),
        account_id: account.id,
        type: "deposit",
        rail: body.rail,
        recipient_id: null,
        source_currency: price.currency,
        source_amount: format(price.amount, 2),
        target_currency: "USDC",
        target_amount: formatUsdc(price.credited),
        rate: price.rate ?? "1.00",
        fee: JSON.stringify(price.fee),
        extra: JSON.stringify({ feeUsdc: formatUsdc(price.feeUsdc) }),
        expires_at: now + QUOTE_TTL_MS,
        created_at: now,
        used_at: null,
      };
    } else {
      if ((body.sourceAmount === undefined) === (body.targetAmount === undefined)) {
        throw invalidField("sourceAmount", "invalid_amounts", "Send exactly one of sourceAmount or targetAmount.");
      }
      const recipient = await loadRecipient(c, body.recipientId);
      if (recipient.type === "stellar" && recipient.stellar_address === account.wallet_address) {
        throw ownWalletRefusal();
      }
      const price = pricePayout(recipient.type, body);
      row = payoutQuoteRow(account.id, recipient, price, now);
    }
    await c.get("db").run(
      `INSERT INTO quotes (id, account_id, type, rail, recipient_id, source_currency, source_amount, target_currency,
         target_amount, rate, fee, extra, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.account_id,
      row.type,
      row.rail,
      row.recipient_id,
      row.source_currency,
      row.source_amount,
      row.target_currency,
      row.target_amount,
      row.rate,
      row.fee,
      row.extra,
      row.expires_at,
      row.created_at,
    );
    return c.json(serializeQuote(row), 201);
  });
}

function payoutQuoteRow(accountId: string, recipient: RecipientRow, price: PayoutPrice, now: number): QuoteRow {
  return {
    id: newId("quo"),
    account_id: accountId,
    type: "payout",
    rail: recipient.type,
    recipient_id: recipient.id,
    source_currency: "USDC",
    source_amount: formatUsdc(price.source),
    target_currency: price.currency,
    target_amount: formatAmount(price.target, price.currency),
    rate: price.rate,
    fee: JSON.stringify(price.fee),
    extra: JSON.stringify({ feeUnits: formatUsdc(price.feeUnits) }),
    expires_at: now + QUOTE_TTL_MS,
    created_at: now,
    used_at: null,
  };
}

// -------------------------------------------------------------- recipients

const relationship = z.enum(["self", "person", "business"]).default("person");
const address = z.object({
  line1: z.string().min(2).max(160),
  city: z.string().min(1).max(100),
  state: z.string().min(1).max(100),
  postalCode: z.string().min(2).max(20),
  country: countryCode,
});
const partialAddress = address.partial();
const email = z.email().max(254).optional();
const phone = z.string().regex(/^\+[1-9]\d{6,14}$/u, "Use the E.164 format, like +14155550100.").optional();
const bic = z.string().regex(/^[A-Za-z0-9]{8}([A-Za-z0-9]{3})?$/u, "Use an 8 or 11 character BIC.");
const common = { name: z.string().min(2).max(200), relationship, document: z.string().max(80).optional() };
const usBank = {
  ...common,
  accountNumber: z.string().regex(/^\d{4,17}$/u, "Use 4 to 17 digits."),
  routingNumber: z.string().regex(/^\d{9}$/u, "Use the 9-digit ABA routing number."),
  bankName: z.string().min(2).max(160),
  address,
  email,
  phone,
};

const recipientCreate = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("pix"),
    name: z.string().min(1).max(200),
    relationship,
    document: z.string().max(20).optional(),
    pixKey: z.object({ type: z.enum(["cpf", "cnpj", "email", "phone", "evp"]), key: z.string().min(1).max(100) }).optional(),
    bankAccount: z
      .object({
        bankIspb: z.string().regex(/^\d{8}$/u, "Use the bank's 8-digit ISPB."),
        branch: z.string().regex(/^\d{1,5}$/u, "Use up to 5 digits."),
        accountNumber: z.string().regex(/^\d{1,20}$/u, "Use up to 20 digits."),
        accountType: z.enum(["checking", "savings", "payment", "salary"]),
      })
      .optional(),
  }),
  z.object({
    type: z.literal("spei"),
    ...common,
    clabe: z.string().regex(/^\d{18}$/u, "Use the 18-digit CLABE."),
    bankCode: z.string().regex(/^\d{5}$/u, "Use the 5-digit SPEI code.").optional(),
    bankName: z.string().min(2).max(160).optional(),
  }),
  z.object({ type: z.literal("ach"), ...usBank }),
  z.object({ type: z.literal("wire"), ...usBank }),
  z.object({
    type: z.literal("swift"),
    ...common,
    country: countryCode,
    accountNumber: z.string().regex(/^[A-Za-z0-9-]{4,34}$/u, "Use 4 to 34 letters, digits or dashes."),
    bic,
    intermediaryBic: bic.optional(),
    bankName: z.string().min(2).max(160),
    address,
    bankAddress: address,
    email,
    phone,
  }),
  z.object({
    type: z.literal("sepa"),
    ...common,
    country: countryCode,
    iban: z.string().min(15).max(34),
    bic,
    bankName: z.string().min(2).max(160),
    address: partialAddress.optional(),
  }),
  z.object({
    type: z.literal("ar_transfer"),
    ...common,
    cvu: z.string().regex(/^\d{22}$/u, "Use 22 digits.").optional(),
    cbu: z.string().regex(/^\d{22}$/u, "Use 22 digits.").optional(),
  }),
  z.object({
    type: z.literal("stellar"),
    name: z.string().min(1).max(120),
    relationship,
    address: z.string().regex(/^G[A-Z2-7]{55}$/u, "Use a Stellar account address that starts with G."),
    memo: z.object({ type: z.enum(["text", "id"]), value: z.string().min(1).max(64) }).optional(),
  }),
]);

type RecipientInput = z.infer<typeof recipientCreate>;

/** Checks beyond the shape (check digits, countries) and the stored display. */
async function recipientRow(c: Ctx, input: RecipientInput): Promise<RecipientRow> {
  const base = {
    id: newId("rcp"),
    account_id: c.get("account").id,
    type: input.type,
    name: input.name,
    currency: RECIPIENT_CURRENCY[input.type],
    relationship: input.relationship,
    status: "active",
    own_account_verified: 0,
    details: JSON.stringify(input),
    account_mask: null as string | null,
    bank_name: null as string | null,
    pix_key_type: null as string | null,
    stellar_address: null as string | null,
    stellar_memo: null as string | null,
    created_at: c.get("now"),
    deleted_at: null,
  };
  switch (input.type) {
    case "pix": {
      if (Boolean(input.pixKey) === Boolean(input.bankAccount)) {
        throw invalidField("pixKey", "pix_destination_required", "Send pixKey, or bankAccount with document.");
      }
      if (input.pixKey) {
        const key = normalizePixKey(input.pixKey.type, input.pixKey.key);
        if (!key) throw invalidField("pixKey.key", "invalid_pix_key", `This is not a valid ${input.pixKey.type} Pix key.`);
        const own = input.relationship === "self" && (input.pixKey.type === "cpf" || input.pixKey.type === "cnpj");
        return {
          ...base,
          country: "BR",
          own_account_verified: own ? 1 : 0,
          account_mask: maskPixKey(input.pixKey.type, key),
          pix_key_type: input.pixKey.type,
          details: JSON.stringify({ ...input, pixKey: { type: input.pixKey.type, key } }),
        };
      }
      if (!input.document || !normalizeBrazilianDocument(input.document)) {
        throw invalidField("document", "invalid_document", "Send the holder's CPF or CNPJ with bankAccount.");
      }
      return { ...base, country: "BR", account_mask: maskEnd(input.bankAccount!.accountNumber) };
    }
    case "spei": {
      if (!isValidClabe(input.clabe)) throw invalidField("clabe", "invalid_clabe", "The CLABE check digit does not match.");
      const bank = speiBankForClabe(input.clabe);
      const bankName = input.bankName ?? bank?.bankName;
      const bankCode = input.bankCode ?? bank?.bankCode;
      if (!bankName || !bankCode) {
        throw invalidField("clabe", "unknown_bank", "TroqPay could not find the bank of this CLABE. Send bankCode and bankName.");
      }
      return {
        ...base,
        country: "MX",
        account_mask: maskEnd(input.clabe),
        bank_name: bankName,
        details: JSON.stringify({ ...input, bankCode, bankName }),
      };
    }
    case "ach":
    case "wire":
      if (!isValidUsRoutingNumber(input.routingNumber)) {
        throw invalidField("routingNumber", "invalid_routing_number", "The routing number check digit does not match.");
      }
      return { ...base, country: "US", account_mask: maskEnd(input.accountNumber), bank_name: input.bankName };
    case "swift":
      if (!SWIFT_COUNTRIES.has(input.country)) throw invalidField("country", "country_not_supported", "SWIFT payouts do not reach this country.");
      return { ...base, country: input.country, account_mask: maskEnd(input.accountNumber), bank_name: input.bankName };
    case "sepa":
      if (!SEPA_COUNTRIES.has(input.country)) throw invalidField("country", "country_not_supported", "This country is not in the SEPA area.");
      if (!isValidIban(input.iban)) throw invalidField("iban", "invalid_iban", "The IBAN check digits do not match.");
      if (!isValidBic(input.bic)) throw invalidField("bic", "invalid_bic", "This is not a valid BIC.");
      return {
        ...base,
        country: input.country,
        account_mask: maskEnd(normalizeIban(input.iban)),
        bank_name: input.bankName,
        details: JSON.stringify({ ...input, iban: normalizeIban(input.iban) }),
      };
    case "ar_transfer":
      if (Boolean(input.cvu) === Boolean(input.cbu)) {
        throw invalidField("cvu", "cvu_or_cbu_required", "Send exactly one of cvu or cbu.");
      }
      return { ...base, country: "AR", account_mask: maskEnd((input.cvu ?? input.cbu)!) };
    case "stellar":
      return stellarRecipientRow(c, input, base);
  }
}

async function stellarRecipientRow(
  c: Ctx,
  input: Extract<RecipientInput, { type: "stellar" }>,
  base: Omit<RecipientRow, "country">,
): Promise<RecipientRow> {
  if (!isValidStellarAddress(input.address)) {
    throw invalidField("address", "invalid_address", "This is not a valid Stellar account address.");
  }
  if (input.memo && !isValidMemo(input.memo)) {
    throw invalidField(
      "memo.value",
      "invalid_memo",
      input.memo.type === "id" ? "A memo id is a whole number up to 18446744073709551615, without leading zeros." : "A text memo has up to 28 bytes.",
    );
  }
  if (input.address === c.get("account").wallet_address) throw ownWalletRefusal();
  const db = c.get("db");
  const duplicate = await db.first<{ id: string }>(
    `SELECT id FROM recipients WHERE account_id = ? AND type = 'stellar' AND stellar_address = ?
       AND COALESCE(stellar_memo, '') = ? AND deleted_at IS NULL`,
    c.get("account").id,
    input.address,
    input.memo ? JSON.stringify(input.memo) : "",
  );
  if (duplicate) throw conflict("recipient_exists", `This wallet is already saved as ${duplicate.id}.`);
  const internal = await db.first("SELECT id FROM accounts WHERE wallet_address = ?", input.address);
  if (!internal && stellarMode(c.env) === "testnet") {
    const issuer = await issuerKeypair(c.env);
    const asset = testUsdc(issuer.publicKey());
    let check;
    try {
      check = await checkDestination(c.env, (input2, init) => fetch(input2, init), input.address, asset);
    } catch {
      throw providerUnavailable("Stellar testnet did not answer. Try again later.");
    }
    if (check.status === "not_found") throw business("recipient_account_not_found", "This Stellar account does not exist on testnet.");
    if (check.status === "no_usdc") {
      throw business(
        "recipient_missing_trustline",
        `This wallet cannot hold the test USDC yet. Add a trustline to USDC:${issuer.publicKey()}.`,
      );
    }
    if (check.status === "ready" && check.memoRequired && !input.memo) {
      throw business("recipient_memo_required", "This wallet asks for a memo. Send the memo it gave you.");
    }
  }
  return {
    ...base,
    country: null,
    stellar_address: input.address,
    stellar_memo: input.memo ? JSON.stringify(input.memo) : null,
  };
}

/** The account's own wallet is never a destination, as in production (10/12). */
function ownWalletRefusal() {
  return business("recipient_is_own_wallet", "This wallet belongs to this account. Use a wallet outside this account.");
}

function registerRecipients(app: Hono<AppEnv>): void {
  app.post("/v1/recipients", auth("recipients:write"), idempotent(false), async (c) => {
    const row = await recipientRow(c, await readBody(c, recipientCreate));
    await c.get("db").run(
      `INSERT INTO recipients (id, account_id, type, name, currency, country, relationship, status, own_account_verified,
         details, account_mask, bank_name, pix_key_type, stellar_address, stellar_memo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.account_id,
      row.type,
      row.name,
      row.currency,
      row.country,
      row.relationship,
      row.status,
      row.own_account_verified,
      row.details,
      row.account_mask,
      row.bank_name,
      row.pix_key_type,
      row.stellar_address,
      row.stellar_memo,
      row.created_at,
    );
    return c.json(serializeRecipient(row), 201);
  });

  app.get("/v1/recipients", auth("read"), async (c) => {
    const query = parseQuery(
      c,
      z.object({
        limit: pageQuery.limit,
        cursor: pageQuery.cursor,
        type: z.enum(["pix", "spei", "ach", "wire", "swift", "sepa", "ar_transfer", "stellar"]).optional(),
      }),
    );
    const { where, params } = pageFilters(c.get("account").id, query);
    where.push("deleted_at IS NULL");
    if (query.type) {
      where.push("type = ?");
      params.push(query.type);
    }
    const rows = await c.get("db").all<RecipientRow & { rowid: number }>(
      `SELECT rowid, * FROM recipients WHERE ${where.join(" AND ")} ORDER BY rowid DESC LIMIT ?`,
      ...params,
      query.limit + 1,
    );
    return c.json(page(rows, query.limit, serializeRecipient));
  });

  app.get("/v1/recipients/:recipientId", auth("read"), async (c) => {
    const row = await c.get("db").first<RecipientRow>(
      "SELECT * FROM recipients WHERE id = ? AND account_id = ? AND deleted_at IS NULL",
      c.req.param("recipientId"),
      c.get("account").id,
    );
    if (!row) throw notFound("recipient");
    return c.json(serializeRecipient(row));
  });

  app.delete("/v1/recipients/:recipientId", auth("recipients:write"), async (c) => {
    const result = await c.get("db").run(
      "UPDATE recipients SET deleted_at = ? WHERE id = ? AND account_id = ? AND deleted_at IS NULL",
      c.get("now"),
      c.req.param("recipientId"),
      c.get("account").id,
    );
    if (result.meta.changes === 0) throw notFound("recipient");
    return c.json({ id: c.req.param("recipientId"), deleted: true });
  });
}

// ----------------------------------------------------------------- payouts

const PURPOSES = ["goods", "it_services", "business_services", "other_services", "travel", "loan", "other"] as const;
const PAYOUT_STATUSES = [
  "awaiting_approval",
  "processing",
  "under_review",
  "completed",
  "failed",
  "refunded",
  "cancelled",
  "expired",
] as const;

const payoutCreate = z.object({
  quoteId: z.string().min(1).optional(),
  recipientId: z.string().min(1).optional(),
  sourceAmount: decimalAmount.optional(),
  targetAmount: decimalAmount.optional(),
  purpose: z.enum(PURPOSES).optional(),
  metadata,
});

function counterpartyOf(recipient: RecipientRow) {
  if (recipient.type === "stellar") {
    const memo = recipient.stellar_memo ? (JSON.parse(recipient.stellar_memo) as { value: string }).value : null;
    return { name: recipient.name, stellarAddress: recipient.stellar_address, memo };
  }
  return { name: recipient.name, bankName: recipient.bank_name, accountMask: recipient.account_mask };
}

function registerPayouts(app: Hono<AppEnv>): void {
  app.post("/v1/payouts", auth("payouts:write"), idempotent(true), async (c) => {
    const body = await readBody(c, payoutCreate);
    const now = c.get("now");
    const account = c.get("account");
    const flow = flowOf(c);
    let quote: QuoteRow | null = null;
    let recipientId = body.recipientId;
    if (body.quoteId) {
      quote = await loadQuote(c, body.quoteId);
      if (quote.type !== "payout" || !quote.recipient_id) {
        throw invalidField("quoteId", "quote_mismatch", "This is not a payout quote.");
      }
      if (recipientId && recipientId !== quote.recipient_id) {
        throw invalidField("recipientId", "quote_mismatch", "The quote is for another recipient.");
      }
      recipientId = quote.recipient_id;
    } else if (!recipientId) {
      throw invalidField("recipientId", "required", "Send a quoteId, or a recipientId with an amount.");
    }
    const recipient = await loadRecipient(c, recipientId);
    if (recipient.type === "stellar" && recipient.stellar_address === account.wallet_address) {
      throw ownWalletRefusal();
    }
    const type = recipient.type as RecipientType;
    let price: PayoutPrice;
    if (quote) {
      const fee = JSON.parse(quote.fee) as PayoutPrice["fee"];
      price = {
        currency: quote.target_currency as PayoutPrice["currency"],
        source: toUnits(quote.source_amount),
        target: toUnits(quote.target_amount),
        fee,
        feeUnits: toUnits(fee.total),
        rate: quote.rate,
      };
    } else {
      if ((body.sourceAmount === undefined) === (body.targetAmount === undefined)) {
        throw invalidField("sourceAmount", "invalid_amounts", "Send exactly one of sourceAmount or targetAmount.");
      }
      price = pricePayout(type, body);
    }
    if (type !== "stellar" && recipient.own_account_verified === 0 && !body.purpose) {
      throw business("purpose_required", "A payment to someone else needs a purpose.");
    }
    const balance = await usdcBalance(c.get("db"), account.id);
    if (balance.available < price.source) {
      throw business("insufficient_balance", "The USDC balance is too low for this payout.");
    }
    const scenarioAmount = type === "stellar" ? formatUsdc(price.target) : formatUsdc(price.source);
    const scenario = scenarioFor("payout", scenarioAmount, [recipient.name]);
    const waits = scenario === "approval" || scenario === "expire";
    const delay = simulationDelayMs(c.env);
    const id = newId("po");
    let row: PayoutRow = {
      id,
      account_id: account.id,
      status: waits ? "awaiting_approval" : "processing",
      recipient_id: recipient.id,
      rail: type,
      quote_id: quote?.id ?? null,
      source_amount: formatUsdc(price.source),
      target_amount: formatAmount(price.target, price.currency),
      target_currency: price.currency,
      rate: price.rate,
      fee: JSON.stringify(price.fee),
      purpose: body.purpose ?? null,
      stellar_tx_hash: null,
      failure: null,
      metadata: JSON.stringify(body.metadata ?? {}),
      expires_at: waits ? now + (scenario === "expire" ? delay : APPROVAL_WINDOW_MS) : null,
      created_at: now,
      updated_at: now,
      completed_at: null,
      due_at: null,
      scenario,
      reviewed: 0,
      chain_op_id: null,
      refund_op_id: null,
    };
    if (waits) row = { ...row, due_at: row.expires_at };
    else {
      row = { ...row, due_at: now + delay };
      row.chain_op_id = startPayoutSend(flow, row, recipient, account.wallet_address);
    }
    insertPayout(flow.writes, row);
    addMovementWithFee(flow.writes, {
      accountId: account.id,
      type: "payout",
      direction: "debit",
      amount: price.source - price.feeUnits,
      fee: price.feeUnits,
      status: "pending",
      description: `Payout to ${recipient.name}`,
      counterparty: counterpartyOf(recipient),
      resourceType: "payout",
      resourceId: id,
      now,
    });
    if (quote) flow.writes.add("UPDATE quotes SET used_at = ? WHERE id = ?", now, quote.id);
    await emitPayout(flow, row, "payout.created");
    await emitPayout(flow, row, waits ? "payout.awaiting_approval" : "payout.processing");
    await flow.writes.commit();
    wakeClock(c, waits ? (row.due_at ?? now) : now);
    return c.json(serializePayout(row), 201);
  });

  app.get("/v1/payouts", auth("read"), async (c) => {
    const query = parseQuery(
      c,
      z.object({ ...pageQuery, status: z.enum(PAYOUT_STATUSES).optional(), recipientId: z.string().optional() }),
    );
    const { where, params } = pageFilters(c.get("account").id, query);
    if (query.status) {
      where.push("status = ?");
      params.push(query.status);
    }
    if (query.recipientId) {
      where.push("recipient_id = ?");
      params.push(query.recipientId);
    }
    const rows = await c.get("db").all<PayoutRow & { rowid: number }>(
      `SELECT rowid, * FROM payouts WHERE ${where.join(" AND ")} ORDER BY rowid DESC LIMIT ?`,
      ...params,
      query.limit + 1,
    );
    return c.json(page(rows, query.limit, serializePayout));
  });

  app.get("/v1/payouts/:payoutId", auth("read"), async (c) => {
    const row = await c.get("db").first<PayoutRow>(
      "SELECT * FROM payouts WHERE id = ? AND account_id = ?",
      c.req.param("payoutId"),
      c.get("account").id,
    );
    if (!row) throw notFound("payout");
    return c.json(serializePayout(row));
  });

  app.post("/v1/payouts/:payoutId/cancel", auth("payouts:write"), idempotent(false), async (c) => {
    const row = await c.get("db").first<PayoutRow>(
      "SELECT * FROM payouts WHERE id = ? AND account_id = ?",
      c.req.param("payoutId"),
      c.get("account").id,
    );
    if (!row) throw notFound("payout");
    if (row.status !== "awaiting_approval") {
      throw conflict("payout_not_cancellable", "Only a payout that waits for approval can be cancelled.");
    }
    const flow = flowOf(c);
    const next = await cancelPayout(flow, row);
    await flow.writes.commit();
    return c.json(serializePayout(next));
  });
}

export function registerMoney(app: Hono<AppEnv>): void {
  registerDeposits(app);
  registerQuotes(app);
  registerRecipients(app);
  registerPayouts(app);
}
