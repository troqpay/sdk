import type { Currency, Deposit, ErrorType, Payout, ValidationIssue } from "./types.js";

/** The base class of every error the SDK throws. */
export class TroqPayError extends Error {
  override name = "TroqPayError";
}

/** The range of amounts a payment method takes, on `amount_out_of_range` errors. */
export type AmountRange = { minAmount: string; maxAmount: string; currency: Currency };

type ErrorEnvelopeFields = {
  type?: unknown;
  code?: unknown;
  message?: unknown;
  requestId?: unknown;
  details?: unknown;
  retryable?: unknown;
  amountRange?: unknown;
};

export type TroqPayAPIErrorInit = {
  status: number;
  /** The `error` object of the body, when the body has one. */
  error: ErrorEnvelopeFields | null;
  /** The Request-Id response header. */
  requestId: string | null;
  /** Seconds from the Retry-After response header. */
  retryAfter: number | null;
  responseBody: unknown;
};

const ERROR_TYPES: ReadonlySet<string> = new Set<ErrorType>([
  "auth_error",
  "validation_error",
  "business_error",
  "not_found_error",
  "conflict_error",
  "provider_error",
  "rate_limit_error",
  "internal_error",
]);

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

function isAmountRange(value: unknown): value is AmountRange {
  if (typeof value !== "object" || value === null) return false;
  const range = value as Record<string, unknown>;
  return typeof range.minAmount === "string" && typeof range.maxAmount === "string" && typeof range.currency === "string";
}

/**
 * The API answered with an error status. Use `type` and `code` in your logic;
 * `message` is for people and can change. Include `requestId` when you
 * contact support.
 */
export class TroqPayAPIError extends TroqPayError {
  override name = "TroqPayAPIError";
  /** The HTTP status. */
  readonly status: number;
  /** The error type, like `validation_error`. Null when the body is not a TroqPay error. */
  readonly type: ErrorType | null;
  /** A stable code, like `insufficient_balance` or `quote_expired`. */
  readonly code: string | null;
  /** The Request-Id of the response. */
  readonly requestId: string | null;
  /** On validation errors, each field with a problem. */
  readonly details: ValidationIssue[];
  /** On provider errors, whether the same request can work later. */
  readonly retryable: boolean | null;
  /** When an amount is outside what the payment method takes, the range it takes. */
  readonly amountRange: AmountRange | null;
  /** On 429 answers, the seconds to wait before you try again (Retry-After). */
  readonly retryAfter: number | null;
  /** The parsed body, or its text when it is not JSON. */
  readonly responseBody: unknown;

  constructor(init: TroqPayAPIErrorInit) {
    const error = init.error ?? {};
    super(text(error.message) ?? `The TroqPay API answered with status ${init.status}.`);
    this.status = init.status;
    this.type = typeof error.type === "string" && ERROR_TYPES.has(error.type) ? (error.type as ErrorType) : null;
    this.code = text(error.code);
    this.requestId = text(error.requestId) ?? init.requestId;
    this.details = Array.isArray(error.details) ? (error.details as ValidationIssue[]) : [];
    this.retryable = typeof error.retryable === "boolean" ? error.retryable : null;
    this.amountRange = isAmountRange(error.amountRange) ? error.amountRange : null;
    this.retryAfter = init.retryAfter;
    this.responseBody = init.responseBody;
  }
}

/** No answer came back: the network failed, or the request timed out. */
export class TroqPayConnectionError extends TroqPayError {
  override name = "TroqPayConnectionError";
}

/** The API did not answer within `timeoutMs`. */
export class TroqPayTimeoutError extends TroqPayConnectionError {
  override name = "TroqPayTimeoutError";
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`The TroqPay API did not answer within ${timeoutMs} ms.`);
    this.timeoutMs = timeoutMs;
  }
}

/** The SDK was set up or called in a way that cannot work, like a missing API key. */
export class TroqPayConfigurationError extends TroqPayError {
  override name = "TroqPayConfigurationError";
}

/** Why a webhook delivery failed verification. */
export type SignatureFailureReason = "malformed_header" | "signature_mismatch" | "timestamp_outside_tolerance";

/** A webhook delivery failed verification. Do not process it; answer with a 400. */
export class TroqPaySignatureError extends TroqPayError {
  override name = "TroqPaySignatureError";
  readonly reason: SignatureFailureReason;

  constructor(reason: SignatureFailureReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

/** `waitFor` ran out of time. `resource` is the deposit or payout as it was last read. */
export class TroqPayWaitTimeoutError extends TroqPayError {
  override name = "TroqPayWaitTimeoutError";
  readonly resource: Deposit | Payout;
  readonly status: string;
  readonly timeoutMs: number;

  constructor(resource: Deposit | Payout, timeoutMs: number, message: string) {
    super(message);
    this.resource = resource;
    this.status = resource.status;
    this.timeoutMs = timeoutMs;
  }
}
