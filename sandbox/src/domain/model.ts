/** Database rows and their contract shapes (openapi/openapi.yaml). */
import { iso, isoOrNull, parseJson } from "../lib/util";
import type { Fee } from "./pricing";

export type AccountRow = {
  id: string;
  email: string;
  type: "business" | "personal";
  name: string;
  country: string;
  status: string;
  wallet_address: string;
  created_at: number;
  first_call_at: number | null;
  last_call_at: number | null;
  first_deposit_completed_at: number | null;
  first_webhook_ok_at: number | null;
};

const RECIPIENT_TYPES = ["pix", "spei", "ach", "wire", "swift", "sepa", "ar_transfer", "stellar"] as const;

export function serializeAccount(row: AccountRow) {
  return {
    id: row.id,
    livemode: false,
    type: row.type,
    name: row.name,
    country: row.country,
    status: row.status,
    capabilities: {
      deposits: ["pix", "spei"],
      receive: ["USDC", "USD", "EUR", "BRL"],
      payouts: [...RECIPIENT_TYPES],
    },
    createdAt: iso(row.created_at),
  };
}

export type QuoteRow = {
  id: string;
  account_id: string;
  type: "deposit" | "payout";
  rail: string;
  recipient_id: string | null;
  source_currency: string;
  source_amount: string;
  target_currency: string;
  target_amount: string;
  rate: string;
  fee: string;
  extra: string;
  expires_at: number;
  created_at: number;
  used_at: number | null;
};

export function serializeQuote(row: QuoteRow) {
  return {
    id: row.id,
    livemode: false,
    type: row.type,
    rail: row.rail,
    recipientId: row.recipient_id,
    sourceCurrency: row.source_currency,
    sourceAmount: row.source_amount,
    targetCurrency: row.target_currency,
    targetAmount: row.target_amount,
    rate: row.rate,
    fee: parseJson<Fee>(row.fee, { percent: "0.00", fixed: "0.00", total: "0.00", currency: "USDC" }),
    expiresAt: iso(row.expires_at),
    createdAt: iso(row.created_at),
  };
}

export type DepositRow = {
  id: string;
  account_id: string;
  status: string;
  rail: string;
  currency: string;
  amount: string;
  fee: string | null;
  rate: string | null;
  credited_amount: string | null;
  fee_usdc: string | null;
  sender: string | null;
  instructions: string | null;
  stellar_tx_hash: string | null;
  quote_id: string | null;
  metadata: string;
  expires_at: number | null;
  created_at: number;
  completed_at: number | null;
  due_at: number | null;
  scenario: string | null;
  reviewed: number;
  settle_op_id: string | null;
  external_ref: string | null;
};

export function serializeDeposit(row: DepositRow) {
  return {
    id: row.id,
    livemode: false,
    status: row.status,
    rail: row.rail,
    currency: row.currency,
    amount: row.amount,
    fee: parseJson<Fee | null>(row.fee, null),
    rate: row.rate,
    creditedAmount: row.credited_amount,
    sender: parseJson<Record<string, string | null> | null>(row.sender, null),
    instructions: parseJson<Record<string, unknown> | null>(row.instructions, null),
    stellarTxHash: row.stellar_tx_hash,
    quoteId: row.quote_id,
    metadata: parseJson<Record<string, string>>(row.metadata, {}),
    expiresAt: isoOrNull(row.expires_at),
    createdAt: iso(row.created_at),
    completedAt: isoOrNull(row.completed_at),
  };
}

export type RecipientRow = {
  id: string;
  account_id: string;
  type: (typeof RECIPIENT_TYPES)[number];
  name: string;
  currency: string;
  country: string | null;
  relationship: string;
  status: string;
  own_account_verified: number;
  details: string;
  account_mask: string | null;
  bank_name: string | null;
  pix_key_type: string | null;
  stellar_address: string | null;
  stellar_memo: string | null;
  created_at: number;
  deleted_at: number | null;
};

export function serializeRecipient(row: RecipientRow) {
  const stellar = row.type === "stellar";
  return {
    id: row.id,
    livemode: false,
    type: row.type,
    name: row.name,
    currency: row.currency,
    country: row.country,
    relationship: row.relationship,
    status: row.status,
    ownAccountVerified: row.own_account_verified === 1,
    account: stellar
      ? null
      : { mask: row.account_mask ?? "", bankName: row.bank_name, pixKeyType: row.pix_key_type },
    stellar: stellar
      ? { address: row.stellar_address ?? "", memo: parseJson<{ type: string; value: string } | null>(row.stellar_memo, null) }
      : null,
    createdAt: iso(row.created_at),
  };
}

