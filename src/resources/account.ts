import type { HttpClient, RequestOptions } from "../core/http.js";
import type { Account, BalanceList, ReceivingDetailList } from "../types.js";

/** `troqpay.account`: the account that owns the API key. */
export class AccountResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** The account, with what its profile allows it to add, receive and send. */
  retrieve(options?: RequestOptions): Promise<Account> {
    return this.#http.request({ method: "GET", path: "/account" }, options);
  }
}

/** `troqpay.balances`: money in the account. */
export class BalancesResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** Every balance, with what is `available` now and what is `pending`. Every account has a USDC balance. */
  list(options?: RequestOptions): Promise<BalanceList> {
    return this.#http.request({ method: "GET", path: "/balances" }, options);
  }
}

/** `troqpay.receivingDetails`: the details others use to pay you. */
export class ReceivingDetailsResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** One entry per currency, with its status, who can pay into it and the details to share. */
  list(options?: RequestOptions): Promise<ReceivingDetailList> {
    return this.#http.request({ method: "GET", path: "/receiving-details" }, options);
  }
}
