import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  TroqPay,
  TroqPayAPIError,
  TroqPayConfigurationError,
  TroqPayConnectionError,
  TroqPayError,
  TroqPayTimeoutError,
} from "../src/index.js";
import {
  LIVE_KEY,
  TEST_KEY,
  errorResponse,
  hangingFetch,
  jsonResponse,
  outcome,
  scriptedFetch,
} from "./helpers.js";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/** Fake setTimeout and Date only: response bodies still settle on their own. */
function useFakeTimers() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
}

beforeEach(() => {
  // A TROQPAY_BASE_URL in the shell must not change what these tests expect.
  vi.stubEnv("TROQPAY_BASE_URL", "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("configuration", () => {
  it("picks the API from the key prefix", async () => {
    const { fetch, requests } = scriptedFetch(jsonResponse({}), jsonResponse({}));
    const sandbox = new TroqPay({ apiKey: TEST_KEY, fetch });
    const production = new TroqPay({ apiKey: LIVE_KEY, fetch });
    expect([sandbox.baseUrl, sandbox.livemode]).toEqual(["https://sandbox.troqpay.com/v1", false]);
    expect([production.baseUrl, production.livemode]).toEqual(["https://api.troqpay.com/v1", true]);
    await sandbox.account.retrieve();
    await production.account.retrieve();
    expect(requests.map((request) => request.url)).toEqual([
      "https://sandbox.troqpay.com/v1/account",
      "https://api.troqpay.com/v1/account",
    ]);
  });

  it.each([
    ["http://localhost:8787", "http://localhost:8787/v1"],
    ["http://192.168.0.10:8787/", "http://192.168.0.10:8787/v1"],
    ["http://127.0.0.1:8787/v1/", "http://127.0.0.1:8787/v1"],
    ["https://proxy.example.com/troqpay?x=1#y", "https://proxy.example.com/troqpay/v1"],
  ])("takes baseUrl %s, with or without /v1", (baseUrl, expected) => {
    expect(new TroqPay({ apiKey: TEST_KEY, baseUrl }).baseUrl).toBe(expected);
  });

  it("needs https for a live key, except on this machine", () => {
    expect(() => new TroqPay({ apiKey: LIVE_KEY, baseUrl: "http://192.168.0.10:8787" })).toThrow(
      TroqPayConfigurationError,
    );
    expect(new TroqPay({ apiKey: LIVE_KEY, baseUrl: "http://localhost:9000" }).baseUrl).toBe("http://localhost:9000/v1");
    expect(() => new TroqPay({ apiKey: TEST_KEY, baseUrl: "ftp://example.com" })).toThrow(TroqPayConfigurationError);
    expect(() => new TroqPay({ apiKey: TEST_KEY, baseUrl: "not a url" })).toThrow(TroqPayConfigurationError);
    expect(() => new TroqPay({ apiKey: TEST_KEY, baseUrl: "https://user:pass@example.com" })).toThrow(
      TroqPayConfigurationError,
    );
  });

  it("reads TROQPAY_BASE_URL for test keys only, and the option wins", () => {
    vi.stubEnv("TROQPAY_BASE_URL", "http://192.168.0.10:8787");
    expect(new TroqPay({ apiKey: TEST_KEY }).baseUrl).toBe("http://192.168.0.10:8787/v1");
    expect(new TroqPay({ apiKey: TEST_KEY, baseUrl: "http://localhost:1234" }).baseUrl).toBe("http://localhost:1234/v1");
    expect(new TroqPay({ apiKey: LIVE_KEY }).baseUrl).toBe("https://api.troqpay.com/v1");
    vi.stubEnv("TROQPAY_BASE_URL", "");
    expect(new TroqPay({ apiKey: TEST_KEY, baseUrl: "" }).baseUrl).toBe("https://sandbox.troqpay.com/v1");
  });

  it("trims the key and refuses keys it cannot use", () => {
    expect(new TroqPay({ apiKey: `  ${TEST_KEY}\n` }).livemode).toBe(false);
    for (const apiKey of ["", "   ", "sk_test_123", `tpk_test_${"a".repeat(10)} x`]) {
      expect(() => new TroqPay({ apiKey })).toThrow(TroqPayConfigurationError);
    }
    expect(() => new TroqPay({ apiKey: "trq_test_123" })).toThrow(/previous API/u);
    expect(() => new TroqPay(undefined as unknown as { apiKey: string })).toThrow(TroqPayConfigurationError);
  });

  it("checks timeoutMs, maxRetries and fetch", () => {
    for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new TroqPay({ apiKey: TEST_KEY, timeoutMs })).toThrow(TroqPayConfigurationError);
    }
    for (const maxRetries of [-1, 1.5]) {
      expect(() => new TroqPay({ apiKey: TEST_KEY, maxRetries })).toThrow(TroqPayConfigurationError);
    }
    expect(() => new TroqPay({ apiKey: TEST_KEY, fetch: "fetch" as unknown as typeof fetch })).toThrow(
      TroqPayConfigurationError,
    );
  });

  it("refuses a live key in a browser and allows a test key", () => {
    vi.stubGlobal("window", { document: {} });
    expect(() => new TroqPay({ apiKey: LIVE_KEY })).toThrow(/must stay on your server/u);
    expect(new TroqPay({ apiKey: TEST_KEY }).livemode).toBe(false);
  });

  it("treats web workers and React Native like browsers", () => {
    vi.stubGlobal("importScripts", () => undefined);
    expect(() => new TroqPay({ apiKey: LIVE_KEY })).toThrow(TroqPayConfigurationError);
    vi.unstubAllGlobals();
    vi.stubGlobal("navigator", { product: "ReactNative" });
    expect(() => new TroqPay({ apiKey: LIVE_KEY })).toThrow(TroqPayConfigurationError);
    vi.unstubAllGlobals();
    expect(new TroqPay({ apiKey: LIVE_KEY }).livemode).toBe(true);
  });
});

