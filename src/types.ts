/**
 * Public types. They come from src/generated/openapi.ts, which is generated
 * from openapi/openapi.yaml (npm run generate:types), and keep the contract's
 * schema names.
 */
import type { components, operations } from "./generated/openapi.js";

type Schemas = components["schemas"];
type Query<Operation extends keyof operations> = NonNullable<operations[Operation]["parameters"]["query"]>;

// Shared

export type Currency = Schemas["Currency"];
export type Fee = Schemas["Fee"];
export type Money = Schemas["Money"];
export type Metadata = Schemas["Metadata"];
export type Address = Schemas["Address"];
export type DeletedObject = Schemas["DeletedObject"];
export type ErrorBody = Schemas["ErrorBody"];
export type ErrorType = ErrorBody["type"];
export type ValidationIssue = Schemas["ValidationIssue"];

// Account, balances and receiving details

export type Account = Schemas["Account"];
export type AccountCapabilities = Schemas["AccountCapabilities"];
export type Balance = Schemas["Balance"];
export type BalanceList = Schemas["BalanceList"];
export type ReceivingDetail = Schemas["ReceivingDetail"];
export type ReceivingDetailList = Schemas["ReceivingDetailList"];

// Transactions and statements

export type Transaction = Schemas["Transaction"];
export type TransactionType = Schemas["TransactionType"];
export type TransactionList = Schemas["TransactionList"];
export type Counterparty = Schemas["Counterparty"];
export type TransactionListParams = Query<"listTransactions">;
export type StatementParams = Query<"getStatement">;

// Deposits

export type Deposit = Schemas["Deposit"];
export type DepositStatus = Schemas["DepositStatus"];
export type DepositRail = Schemas["DepositRail"];
export type DepositSender = Schemas["DepositSender"];
export type DepositList = Schemas["DepositList"];
export type DepositListParams = Query<"listDeposits">;
export type DepositCreate = Schemas["DepositCreate"];
export type PixDepositCreate = Schemas["PixDepositCreate"];
export type SpeiDepositCreate = Schemas["SpeiDepositCreate"];
export type PixDepositInstructions = Schemas["PixDepositInstructions"];
export type SpeiDepositInstructions = Schemas["SpeiDepositInstructions"];

/** A Pix deposit you created: `instructions` has the Pix code to pay. */
export type PixDeposit = Deposit & { rail: "pix"; currency: "BRL"; instructions: PixDepositInstructions };

/** A SPEI deposit you created: `instructions` has the CLABE and the exact amount to transfer. */
export type SpeiDeposit = Deposit & { rail: "spei"; currency: "MXN"; instructions: SpeiDepositInstructions };

/** Statuses a deposit does not leave. */
export type FinalDepositStatus = Extract<DepositStatus, "completed" | "failed" | "refunded" | "expired">;

/** A completed deposit: the USDC is in the balance, so the credited amount and the fee are known. */
export type CompletedDeposit = Deposit & {
  status: "completed";
  creditedAmount: string;
  fee: Fee;
  completedAt: string;
};

/** What `deposits.waitFor` returns. Check `status` before you use the money. */
export type FinalDeposit = CompletedDeposit | (Deposit & { status: Exclude<FinalDepositStatus, "completed"> });

// Quotes

export type Quote = Schemas["Quote"];
export type QuoteCreate = Schemas["QuoteCreate"];
export type DepositQuoteCreate = Schemas["DepositQuoteCreate"];
export type PayoutQuoteCreate = Schemas["PayoutQuoteCreate"];

// Recipients

export type Recipient = Schemas["Recipient"];
export type RecipientType = Schemas["RecipientType"];
export type RecipientRelationship = Schemas["RecipientRelationship"];
export type RecipientList = Schemas["RecipientList"];
export type RecipientListParams = Query<"listRecipients">;
export type RecipientCreate = Schemas["RecipientCreate"];
export type PixRecipientCreate = Schemas["PixRecipientCreate"];
export type SpeiRecipientCreate = Schemas["SpeiRecipientCreate"];
export type AchRecipientCreate = Schemas["AchRecipientCreate"];
export type WireRecipientCreate = Schemas["WireRecipientCreate"];
export type SwiftRecipientCreate = Schemas["SwiftRecipientCreate"];
export type SepaRecipientCreate = Schemas["SepaRecipientCreate"];
export type ArTransferRecipientCreate = Schemas["ArTransferRecipientCreate"];
export type StellarRecipientCreate = Schemas["StellarRecipientCreate"];
export type PixKeyType = Schemas["PixKeyType"];
export type StellarMemo = Schemas["StellarMemo"];

// Payouts

export type Payout = Schemas["Payout"];
export type PayoutStatus = Schemas["PayoutStatus"];
export type PayoutFailure = Schemas["PayoutFailure"];
export type PayoutList = Schemas["PayoutList"];
export type PayoutListParams = Query<"listPayouts">;
export type PayoutCreate = Schemas["PayoutCreate"];
export type PaymentPurpose = Schemas["PaymentPurpose"];

/** Statuses after which a payout needs nothing more from you. */
export type FinalPayoutStatus = Extract<PayoutStatus, "completed" | "failed" | "refunded" | "cancelled" | "expired">;

/** A payout in a final status. */
export type FinalPayout = Payout & { status: FinalPayoutStatus };

/** A payout that waits until the account owner approves the payment in the TroqPay app (`approvalUrl`). */
export type PayoutAwaitingApproval = Payout & { status: "awaiting_approval" };

// Webhook endpoints and events

export type WebhookEndpoint = Schemas["WebhookEndpoint"];
export type WebhookEndpointWithSecret = Schemas["WebhookEndpointWithSecret"];
export type RotatedWebhookEndpoint = Schemas["RotatedWebhookEndpoint"];
export type WebhookEndpointList = Schemas["WebhookEndpointList"];
export type WebhookEndpointListParams = Query<"listWebhookEndpoints">;
export type WebhookEndpointCreate = Schemas["WebhookEndpointCreate"];
export type WebhookEndpointUpdate = Schemas["WebhookEndpointUpdate"];

/** An event, exactly as webhooks deliver it (the contract's `Event`). */
export type WebhookEvent = Schemas["Event"];
export type EventType = Schemas["EventType"];
export type DepositEvent = Schemas["DepositEvent"];
export type PayoutEvent = Schemas["PayoutEvent"];
export type EventDetail = Schemas["EventDetail"];
export type EventList = Schemas["EventList"];
export type EventListParams = Query<"listEvents">;
export type WebhookDelivery = Schemas["WebhookDelivery"];
export type ResendEventRequest = Schemas["ResendEventRequest"];

// Sandbox

export type SandboxAccountCreate = Schemas["SandboxAccountCreate"];
export type SandboxAccountCreated = Schemas["SandboxAccountCreated"];
export type SandboxIncomingPaymentCreate = Schemas["SandboxIncomingPaymentCreate"];
