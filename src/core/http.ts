/**
 * Every API call goes through HttpClient.request: headers, timeout, retries
 * and the error envelope of the contract.
 *
 * The SDK only sends Authorization, Accept, Content-Type and Idempotency-Key,
 * so browser pages (which the sandbox allows, with test keys) need no extra
 * CORS permissions.
 */
import {
  TroqPayAPIError,
  TroqPayConfigurationError,
  TroqPayConnectionError,
  TroqPayError,
  TroqPayTimeoutError,
} from "../errors.js";
import { abortReason, randomUuid, sleep } from "./timing.js";

/** The fetch the SDK calls. The global fetch fits, and so does any function with this shape. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Options for one call. */
export interface RequestOptions {
  /** Milliseconds to wait for each attempt. Overrides the client's `timeoutMs`. */
  timeoutMs?: number;
  /** Retries after a network error, a timeout, a 429 or a 5xx. Overrides the client's `maxRetries`. */
  maxRetries?: number;
  /** Cancels the call, including the waits between retries. */
  signal?: AbortSignal;
}

/** Options for a call that creates or changes something (a POST). */
export interface PostRequestOptions extends RequestOptions {
  /**
   * Your own Idempotency-Key, such as your order ID (1 to 200 characters).
   * Without it, the SDK creates one per call and reuses it on every retry, so
   * a retry never repeats the effect.
   */
  idempotencyKey?: string;
}

/** One API operation, as the resources describe it. */
export interface ApiRequest {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** The path under /v1, with IDs already encoded. */
  path: string;
  query?: object;
  body?: unknown;
  /**
   * A POST whose effect the Idempotency-Key does not protect (the contract
   * does not list the header for it). Only a 429, which the API answers
   * before doing anything, is retried.
   */
  notIdempotent?: boolean;
  /** Sent without the API key (creating a sandbox account). */
  anonymous?: boolean;
  /** Read the body as bytes. The value is the media type to accept. */
  binary?: string;
}

export interface HttpConfig {
  apiKey: string | null;
  baseUrl: string;
  timeoutMs: number;
  maxRetries: number;
  fetch: FetchLike;
}

/** A Retry-After longer than this is not waited for: the error goes to the caller. */
const MAX_RETRY_AFTER_MS = 60_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 8_000;
/** The largest delay setTimeout takes. */
const MAX_TIMER_MS = 2_147_483_647;

type Attempt<T> = { ok: true; value: T } | { ok: false; error: TroqPayAPIError | TroqPayConnectionError };

export function checkTimeoutMs(value: unknown, name = "timeoutMs"): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > MAX_TIMER_MS) {
    throw new TroqPayConfigurationError(`\`${name}\` must be a positive number of milliseconds.`);
  }
  return value;
}

export function checkMaxRetries(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new TroqPayConfigurationError("`maxRetries` must be a whole number, 0 or more.");
  }
  return value;
}

/** An ID in a path: a non-empty string, URL-encoded. */
export function pathId(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TroqPayConfigurationError(`\`${name}\` must be a non-empty string.`);
  }
  return encodeURIComponent(value.trim());
}

function idempotencyKey(value: unknown): string {
  if (value === undefined) return randomUuid();
  const key = typeof value === "string" ? value.trim() : "";
  if (!/^[\x20-\x7e]{1,200}$/u.test(key)) {
    throw new TroqPayConfigurationError("`idempotencyKey` must have 1 to 200 printable ASCII characters.");
  }
  return key;
}

function buildUrl(baseUrl: string, path: string, query: object | undefined): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) search.append(key, String(value));
  }
  const queryString = search.toString();
  return `${baseUrl}${path}${queryString ? `?${queryString}` : ""}`;
}

/** Seconds from a Retry-After header: a number of seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/u.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  return Number.isNaN(date) ? null : Math.max(0, (date - now) / 1000);
}

function backoffMs(attempt: number): number {
  const ceiling = Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
  return Math.round(ceiling / 2 + Math.random() * (ceiling / 2));
}

/** Retry-After when the API sent one, else exponential backoff. Null: do not retry. */
function waitMs(retryAfter: number | null, attempt: number): number | null {
  if (retryAfter === null) return backoffMs(attempt);
  const ms = retryAfter * 1000;
  return ms > MAX_RETRY_AFTER_MS ? null : ms;
}

