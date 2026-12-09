/** Test helpers: canned responses, a fetch that records requests, and the contract's operations. */
import { readFileSync } from "node:fs";

import { vi } from "vitest";

import type { FetchLike } from "../src/index.js";

/** Fake keys with the right prefixes. They only work against the fetch mocks below. */
export const TEST_KEY = `tpk_test_${"T".repeat(40)}`;
export const LIVE_KEY = `tpk_live_${"L".repeat(40)}`;

export function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", "request-id": "req_from_header", ...init.headers },
  });
}

export function errorResponse(
  status: number,
  error: { type: string; code: string; message?: string; requestId?: string; [field: string]: unknown },
  headers: Record<string, string> = {},
): Response {
  return jsonResponse(
    { error: { message: `${error.code} happened`, requestId: "req_from_body", ...error } },
    { status, headers },
  );
}

export type RecordedRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  signal: AbortSignal | undefined;
};

type Answer = Response | Error | ((request: RecordedRequest) => Response | Promise<Response>);

/**
 * A fetch that answers with `answers` in order (a Response, an Error to throw
 * like a network failure, or a function) and records every request.
 */
export function scriptedFetch(...answers: Answer[]) {
  const requests: RecordedRequest[] = [];
  const fetch = vi.fn<FetchLike>(async (url, init) => {
    const request: RecordedRequest = {
      url,
      method: init.method ?? "GET",
      headers: { ...(init.headers as Record<string, string>) },
      body: typeof init.body === "string" ? init.body : undefined,
      signal: init.signal ?? undefined,
    };
    requests.push(request);
    const answer = answers.shift();
    if (answer === undefined) throw new Error(`Unexpected request: ${request.method} ${url}`);
    if (answer instanceof Error) throw answer;
    return typeof answer === "function" ? answer(request) : answer;
  });
  return { fetch, requests };
}

/** A fetch that never answers, until the request is aborted. */
export function hangingFetch() {
  const requests: RecordedRequest[] = [];
  const fetch = vi.fn<FetchLike>(
    (url, init) =>
      new Promise<Response>((_, reject) => {
        requests.push({ url, method: init.method ?? "GET", headers: {}, body: undefined, signal: init.signal ?? undefined });
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
  );
  return { fetch, requests };
}

/** Attaches handlers at once, so fake timers can run without unhandled rejections. */
export function outcome<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

export type ContractOperation = {
  operationId: string;
  method: string;
  path: string;
  /** x-troqpay-phase: later */
  later: boolean;
  /** Lists the Idempotency-Key header. */
  idempotencyKey: boolean;
};

/**
 * The operations under `paths:` in openapi/openapi.yaml, read line by line.
 * The file keeps a fixed two-space layout, which the tests check by counting
 * operationId lines.
 */
export function contractOperations(): { operations: ContractOperation[]; operationIdLines: number } {
  const text = readFileSync(new URL("../openapi/openapi.yaml", import.meta.url), "utf8");
  const lines = text.split(/\r?\n/u);
  const start = lines.indexOf("paths:");
  const end = lines.findIndex((line, index) => index > start && /^\S/u.test(line));
  const section = lines.slice(start + 1, end);
  const operations: ContractOperation[] = [];
  let path = "";
  let current: ContractOperation | null = null;
  for (const line of section) {
    let match = /^ {2}(\/\S*):$/u.exec(line);
    if (match) {
      path = match[1]!;
      current = null;
      continue;
    }
    match = /^ {4}(get|post|put|patch|delete):$/u.exec(line);
    if (match) {
      current = { operationId: "", method: match[1]!.toUpperCase(), path, later: false, idempotencyKey: false };
      operations.push(current);
      continue;
    }
    if (!current) continue;
    match = /^ {6}operationId: (\w+)$/u.exec(line);
    if (match) current.operationId = match[1]!;
    if (/^ {6}x-troqpay-phase: later$/u.test(line)) current.later = true;
    if (/^ {8}- \$ref: "#\/components\/parameters\/IdempotencyKey(Required)?"$/u.test(line)) current.idempotencyKey = true;
  }
  const operationIdLines = section.filter((line) => /^\s+operationId: /u.test(line)).length;
  return { operations, operationIdLines };
}
