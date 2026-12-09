import { pathId, type HttpClient, type PostRequestOptions, type RequestOptions } from "../core/http.js";
import { TroqPayWaitTimeoutError } from "../errors.js";
import { PagePromise } from "../pagination.js";
import type {
  FinalPayout,
  FinalPayoutStatus,
  Payout,
  PayoutAwaitingApproval,
  PayoutCreate,
  PayoutList,
  PayoutListParams,
} from "../types.js";
import { poll, type WaitOptions } from "../wait.js";

const FINAL_STATUSES: ReadonlySet<string> = new Set<FinalPayoutStatus>([
  "completed",
  "failed",
  "refunded",
  "cancelled",
  "expired",
]);

/** Options for `payouts.waitFor`. */
export interface PayoutWaitOptions extends WaitOptions {
  /**
   * Keep waiting while the payout is `awaiting_approval`, until it reaches a
   * final status. In production the payout waits until the account owner
   * approves the payment in the TroqPay app, so set `timeoutMs` to match.
   * Default false: `waitFor` returns as soon as the payout waits for approval.
   */
  throughApproval?: boolean;
}

function timeoutMessage(payout: Payout, timeoutMs: number): string {
  const base = `Payout ${payout.id} is still ${payout.status} after ${timeoutMs} ms.`;
  if (payout.status !== "awaiting_approval") return base;
  return payout.livemode
    ? `${base} The account owner approves the payment in the TroqPay app.`
    : `${base} In the sandbox, approve it with sandbox.approvePayout().`;
}

/** `troqpay.payouts`: payments to bank accounts and USDC sent to Stellar wallets. */
export class PayoutsResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /**
   * Pays a recipient from your USDC balance. Send a `quoteId`, or a
   * `recipientId` with `sourceAmount` (bank and Pix) or `targetAmount` (USDC to
   * a Stellar wallet). A bank or Pix payment to someone else needs a `purpose`.
   *
   * In production the payout starts as `awaiting_approval`: the account owner
   * approves the payment in the TroqPay app. The SDK sends the Idempotency-Key
   * the API requires here; pass your own with `options.idempotencyKey`.
   */
  create(params: PayoutCreate, options?: PostRequestOptions): Promise<Payout> {
    return this.#http.request({ method: "POST", path: "/payouts", body: params }, options);
  }

  /** Payouts, newest first. */
  list(params: PayoutListParams = {}, options?: RequestOptions): PagePromise<Payout> {
    return new PagePromise((cursor) =>
      this.#http.request<PayoutList>(
        { method: "GET", path: "/payouts", query: cursor ? { ...params, cursor } : params },
        options,
      ),
    );
  }

  /** One payout. */
  async retrieve(payoutId: string, options?: RequestOptions): Promise<Payout> {
    return this.#http.request({ method: "GET", path: `/payouts/${pathId(payoutId, "payoutId")}` }, options);
  }

  /** Cancels a payout that still waits for approval. */
  async cancel(payoutId: string, options?: PostRequestOptions): Promise<Payout> {
    return this.#http.request({ method: "POST", path: `/payouts/${pathId(payoutId, "payoutId")}/cancel` }, options);
  }

  /**
   * Reads the payout until it waits for approval (`awaiting_approval`: the
   * account owner approves the payment in the TroqPay app, from `approvalUrl`)
   * or reaches a final status (`completed`, `failed`, `refunded`, `cancelled`
   * or `expired`), and returns it. With `throughApproval: true`, keeps waiting
   * through approval. Throws TroqPayWaitTimeoutError when `timeoutMs` passes
   * first.
   */
  waitFor(
    payoutId: string,
    options?: PayoutWaitOptions & { throughApproval?: false },
  ): Promise<FinalPayout | PayoutAwaitingApproval>;
  waitFor(payoutId: string, options: PayoutWaitOptions & { throughApproval: true }): Promise<FinalPayout>;
  waitFor(payoutId: string, options?: PayoutWaitOptions): Promise<FinalPayout | PayoutAwaitingApproval>;
  async waitFor(payoutId: string, options: PayoutWaitOptions = {}): Promise<FinalPayout | PayoutAwaitingApproval> {
    pathId(payoutId, "payoutId");
    const stopOnApproval = options.throughApproval !== true;
    const payout = await poll(
      (signal) => this.retrieve(payoutId, { signal }),
      (status) => FINAL_STATUSES.has(status) || (stopOnApproval && status === "awaiting_approval"),
      options,
      (last, timeoutMs) => new TroqPayWaitTimeoutError(last, timeoutMs, timeoutMessage(last, timeoutMs)),
    );
    return payout as FinalPayout | PayoutAwaitingApproval;
  }
}