/** How long to wait before the next attempt, or null when the error is final. */
function retryDelayMs(error: TroqPayAPIError | TroqPayConnectionError, request: ApiRequest, attempt: number): number | null {
  const repeatable = request.notIdempotent !== true;
  if (error instanceof TroqPayAPIError) {
    if (error.status === 429) return waitMs(error.retryAfter, attempt);
    // The first request with this Idempotency-Key is still running; its answer will be replayed.
    if (error.status === 409 && error.code === "idempotency_in_progress") return backoffMs(attempt);
    if (error.status >= 500 && error.status !== 501 && error.retryable !== false && repeatable) {
      return waitMs(error.retryAfter, attempt);
    }
    return null;
  }
  return repeatable ? backoffMs(attempt) : null;
}

function parseJson(text: string, status: number): unknown {
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new TroqPayError(`The TroqPay API answered ${status} with a body that is not JSON.`);
  }
}

function apiError(response: Response, text: string): TroqPayAPIError {
  let body: unknown = text;
  try {
    body = text === "" ? null : (JSON.parse(text) as unknown);
  } catch {
    // Not JSON, like an error page from a proxy: keep the text.
  }
  const envelope =
    typeof body === "object" && body !== null && typeof (body as { error?: unknown }).error === "object"
      ? ((body as { error: Record<string, unknown> | null }).error ?? null)
      : null;
  return new TroqPayAPIError({
    status: response.status,
    error: envelope,
    requestId: response.headers.get("request-id"),
    retryAfter: parseRetryAfter(response.headers.get("retry-after")),
    responseBody: body,
  });
}

function causeMessage(cause: unknown): string {
  if (cause instanceof Error) {
    const inner = cause.cause instanceof Error ? ` (${cause.cause.message})` : "";
    return `${cause.message}${inner}`;
  }
  return String(cause);
}

export class HttpClient {
  readonly #config: HttpConfig;

  constructor(config: HttpConfig) {
    this.#config = config;
  }

  get baseUrl(): string {
    return this.#config.baseUrl;
  }

  /** Sends one operation, with retries, and returns its parsed body. */
  async request<T>(request: ApiRequest, options: PostRequestOptions = {}): Promise<T> {
    const timeoutMs = options.timeoutMs === undefined ? this.#config.timeoutMs : checkTimeoutMs(options.timeoutMs);
    const maxRetries = options.maxRetries === undefined ? this.#config.maxRetries : checkMaxRetries(options.maxRetries);
    const url = buildUrl(this.#config.baseUrl, request.path, request.query);
    const headers = this.#headers(request, options);
    const body = request.body === undefined ? undefined : JSON.stringify(request.body);

    for (let attempt = 0; ; attempt += 1) {
      const result = await this.#attempt<T>(url, request, headers, body, timeoutMs, options.signal);
      if (result.ok) return result.value;
      const delay = attempt < maxRetries ? retryDelayMs(result.error, request, attempt) : null;
      if (delay === null) throw result.error;
      await sleep(delay, options.signal);
    }
  }

  #headers(request: ApiRequest, options: PostRequestOptions): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: request.binary ? `${request.binary}, application/json` : "application/json",
    };
    if (!request.anonymous) {
      if (!this.#config.apiKey) throw new TroqPayConfigurationError("This call needs an API key.");
      headers.Authorization = `Bearer ${this.#config.apiKey}`;
    }
    if (request.body !== undefined) headers["Content-Type"] = "application/json";
    // Created once per call, so every retry carries the same key.
    if (request.method === "POST") headers["Idempotency-Key"] = idempotencyKey(options.idempotencyKey);
    return headers;
  }

  async #attempt<T>(
    url: string,
    request: ApiRequest,
    headers: Record<string, string>,
    body: string | undefined,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<Attempt<T>> {
    if (signal?.aborted) throw abortReason(signal);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const forwardAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", forwardAbort, { once: true });
    // Also settles when a custom fetch ignores the signal.
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
    });
    aborted.catch(() => undefined);

    try {
      const response = await Promise.race([
        this.#config.fetch(url, { method: request.method, headers, body, signal: controller.signal }),
        aborted,
      ]);
      if (!response.ok) {
        return { ok: false, error: apiError(response, await Promise.race([response.text(), aborted])) };
      }
      if (request.binary) {
        const bytes = await Promise.race([response.arrayBuffer(), aborted]);
        return { ok: true, value: new Uint8Array(bytes) as T };
      }
      return { ok: true, value: parseJson(await Promise.race([response.text(), aborted]), response.status) as T };
    } catch (cause) {
      if (signal?.aborted) throw abortReason(signal);
      if (timedOut) return { ok: false, error: new TroqPayTimeoutError(timeoutMs) };
      if (cause instanceof TroqPayError) throw cause;
      return {
        ok: false,
        error: new TroqPayConnectionError(`Could not reach the TroqPay API: ${causeMessage(cause)}`, { cause }),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", forwardAbort);
    }
  }
}