describe("requests", () => {
  it("sends only the headers a browser allows without extra CORS permissions", async () => {
    const { fetch, requests } = scriptedFetch(jsonResponse({}), jsonResponse({ id: "rcp_1" }));
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    await troqpay.account.retrieve();
    await troqpay.recipients.create({ type: "spei", name: "Luis Pérez", clabe: "012180001183597198" });
    expect(requests[0]!.headers).toEqual({ Accept: "application/json", Authorization: `Bearer ${TEST_KEY}` });
    expect(Object.keys(requests[1]!.headers).sort()).toEqual([
      "Accept",
      "Authorization",
      "Content-Type",
      "Idempotency-Key",
    ]);
    expect(requests[1]!.headers["Content-Type"]).toBe("application/json");
    expect(JSON.parse(requests[1]!.body!)).toEqual({ type: "spei", name: "Luis Pérez", clabe: "012180001183597198" });
  });

  it("adds a new Idempotency-Key to every POST, and none to other methods", async () => {
    const { fetch, requests } = scriptedFetch(
      jsonResponse({}),
      jsonResponse({}),
      jsonResponse({}),
      jsonResponse({}),
    );
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    await troqpay.quotes.create({ type: "deposit", rail: "pix", sourceAmount: "500.00" });
    await troqpay.quotes.create({ type: "deposit", rail: "pix", sourceAmount: "500.00" });
    await troqpay.webhookEndpoints.update("we_1", { enabled: false });
    await troqpay.recipients.delete("rcp_1");
    const [first, second] = [requests[0]!.headers["Idempotency-Key"], requests[1]!.headers["Idempotency-Key"]];
    expect(first).toMatch(UUID_V4);
    expect(second).toMatch(UUID_V4);
    expect(first).not.toBe(second);
    expect(requests[2]!.headers["Idempotency-Key"]).toBeUndefined();
    expect(requests[3]!.headers["Idempotency-Key"]).toBeUndefined();
  });

  it("uses the caller's Idempotency-Key and checks it", async () => {
    const { fetch, requests } = scriptedFetch(jsonResponse({}));
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    await troqpay.payouts.create({ recipientId: "rcp_1", sourceAmount: "10.00" }, { idempotencyKey: " order-1001 " });
    expect(requests[0]!.headers["Idempotency-Key"]).toBe("order-1001");
    for (const idempotencyKey of ["", "   ", "x".repeat(201), "pedido-ção"]) {
      await expect(troqpay.payouts.create({ recipientId: "rcp_1" }, { idempotencyKey })).rejects.toBeInstanceOf(
        TroqPayConfigurationError,
      );
    }
    expect(requests).toHaveLength(1);
  });

  it("builds the query string and encodes IDs", async () => {
    const { fetch, requests } = scriptedFetch(jsonResponse({ data: [], nextCursor: null }), jsonResponse({}));
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    await troqpay.deposits.list({ status: "completed", rail: undefined, limit: 5 });
    await troqpay.deposits.retrieve("dep_1/../x");
    expect(requests[0]!.url).toBe("https://sandbox.troqpay.com/v1/deposits?status=completed&limit=5");
    expect(requests[1]!.url).toBe("https://sandbox.troqpay.com/v1/deposits/dep_1%2F..%2Fx");
    await expect(troqpay.deposits.retrieve("")).rejects.toBeInstanceOf(TroqPayConfigurationError);
    await expect(troqpay.payouts.retrieve(" ")).rejects.toBeInstanceOf(TroqPayConfigurationError);
    expect(requests).toHaveLength(2);
  });
});

