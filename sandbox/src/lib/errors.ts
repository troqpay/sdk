/** The error envelope of the contract. */
export type ErrorType =
  | "auth_error"
  | "validation_error"
  | "business_error"
  | "not_found_error"
  | "conflict_error"
  | "provider_error"
  | "rate_limit_error"
  | "internal_error";

export type ValidationIssue = { field: string; code: string; message: string };

export type ErrorExtra = {
  details?: ValidationIssue[];
  retryable?: boolean;
  amountRange?: { minAmount: string; maxAmount: string; currency: string };
  retryAfterSeconds?: number;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly type: ErrorType,
    readonly code: string,
    message: string,
    readonly extra: ErrorExtra = {},
  ) {
    super(message);
    this.name = "ApiError";
  }

  body(requestId: string) {
    return {
      error: {
        type: this.type,
        code: this.code,
        message: this.message,
        requestId,
        ...(this.extra.details ? { details: this.extra.details } : {}),
        ...(this.extra.retryable !== undefined ? { retryable: this.extra.retryable } : {}),
        ...(this.extra.amountRange ? { amountRange: this.extra.amountRange } : {}),
      },
    };
  }
}

export const invalid = (code: string, message: string, details?: ValidationIssue[]) =>
  new ApiError(400, "validation_error", code, message, details ? { details } : {});

export const invalidField = (field: string, code: string, message: string) =>
  invalid("invalid_request", "The request has invalid fields.", [{ field, code, message }]);

export const unauthorized = (code: string, message: string) =>
  new ApiError(401, "auth_error", code, message);

export const forbidden = (code: string, message: string) =>
  new ApiError(403, "auth_error", code, message);

export const notFound = (what: string) =>
  new ApiError(404, "not_found_error", "resource_not_found", `No ${what} with this ID.`);

export const conflict = (code: string, message: string) =>
  new ApiError(409, "conflict_error", code, message);

export const business = (code: string, message: string, extra: ErrorExtra = {}) =>
  new ApiError(422, "business_error", code, message, extra);

export const notAvailableYet = () =>
  new ApiError(501, "business_error", "not_available_yet", "This operation is not available yet.");

export const rateLimited = (retryAfterSeconds: number) =>
  new ApiError(429, "rate_limit_error", "rate_limited", "Too many requests. Try again later.", {
    retryAfterSeconds,
  });

export const providerUnavailable = (message: string) =>
  new ApiError(503, "provider_error", "provider_unavailable", message, { retryable: true });
