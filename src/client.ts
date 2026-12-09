import { isBrowserLike, keyMode, resolveBaseUrl } from "./core/environment.js";
import {
  checkMaxRetries,
  checkTimeoutMs,
  HttpClient,
  type FetchLike,
  type RequestOptions,
} from "./core/http.js";
import { TroqPayConfigurationError } from "./errors.js";
import { AccountResource, BalancesResource, ReceivingDetailsResource } from "./resources/account.js";
import { DepositsResource } from "./resources/deposits.js";
import { EventsResource } from "./resources/events.js";
import { PayoutsResource } from "./resources/payouts.js";
import { QuotesResource } from "./resources/quotes.js";
import { RecipientsResource } from "./resources/recipients.js";
import { createSandboxAccount, SandboxResource } from "./resources/sandbox.js";
import { StatementsResource, TransactionsResource } from "./resources/transactions.js";
import { WebhookEndpointsResource } from "./resources/webhook-endpoints.js";
import type { SandboxAccountCreate, SandboxAccountCreated } from "./types.js";
import { Webhooks } from "./webhooks.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 2;

export interface TroqPayOptions {
  /** Your API key: tpk_test_... for the sandbox, tpk_live_... for production. */
  apiKey: string;
  /**
   * Another API root, like the offline sandbox at http://localhost:8787 (with
   * or without /v1). Without it, the key picks the API; a test key also reads
   * TROQPAY_BASE_URL from the environment.
   */
  baseUrl?: string;
  /** Milliseconds to wait for each attempt. Default 30000. */
  timeoutMs?: number;
  /** Retries after a network error, a timeout, a 429 or a 5xx. Default 2. */
  maxRetries?: number;
  /** A fetch implementation. Default: the global fetch. */
  fetch?: FetchLike;
}

/** Options for `TroqPay.createSandboxAccount`. */
export interface SandboxAccountOptions extends RequestOptions {
  /** Another sandbox, like the offline one at http://localhost:8787. Default: TROQPAY_BASE_URL, then the sandbox. */
  baseUrl?: string;
  /** A fetch implementation. Default: the global fetch. */
  fetch?: FetchLike;
}

function resolveFetch(fetchOption: FetchLike | undefined): FetchLike {
  if (fetchOption !== undefined) {
    if (typeof fetchOption !== "function") throw new TroqPayConfigurationError("`fetch` must be a function.");
    return fetchOption;
  }
  if (typeof globalThis.fetch !== "function") {
    throw new TroqPayConfigurationError("No fetch found. Use Node.js 20 or later, or pass `fetch` in the options.");
  }
  return (url, init) => globalThis.fetch(url, init);
}

/**
 * The TroqPay API client.
 *
 * ```ts
 * const troqpay = new TroqPay({ apiKey: process.env.TROQPAY_API_KEY! });
 * const { data } = await troqpay.balances.list();
 * ```
 *
 * The key prefix picks the API: tpk_test_ goes to the sandbox on Stellar
 * testnet, tpk_live_ to production. In a browser, only test keys work.
 */
export class TroqPay {
  /** Creates an approved sandbox account without an API key, and returns the account with its first key. */
  static createSandboxAccount(
    params: SandboxAccountCreate,
    options: SandboxAccountOptions = {},
  ): Promise<SandboxAccountCreated> {
    const { baseUrl, fetch, ...requestOptions } = options;
    const http = new HttpClient({
      apiKey: null,
      baseUrl: resolveBaseUrl(baseUrl, "test"),
      timeoutMs: DEFAULT_TIMEOUT_MS,
      maxRetries: DEFAULT_MAX_RETRIES,
      fetch: resolveFetch(fetch),
    });
    return createSandboxAccount(http, params, requestOptions);
  }

  /** The API root this client calls, ending in /v1. */
  readonly baseUrl: string;
  /** True with a live key (production), false with a test key (sandbox). */
  readonly livemode: boolean;

  readonly account: AccountResource;
  readonly balances: BalancesResource;
  readonly transactions: TransactionsResource;
  readonly statements: StatementsResource;
  readonly receivingDetails: ReceivingDetailsResource;
  readonly deposits: DepositsResource;
  readonly quotes: QuotesResource;
  readonly recipients: RecipientsResource;
  readonly payouts: PayoutsResource;
  readonly webhookEndpoints: WebhookEndpointsResource;
  readonly events: EventsResource;
  readonly sandbox: SandboxResource;
  readonly webhooks: Webhooks;

  constructor(options: TroqPayOptions) {
    if (typeof options !== "object" || options === null) {
      throw new TroqPayConfigurationError("Pass the options, like new TroqPay({ apiKey }).");
    }
    const apiKey = typeof options.apiKey === "string" ? options.apiKey.trim() : "";
    if (!apiKey) {
      throw new TroqPayConfigurationError(
        "`apiKey` is required. To get a sandbox key, call TroqPay.createSandboxAccount({ email }).",
      );
    }
    if (!/^[\x21-\x7e]+$/u.test(apiKey)) {
      throw new TroqPayConfigurationError("`apiKey` contains characters an API key does not have.");
    }
    const mode = keyMode(apiKey);
    if (mode === "live" && isBrowserLike()) {
      throw new TroqPayConfigurationError(
        "Live keys (tpk_live_) must stay on your server. In a browser, use a tpk_test_ key.",
      );
    }

    const http = new HttpClient({
      apiKey,
      baseUrl: resolveBaseUrl(options.baseUrl, mode),
      timeoutMs: options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : checkTimeoutMs(options.timeoutMs),
      maxRetries: options.maxRetries === undefined ? DEFAULT_MAX_RETRIES : checkMaxRetries(options.maxRetries),
      fetch: resolveFetch(options.fetch),
    });
    this.baseUrl = http.baseUrl;
    this.livemode = mode === "live";

    this.account = new AccountResource(http);
    this.balances = new BalancesResource(http);
    this.transactions = new TransactionsResource(http);
    this.statements = new StatementsResource(http);
    this.receivingDetails = new ReceivingDetailsResource(http);
    this.deposits = new DepositsResource(http);
    this.quotes = new QuotesResource(http);
    this.recipients = new RecipientsResource(http);
    this.payouts = new PayoutsResource(http);
    this.webhookEndpoints = new WebhookEndpointsResource(http);
    this.events = new EventsResource(http);
    this.sandbox = new SandboxResource(http, mode);
    this.webhooks = new Webhooks();
  }
}
