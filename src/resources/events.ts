import { pathId, type HttpClient, type PostRequestOptions, type RequestOptions } from "../core/http.js";
import { PagePromise } from "../pagination.js";
import type { EventDetail, EventList, EventListParams, ResendEventRequest, WebhookEvent } from "../types.js";

/** `troqpay.events`: what happened to your deposits and payouts, with each webhook delivery. */
export class EventsResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** Events, newest first, exactly as webhooks deliver them. */
  list(params: EventListParams = {}, options?: RequestOptions): PagePromise<WebhookEvent> {
    return new PagePromise((cursor) =>
      this.#http.request<EventList>(
        { method: "GET", path: "/events", query: cursor ? { ...params, cursor } : params },
        options,
      ),
    );
  }

  /**
   * One event with its deliveries. Each delivery keeps the exact request
   * TroqPay sent, so you can check its signature with `webhooks.verify` even
   * when your URL is not public.
   */
  async retrieve(eventId: string, options?: RequestOptions): Promise<EventDetail> {
    return this.#http.request({ method: "GET", path: `/events/${pathId(eventId, "eventId")}` }, options);
  }

  /** Delivers the event again now, to one endpoint (`endpointId`) or to every endpoint subscribed to its type. */
  async resend(eventId: string, params?: ResendEventRequest, options?: PostRequestOptions): Promise<EventDetail> {
    return this.#http.request(
      { method: "POST", path: `/events/${pathId(eventId, "eventId")}/resend`, body: params },
      options,
    );
  }
}
