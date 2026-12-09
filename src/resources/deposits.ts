import { pathId, type HttpClient, type PostRequestOptions, type RequestOptions } from "../core/http.js";
import { TroqPayWaitTimeoutError } from "../errors.js";
import { PagePromise } from "../pagination.js";
import type {
  Deposit,
  DepositCreate,
  DepositList,
  DepositListParams,
  FinalDeposit,
  FinalDepositStatus,
  PixDeposit,
  PixDepositCreate,
  SpeiDeposit,
  SpeiDepositCreate,
} from "../types.js";
import { poll, type WaitOptions } from "../wait.js";

const FINAL_STATUSES: ReadonlySet<string> = new Set<FinalDepositStatus>(["completed", "failed", "refunded", "expired"]);

/** `troqpay.deposits`: money coming into the account. */
export class DepositsResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /**
   * Starts adding money from a bank account in the account holder's name: reais
   * by Pix (`instructions.pixCode` is the code to pay) or pesos by SPEI
   * (`instructions` has the CLABE and the exact amount).
   */
  create(params: PixDepositCreate, options?: PostRequestOptions): Promise<PixDeposit>;
  create(params: SpeiDepositCreate, options?: PostRequestOptions): Promise<SpeiDeposit>;
  create(params: DepositCreate, options?: PostRequestOptions): Promise<Deposit>;
  create(params: DepositCreate, options?: PostRequestOptions): Promise<Deposit> {
    return this.#http.request({ method: "POST", path: "/deposits", body: params }, options);
  }

  /** All money coming in, newest first, including money that arrives at your receiving details. */
  list(params: DepositListParams = {}, options?: RequestOptions): PagePromise<Deposit> {
    return new PagePromise((cursor) =>
      this.#http.request<DepositList>(
        { method: "GET", path: "/deposits", query: cursor ? { ...params, cursor } : params },
        options,
      ),
    );
  }

  /** One deposit. */
  async retrieve(depositId: string, options?: RequestOptions): Promise<Deposit> {
    return this.#http.request({ method: "GET", path: `/deposits/${pathId(depositId, "depositId")}` }, options);
  }

  /**
   * Reads the deposit until it reaches a final status (`completed`, `failed`,
   * `refunded` or `expired`) and returns it. Check `status`: when it is
   * `completed`, `creditedAmount` is the USDC added to your balance. Throws
   * TroqPayWaitTimeoutError when `timeoutMs` passes first.
   */
  async waitFor(depositId: string, options: WaitOptions = {}): Promise<FinalDeposit> {
    pathId(depositId, "depositId");
    const deposit = await poll(
      (signal) => this.retrieve(depositId, { signal }),
      (status) => FINAL_STATUSES.has(status),
      options,
      (last, timeoutMs) =>
        new TroqPayWaitTimeoutError(last, timeoutMs, `Deposit ${last.id} is still ${last.status} after ${timeoutMs} ms.`),
    );
    return deposit as FinalDeposit;
  }
}
