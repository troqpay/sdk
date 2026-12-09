/**
 * Test helpers: call the Worker like a client, check every response against
 * openapi/openapi.yaml, and run clock cycles at a chosen time.
 */
import { Validator, type Schema } from "@cfworker/json-schema";
import { env, SELF } from "cloudflare:test";
import { expect } from "vitest";

import type { Env } from "../src/env";
import { runTick, type TickResult } from "../src/jobs";
import contractDocument from "./generated/openapi.json";

type Json = Record<string, unknown>;
type Operation = { path: string; method: string; operation: Json };

const document = contractDocument as unknown as Json & { paths: Record<string, Record<string, Json>>; components: Json };

/** OpenAPI annotations a JSON Schema validator should not walk into. */
const ANNOTATIONS = new Set(["example", "examples", "discriminator"]);

/** JSON Schema root: component schemas as $defs, refs rewritten, annotations dropped. */
function rewriteRefs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(rewriteRefs);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !ANNOTATIONS.has(key) && !key.startsWith("x-"))
        .map(([key, item]) => [
        key,
        key === "$ref" && typeof item === "string" ? item.replace("#/components/schemas/", "#/$defs/") : rewriteRefs(item),
      ]),
    );
  }
  return value;
}

const defs = rewriteRefs((document.components as Json).schemas) as Json;

export const operations: Map<string, Operation> = new Map();
for (const [path, item] of Object.entries(document.paths)) {
  for (const [method, operation] of Object.entries(item)) {
    if (typeof operation === "object" && operation && "operationId" in operation) {
      operations.set(operation.operationId as string, { path, method, operation });
    }
  }
}

function resolveResponse(response: Json): Json {
  const ref = response.$ref;
  if (typeof ref === "string") {
    const name = ref.replace("#/components/responses/", "");
    return ((document.components as Json).responses as Json)[name] as Json;
  }
  return response;
}

const validators = new Map<string, Validator>();

function validatorFor(key: string, schema: unknown): Validator {
  let validator = validators.get(key);
  if (!validator) {
    validator = new Validator({ $defs: defs, ...(rewriteRefs(schema) as object) } as Schema, "2020-12", false);
    validators.set(key, validator);
  }
  return validator;
}

export type ApiResponse = { status: number; headers: Headers; body: unknown; bytes: Uint8Array; text: string };

/**
 * Checks a response against the contract of `operationId`: the status is
 * declared, Request-Id is set, the content type is declared and the JSON body
 * matches the schema.
 */
export function expectContract(operationId: string, response: ApiResponse): void {
  const found = operations.get(operationId);
  expect(found, `operation ${operationId} in openapi.yaml`).toBeDefined();
  const responses = found!.operation.responses as Record<string, Json>;
  const declared = responses[String(response.status)];
  expect(declared, `${operationId} declares status ${response.status} (body: ${response.text.slice(0, 300)})`).toBeDefined();
  expect(response.headers.get("request-id")).toMatch(/^req_[0-9a-f]{16}$/u);
  const resolved = resolveResponse(declared!);
  const content = resolved.content as Record<string, Json> | undefined;
  if (!content) return;
  const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim();
  expect(Object.keys(content), `${operationId} ${response.status} content type`).toContain(type);
  if (type !== "application/json") return;
  const result = validatorFor(`${operationId}:${response.status}`, content[type]!.schema).validate(response.body);
  expect(
    result.valid,
    `${operationId} ${response.status} body does not match the contract:\n${JSON.stringify(result.errors.slice(0, 6), null, 2)}\n${response.text.slice(0, 800)}`,
  ).toBe(true);
}

/** Validates any object against a component schema (for webhook bodies). */
export function expectSchema(schemaName: string, value: unknown): void {
  const result = validatorFor(`schema:${schemaName}`, { $ref: `#/components/schemas/${schemaName}` }).validate(value);
  expect(result.valid, `${schemaName}: ${JSON.stringify(result.errors.slice(0, 6), null, 2)}`).toBe(true);
}

export async function call(
  method: string,
  path: string,
  options: { key?: string | null; body?: unknown; headers?: Record<string, string>; raw?: string } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.key) headers.authorization = `Bearer ${options.key}`;
  let body: string | undefined;
  if (options.raw !== undefined) body = options.raw;
  else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers["content-type"] = "application/json";
  }
  const response = await SELF.fetch(`https://sandbox.troqpay.com/v1${path}`, { method, headers, body });
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  let parsed: unknown = null;
  if ((response.headers.get("content-type") ?? "").includes("application/json")) parsed = JSON.parse(text);
  return { status: response.status, headers: response.headers, body: parsed, bytes, text };
}

/** Calls an operation and checks the response against its contract. */
export async function op(
  operationId: string,
  path: string,
  options: Parameters<typeof call>[2] = {},
): Promise<ApiResponse & { json: Json }> {
  const found = operations.get(operationId);
  if (!found) throw new Error(`Unknown operation ${operationId}`);
  const response = await call(found.method.toUpperCase(), path, options);
  expectContract(operationId, response);
  return { ...response, json: (response.body ?? {}) as Json };
}

let emailCounter = 0;

export async function newAccount(input: { type?: "business" | "personal"; name?: string } = {}) {
  emailCounter += 1;
  const response = await op("createSandboxAccount", "/sandbox/accounts", {
    body: { email: `dev${emailCounter}-${crypto.randomUUID()}@example.com`, type: input.type ?? "business", name: input.name ?? "Acme Ltda", country: "BR" },
    headers: { "cf-connecting-ip": `198.51.100.${emailCounter % 250}` },
  });
  expect(response.status).toBe(201);
  const account = response.json.account as Json;
  return { key: response.json.apiKey as string, id: account.id as string, account };
}

export type Delivery = { url: string; headers: Record<string, string>; body: string };

/** Webhook receiver for clock cycles: URLs with "fail" answer 500, others 200. */
export function webhookSink() {
  const received: Delivery[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    received.push({ url, headers, body: String(init?.body ?? "") });
    return new Response("ok", { status: url.includes("fail") ? 500 : 200 });
  }) as typeof fetch;
  return { received, fetch: fetchFn };
}

const noNetwork = (async () => {
  throw new Error("No network in tests");
}) as typeof fetch;

/** Runs one clock cycle `afterMs` from now. */
export async function tick(afterMs = 0, fetchFn: typeof fetch = noNetwork): Promise<TickResult> {
  return runTick(env as unknown as Env, Date.now() + afterMs, { fetch: fetchFn });
}

/**
 * Runs cycles further and further ahead, so simulated payments finish,
 * including a review (a minute) and a refund after completion.
 */
export async function settle(afterMs = 11_000, fetchFn: typeof fetch = noNetwork): Promise<void> {
  for (const multiple of [1, 2, 3, 4, 6, 8, 10, 12, 14]) await tick(afterMs * multiple, fetchFn);
}

export async function fundAccount(key: string, amountBrl = "500.00"): Promise<string> {
  const deposit = await op("createDeposit", "/deposits", { key, body: { rail: "pix", amount: amountBrl } });
  expect(deposit.status).toBe(201);
  await settle();
  return deposit.json.id as string;
}
