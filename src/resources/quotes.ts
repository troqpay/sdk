import type { HttpClient, PostRequestOptions } from "../core/http.js";
import type { Quote, QuoteCreate } from "../types.js";

/** `troqpay.quotes`: the rate, the fee and the amounts, before money moves. */
export class QuotesResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /**
   * Prices a deposit (`type: "deposit"`, by `rail` and `sourceAmount`) or a
   * payout (`type: "payout"`, by `recipientId` and `sourceAmount`, or
   * `targetAmount` for USDC to a Stellar wallet). Valid until `expiresAt`.
   */
  create(params: QuoteCreate, options?: PostRequestOptions): Promise<Quote> {
    return this.#http.request({ method: "POST", path: "/quotes", body: params }, options);
  }
}