describe("errors", () => {
  it("maps the error envelope", async () => {
    const { fetch } = scriptedFetch(
      errorResponse(400, {
        type: "validation_error",
        code: "invalid_request",
        message: "The request has invalid fields.",
        details: [{ field: "clabe", code: "invalid_clabe", message: "The CLABE check digit does not match." }],
      }),
      errorResponse(422, {
        type: "business_error",
        code: "amount_out_of_range",
        amountRange: { minAmount: "10.00", maxAmount: "1000.00", currency: "BRL" },
      }),
    );
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    const invalid = await outcome(troqpay.recipients.create({ type: "spei", name: "Luis", clabe: "1" }));
    expect(invalid.error).toBeInstanceOf(TroqPayAPIError);
    expect(invalid.error).toBeInstanceOf(TroqPayError);
    expect(invalid.error).toMatchObject({
      name: "TroqPayAPIError",
      status: 400,
      type: "validation_error",
      code: "invalid_request",
      message: "The request has invalid fields.",
      requestId: "req_from_body",
      details: [{ field: "clabe", code: "invalid_clabe" }],
      retryable: null,
      amountRange: null,
    });
    const range = await outcome(troqpay.deposits.create({ rail: "pix", amount: "1.00" }));
    expect(range.error).toMatchObject({
      status: 422,
      code: "amount_out_of_range",
      amountRange: { minAmount: "10.00", maxAmount: "1000.00", currency: "BRL" },
      details: [],
    });
  });

  it("keeps the Request-Id header and the raw body when the body is not a TroqPay error", async () => {
    const { fetch } = scriptedFetch(
      new Response("<html>Bad gateway</html>", { status: 502, headers: { "request-id": "req_gateway" } }),
    );
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch, maxRetries: 0 });
    const result = await outcome(troqpay.account.retrieve());
    expect(result.error).toMatchObject({
      status: 502,
      type: null,
      code: null,
      requestId: "req_gateway",
      responseBody: "<html>Bad gateway</html>",
      message: "The TroqPay API answered with status 502.",
    });
  });

  it("reports a success body that is not JSON", async () => {
    const { fetch } = scriptedFetch(new Response("not json", { status: 200 }));
    const result = await outcome(new TroqPay({ apiKey: TEST_KEY, fetch }).account.retrieve());
    expect(result.error).toBeInstanceOf(TroqPayError);
    expect(result.error).not.toBeInstanceOf(TroqPayAPIError);
  });

  it("wraps network failures", async () => {
    const failure = new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
    const { fetch } = scriptedFetch(failure);
    const result = await outcome(new TroqPay({ apiKey: TEST_KEY, fetch, maxRetries: 0 }).account.retrieve());
    expect(result.error).toBeInstanceOf(TroqPayConnectionError);
    expect((result.error as Error).message).toContain("ECONNREFUSED");
    expect((result.error as Error).cause).toBe(failure);
  });
});

