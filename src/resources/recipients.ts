import { pathId, type HttpClient, type PostRequestOptions, type RequestOptions } from "../core/http.js";
import { PagePromise } from "../pagination.js";
import type { DeletedObject, Recipient, RecipientCreate, RecipientList, RecipientListParams } from "../types.js";

/** `troqpay.recipients`: people and companies you pay. */
export class RecipientsResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /**
   * Saves a recipient. The fields depend on `type`: `pix`, `spei`, `ach`,
   * `wire`, `swift`, `sepa`, `ar_transfer` or `stellar`. For SPEI, the CLABE
   * is enough: TroqPay finds the bank from it.
   */
  create(params: RecipientCreate, options?: PostRequestOptions): Promise<Recipient> {
    return this.#http.request({ method: "POST", path: "/recipients", body: params }, options);
  }

  /** Saved recipients, newest first. */
  list(params: RecipientListParams = {}, options?: RequestOptions): PagePromise<Recipient> {
    return new PagePromise((cursor) =>
      this.#http.request<RecipientList>(
        { method: "GET", path: "/recipients", query: cursor ? { ...params, cursor } : params },
        options,
      ),
    );
  }

  /** One recipient. */
  async retrieve(recipientId: string, options?: RequestOptions): Promise<Recipient> {
    return this.#http.request({ method: "GET", path: `/recipients/${pathId(recipientId, "recipientId")}` }, options);
  }

  /** Removes a recipient. Payouts already created keep going. */
  async delete(recipientId: string, options?: RequestOptions): Promise<DeletedObject> {
    return this.#http.request({ method: "DELETE", path: `/recipients/${pathId(recipientId, "recipientId")}` }, options);
  }
}
