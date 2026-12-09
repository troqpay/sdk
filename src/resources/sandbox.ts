import type { KeyMode } from "../core/environment.js";
import { pathId, type HttpClient, type PostRequestOptions, type RequestOptions } from "../core/http.js";
import { TroqPayConfigurationError } from "../errors.js";
import type { Deposit, Payout, SandboxAccountCreate, SandboxAccountCreated, SandboxIncomingPaymentCreate } from "../types.js";

/** Creates an approved sandbox account. Sent without an API key. */
export function createSandboxAccount(
  http: HttpClient,
  params: SandboxAccountCreate,
  options?: PostRequestOptions,
): Promise<SandboxAccountCreated> {
  return http.request(
    // Creates a new account on every call, so only a 429 is retried.
    { method: "POST", path: "/sandbox/accounts", body: params, anonymous: true, notIdempotent: true },
    options,
  );
}

/** `troqpay.sandbox`: operations that exist only in the sandbox, with a tpk_test_ key. */
export class SandboxResource {
  readonly #http: HttpClient;
  readonly #mode: KeyMode;

  constructor(http: HttpClient, mode: KeyMode) {
    this.#http = http;
    this.#mode = mode;
  }

  #sandboxOnly(): void {
    if (this.#mode === "live") {
      throw new TroqPayConfigurationError("sandbox.* calls exist only in the sandbox. Use a tpk_test_ key.");
    }
  }

  /**
   * Creates another approved test account and its API key, with every scope.
   * The key is shown only once. To create your first account, when you have no
   * key yet, use `TroqPay.createSandboxAccount`.
   */
  async createAccount(params: SandboxAccountCreate, options?: PostRequestOptions): Promise<SandboxAccountCreated> {
    this.#sandboxOnly();
    return createSandboxAccount(this.#http, params, options);
  }

  /**
   * Simulates money arriving at your receiving details: USD by `ach`, `wire`
   * or `swift`, EUR by `sepa`, BRL by `pix` or USDC by `stellar`. Returns the
   * deposit, which completes in about 10 seconds.
   */
  async createIncomingPayment(params: SandboxIncomingPaymentCreate, options?: PostRequestOptions): Promise<Deposit> {
    this.#sandboxOnly();
    return this.#http.request({ method: "POST", path: "/sandbox/incoming-payments", body: params }, options);
  }

  /**
   * Approves a payout in `awaiting_approval`, which in the sandbox only happens
   * for amounts ending in .99. In production, the account owner approves the
   * payment in the TroqPay app instead.
   */
  async approvePayout(payoutId: string, options?: RequestOptions): Promise<Payout> {
    this.#sandboxOnly();
    return this.#http.request(
      // A second approval answers 409, so only a 429 is retried.
      { method: "POST", path: `/sandbox/payouts/${pathId(payoutId, "payoutId")}/approve`, notIdempotent: true },
      options,
    );
  }
}