describe("retries", () => {
  function noJitter() {
    vi.spyOn(Math, "random").mockReturnValue(0);
  }

  it("retries a 5xx and a network error with the same Idempotency-Key", async () => {
    useFakeTimers();
    noJitter();
    const { fetch, requests } = scriptedFetch(
      errorResponse(500, { type: "internal_error", code: "internal_error" }),
      new TypeError("fetch failed"),
      jsonResponse({ id: "dep_1" }, { status: 201 }),
    );
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    const result = outcome(troqpay.deposits.create({ rail: "pix", amount: "500.00" }));
    await vi.runAllTimersAsync();
    expect((await result).value).toEqual({ id: "dep_1" });
    expect(requests).toHaveLength(3);
    const keys = new Set(requests.map((request) => request.headers["Idempotency-Key"]));
    expect(keys.size).toBe(1);
    expect(requests.map((request) => request.body)).toEqual(Array(3).fill(requests[0]!.body));
  });

  it("waits with exponential backoff and stops after two retries", async () => {
    useFakeTimers();
    noJitter();
    const { fetch, requests } = scriptedFetch(
      errorResponse(503, { type: "provider_error", code: "provider_unavailable", retryable: true }),
      errorResponse(503, { type: "provider_error", code: "provider_unavailable", retryable: true }),
      errorResponse(503, { type: "provider_error", code: "provider_unavailable", retryable: true }),
    );
    const result = outcome(new TroqPay({ apiKey: TEST_KEY, fetch }).account.retrieve());
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(249);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(requests).toHaveLength(3);
    expect((await result).error).toMatchObject({ status: 503, code: "provider_unavailable" });
  });

  it("honors Retry-After in seconds on a 429", async () => {
    useFakeTimers();
    const { fetch, requests } = scriptedFetch(
      errorResponse(429, { type: "rate_limit_error", code: "rate_limited" }, { "retry-after": "2" }),
      jsonResponse({ id: "acc_1" }),
    );
    const result = outcome(new TroqPay({ apiKey: TEST_KEY, fetch }).account.retrieve());
    await vi.advanceTimersByTimeAsync(1999);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(2);
    expect((await result).value).toEqual({ id: "acc_1" });
  });

  it("honors Retry-After as an HTTP date", async () => {
    useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
    const { fetch, requests } = scriptedFetch(
      errorResponse(503, { type: "provider_error", code: "provider_unavailable", retryable: true }, {
        "retry-after": "Wed, 09 Dec 2026 12:00:05 GMT",
      }),
      jsonResponse({}),
    );
    const result = outcome(new TroqPay({ apiKey: TEST_KEY, fetch }).balances.list());
    await vi.advanceTimersByTimeAsync(4999);
    expect(requests).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toHaveLength(2);
    expect((await result).error).toBeUndefined();
  });

  it("does not wait for a Retry-After over a minute", async () => {
    const { fetch, requests } = scriptedFetch(
      errorResponse(429, { type: "rate_limit_error", code: "rate_limited" }, { "retry-after": "61" }),
    );
    const result = await outcome(new TroqPay({ apiKey: TEST_KEY, fetch }).account.retrieve());
    expect(result.error).toMatchObject({ status: 429, code: "rate_limited", retryAfter: 61 });
    expect(requests).toHaveLength(1);
  });

  it.each([
    [400, "validation_error", "invalid_request", {}],
    [401, "auth_error", "invalid_api_key", {}],
    [403, "auth_error", "missing_scope", {}],
    [404, "not_found_error", "resource_not_found", {}],
    [409, "conflict_error", "idempotency_key_reused", {}],
    [422, "business_error", "insufficient_balance", {}],
    [501, "business_error", "not_available_yet", {}],
    [503, "provider_error", "provider_unavailable", { retryable: false }],
  ])("does not retry a %i %s", async (status, type, code, extra) => {
    const { fetch, requests } = scriptedFetch(errorResponse(status, { type, code, ...extra }));
    const result = await outcome(new TroqPay({ apiKey: TEST_KEY, fetch }).payouts.create({ recipientId: "rcp_1" }));
    expect(result.error).toMatchObject({ status, code });
    expect(requests).toHaveLength(1);
  });

  it("retries a 409 idempotency_in_progress, whose answer the API replays", async () => {
    useFakeTimers();
    const { fetch, requests } = scriptedFetch(
      errorResponse(409, { type: "conflict_error", code: "idempotency_in_progress" }),
      jsonResponse({ id: "po_1" }, { status: 201, headers: { "idempotent-replayed": "true" } }),
    );
    const result = outcome(new TroqPay({ apiKey: TEST_KEY, fetch }).payouts.create({ recipientId: "rcp_1" }));
    await vi.runAllTimersAsync();
    expect((await result).value).toEqual({ id: "po_1" });
    expect(requests[0]!.headers["Idempotency-Key"]).toBe(requests[1]!.headers["Idempotency-Key"]);
  });

  it("follows maxRetries from the client and from the call", async () => {
    const { fetch, requests } = scriptedFetch(
      errorResponse(500, { type: "internal_error", code: "internal_error" }),
      errorResponse(500, { type: "internal_error", code: "internal_error" }),
    );
    const none = new TroqPay({ apiKey: TEST_KEY, fetch, maxRetries: 0 });
    await expect(none.account.retrieve()).rejects.toMatchObject({ status: 500 });
    const perCall = new TroqPay({ apiKey: TEST_KEY, fetch });
    await expect(perCall.account.retrieve({ maxRetries: 0 })).rejects.toMatchObject({ status: 500 });
    expect(requests).toHaveLength(2);
  });

  it("retries a POST the API does not deduplicate only after a 429", async () => {
    useFakeTimers();
    const { fetch, requests } = scriptedFetch(
      errorResponse(500, { type: "internal_error", code: "internal_error" }),
      new TypeError("fetch failed"),
      errorResponse(429, { type: "rate_limit_error", code: "rate_limited" }, { "retry-after": "1" }),
      jsonResponse({ id: "we_1", secret: "whsec_new" }),
    );
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    expect((await outcome(troqpay.webhookEndpoints.rotateSecret("we_1"))).error).toMatchObject({ status: 500 });
    expect((await outcome(troqpay.webhookEndpoints.rotateSecret("we_1"))).error).toBeInstanceOf(TroqPayConnectionError);
    const rotated = outcome(troqpay.webhookEndpoints.rotateSecret("we_1"));
    await vi.runAllTimersAsync();
    expect((await rotated).value).toEqual({ id: "we_1", secret: "whsec_new" });
    expect(requests).toHaveLength(4);
  });
});