export type PayoutRow = {
  id: string;
  account_id: string;
  status: string;
  recipient_id: string;
  rail: string;
  quote_id: string | null;
  source_amount: string;
  target_amount: string;
  target_currency: string;
  rate: string;
  fee: string;
  purpose: string | null;
  stellar_tx_hash: string | null;
  failure: string | null;
  metadata: string;
  expires_at: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  due_at: number | null;
  scenario: string | null;
  reviewed: number;
  chain_op_id: string | null;
  refund_op_id: string | null;
};

export function serializePayout(row: PayoutRow) {
  return {
    id: row.id,
    livemode: false,
    status: row.status,
    recipientId: row.recipient_id,
    rail: row.rail,
    quoteId: row.quote_id,
    sourceAmount: row.source_amount,
    sourceCurrency: "USDC",
    targetAmount: row.target_amount,
    targetCurrency: row.target_currency,
    rate: row.rate,
    fee: parseJson<Fee>(row.fee, { percent: "0.00", fixed: "0.00", total: "0.00", currency: "USDC" }),
    purpose: row.purpose,
    // The sandbox has no approval link.
    approvalUrl: null,
    stellarTxHash: row.stellar_tx_hash,
    failure: parseJson<{ code: string; message: string } | null>(row.failure, null),
    metadata: parseJson<Record<string, string>>(row.metadata, {}),
    expiresAt: isoOrNull(row.expires_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    completedAt: isoOrNull(row.completed_at),
  };
}

export type TransactionRow = {
  id: string;
  account_id: string;
  type: string;
  direction: "credit" | "debit";
  amount: string;
  currency: string;
  status: string;
  description: string;
  counterparty: string | null;
  resource_type: string | null;
  resource_id: string | null;
  fee_of: string | null;
  stellar_tx_hash: string | null;
  receipt_available: number;
  created_at: number;
};

const EMPTY_COUNTERPARTY = { name: null, bankName: null, accountMask: null, stellarAddress: null, memo: null };

export function serializeTransaction(row: TransactionRow) {
  const counterparty = parseJson<Record<string, string | null> | null>(row.counterparty, null);
  return {
    id: row.id,
    livemode: false,
    type: row.type,
    direction: row.direction,
    amount: row.amount,
    currency: row.currency,
    status: row.status,
    description: row.description,
    counterparty: counterparty ? { ...EMPTY_COUNTERPARTY, ...counterparty } : null,
    resource: row.resource_type && row.resource_id ? { type: row.resource_type, id: row.resource_id } : null,
    feeOf: row.fee_of,
    stellarTxHash: row.stellar_tx_hash,
    receiptAvailable: row.receipt_available === 1 && row.status === "completed",
    createdAt: iso(row.created_at),
  };
}

export type WebhookEndpointRow = {
  id: string;
  account_id: string;
  url: string;
  events: string;
  description: string | null;
  enabled: number;
  secret: string;
  previous_secret: string | null;
  previous_secret_expires_at: number | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
};

export function serializeWebhookEndpoint(row: WebhookEndpointRow) {
  return {
    id: row.id,
    livemode: false,
    url: row.url,
    events: parseJson<string[]>(row.events, []),
    description: row.description,
    enabled: row.enabled === 1,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export type EventRow = {
  id: string;
  account_id: string;
  type: string;
  resource_id: string;
  body: string;
  created_at: number;
};

export type DeliveryRow = {
  id: string;
  event_id: string;
  account_id: string;
  endpoint_id: string;
  attempt: number;
  status: "pending" | "succeeded" | "failed";
  response_status: number | null;
  request_headers: string | null;
  request_body: string | null;
  created_at: number;
  next_attempt_at: number | null;
};

export function serializeDelivery(row: DeliveryRow, eventBody: string) {
  return {
    id: row.id,
    endpointId: row.endpoint_id,
    attempt: row.attempt,
    status: row.status,
    responseStatus: row.response_status,
    request: {
      headers: parseJson<Record<string, string>>(row.request_headers, { "content-type": "application/json" }),
      body: row.request_body ?? eventBody,
    },
    createdAt: iso(row.created_at),
    nextAttemptAt: isoOrNull(row.next_attempt_at),
  };
}
