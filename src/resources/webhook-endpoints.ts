import { pathId, type HttpClient, type PostRequestOptions, type RequestOptions } from "../core/http.js";
import { PagePromise } from "../pagination.js";
import type {
  DeletedObject,
  RotatedWebhookEndpoint,
  WebhookEndpoint,
  WebhookEndpointCreate,
  WebhookEndpointList,
  WebhookEndpointListParams,
  WebhookEndpointUpdate,
  WebhookEndpointWithSecret,
} from "../types.js";

/** `troqpay.webhookEndpoints`: URLs where TroqPay sends signed events. */
export class WebhookEndpointsResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** Adds an endpoint for the events you choose. The response has the signing `secret`, shown only once. */
  create(params: WebhookEndpointCreate, options?: PostRequestOptions): Promise<WebhookEndpointWithSecret> {
    return this.#http.request({ method: "POST", path: "/webhook-endpoints", body: params }, options);
  }

  /** Your endpoints, without their secrets. */
  list(params: WebhookEndpointListParams = {}, options?: RequestOptions): PagePromise<WebhookEndpoint> {
    return new PagePromise((cursor) =>
      this.#http.request<WebhookEndpointList>(
        { method: "GET", path: "/webhook-endpoints", query: cursor ? { ...params, cursor } : params },
        options,
      ),
    );
  }

  /** One endpoint, without its secret. */
  async retrieve(webhookEndpointId: string, options?: RequestOptions): Promise<WebhookEndpoint> {
    return this.#http.request(
      { method: "GET", path: `/webhook-endpoints/${pathId(webhookEndpointId, "webhookEndpointId")}` },
      options,
    );
  }

  /** Changes the URL, the events or the description, or turns the endpoint on or off. */
  async update(webhookEndpointId: string, params: WebhookEndpointUpdate, options?: RequestOptions): Promise<WebhookEndpoint> {
    return this.#http.request(
      { method: "PATCH", path: `/webhook-endpoints/${pathId(webhookEndpointId, "webhookEndpointId")}`, body: params },
      options,
    );
  }

  /** Removes the endpoint. */
  async delete(webhookEndpointId: string, options?: RequestOptions): Promise<DeletedObject> {
    return this.#http.request(
      { method: "DELETE", path: `/webhook-endpoints/${pathId(webhookEndpointId, "webhookEndpointId")}` },
      options,
    );
  }

  /**
   * Creates a new signing secret, shown only once. For 24 hours, deliveries are
   * signed with both the new and the previous secret. Not retried after a
   * network error, since a second rotation would replace the new secret.
   */
  async rotateSecret(webhookEndpointId: string, options?: PostRequestOptions): Promise<RotatedWebhookEndpoint> {
    return this.#http.request(
      {
        method: "POST",
        path: `/webhook-endpoints/${pathId(webhookEndpointId, "webhookEndpointId")}/rotate-secret`,
        notIdempotent: true,
      },
      options,
    );
  }
}