describe("timeouts and cancellation", () => {
  it("times out an attempt, even when fetch ignores the signal", async () => {
    const neverAnswers = vi.fn(() => new Promise<Response>(() => undefined));
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch: neverAnswers, timeoutMs: 20, maxRetries: 0 });
    const result = await outcome(troqpay.account.retrieve());
    expect(result.error).toBeInstanceOf(TroqPayTimeoutError);
    expect(result.error).toBeInstanceOf(TroqPayConnectionError);
    expect(result.error).toMatchObject({ timeoutMs: 20 });
  });

  it("retries after a timeout and aborts the slow attempt", async () => {
    const slow = hangingFetch();
    let calls = 0;
    const fetch = vi.fn((url: string, init: RequestInit) => {
      calls += 1;
      return calls === 1 ? slow.fetch(url, init) : Promise.resolve(jsonResponse({ id: "acc_1" }));
    });
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch, timeoutMs: 20 });
    await expect(troqpay.account.retrieve()).resolves.toEqual({ id: "acc_1" });
    expect(slow.requests[0]!.signal?.aborted).toBe(true);
    expect(calls).toBe(2);
  });

  it("rejects with the abort reason and does not retry", async () => {
    const { fetch, requests } = hangingFetch();
    const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch });
    const controller = new AbortController();
    const result = outcome(troqpay.account.retrieve({ signal: controller.signal }));
    const reason = new Error("user left the page");
    controller.abort(reason);
    expect((await result).error).toBe(reason);
    expect(requests).toHaveLength(1);
    const aborted = await outcome(troqpay.account.retrieve({ signal: AbortSignal.abort() }));
    expect((aborted.error as Error).name).toBe("AbortError");
    expect(requests).toHaveLength(1);
  });

  it("stops waiting between retries when aborted", async () => {
    useFakeTimers();
    const { fetch, requests } = scriptedFetch(
      errorResponse(429, { type: "rate_limit_error", code: "rate_limited" }, { "retry-after": "30" }),
    );
    const controller = new AbortController();
    const result = outcome(new TroqPay({ apiKey: TEST_KEY, fetch }).account.retrieve({ signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort(new Error("stop"));
    expect(((await result).error as Error).message).toBe("stop");
    expect(requests).toHaveLength(1);
  });
});

describe("sandbox accounts", () => {
  it("creates the first account without a key, then uses its key", async () => {
    const created = { account: { id: "acc_1" }, apiKey: TEST_KEY };
    const { fetch, requests } = scriptedFetch(jsonResponse(created, { status: 201 }), jsonResponse({ id: "acc_1" }));
    const result = await TroqPay.createSandboxAccount({ email: "dev@example.com" }, { fetch });
    expect(result.apiKey).toBe(TEST_KEY);
    expect(requests[0]).toMatchObject({ url: "https://sandbox.troqpay.com/v1/sandbox/accounts", method: "POST" });
    expect(requests[0]!.headers.Authorization).toBeUndefined();
    const troqpay = new TroqPay({ apiKey: result.apiKey, fetch });
    await troqpay.account.retrieve();
    expect(requests[1]!.headers.Authorization).toBe(`Bearer ${TEST_KEY}`);
  });

  it("takes a baseUrl or TROQPAY_BASE_URL for a local sandbox", async () => {
    const { fetch, requests } = scriptedFetch(jsonResponse({}, { status: 201 }), jsonResponse({}, { status: 201 }));
    await TroqPay.createSandboxAccount({ email: "dev@example.com" }, { fetch, baseUrl: "http://localhost:8787" });
    vi.stubEnv("TROQPAY_BASE_URL", "http://10.0.0.2:8787");
    await TroqPay.createSandboxAccount({ email: "dev@example.com" }, { fetch });
    expect(requests.map((request) => request.url)).toEqual([
      "http://localhost:8787/v1/sandbox/accounts",
      "http://10.0.0.2:8787/v1/sandbox/accounts",
    ]);
  });

  it("refuses sandbox calls with a live key, before any request", async () => {
    const { fetch, requests } = scriptedFetch();
    const troqpay = new TroqPay({ apiKey: LIVE_KEY, fetch });
    await expect(troqpay.sandbox.approvePayout("po_1")).rejects.toThrow(/only in the sandbox/u);
    await expect(troqpay.sandbox.createAccount({ email: "dev@example.com" })).rejects.toBeInstanceOf(
      TroqPayConfigurationError,
    );
    await expect(
      troqpay.sandbox.createIncomingPayment({ currency: "USD", rail: "ach", amount: "200.00" }),
    ).rejects.toBeInstanceOf(TroqPayConfigurationError);
    expect(requests).toHaveLength(0);
  });
});
