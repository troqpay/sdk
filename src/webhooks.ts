/**
 * Verifies the TroqPay-Signature header of a webhook delivery, as the
 * contract's Webhooks tag describes: `t=<unix seconds>,v1=<hex>`, where hex is
 * HMAC-SHA256 of "<t>.<raw body>" keyed with the whole endpoint secret. After
 * a secret rotation the header carries two v1 values; one match is enough.
 */
import { TroqPayConfigurationError, TroqPayError, TroqPaySignatureError } from "./errors.js";
import type { WebhookEvent } from "./types.js";

/** The request body exactly as it arrived, before any JSON parsing. */
export type RawBody = string | Uint8Array | ArrayBuffer;

export interface VerifyWebhookOptions {
  /** How far `t` may be from the current time, in seconds. Default 300 (5 minutes). */
  toleranceSeconds?: number;
  /** The time to check `t` against. Default: now. */
  now?: Date;
}

export const DEFAULT_TOLERANCE_SECONDS = 300;

const encoder = new TextEncoder();
const SIGNATURE = /^[0-9a-f]{64}$/u;

type ParsedHeader = { timestamp: number; signatures: Uint8Array[] };

function parseHeader(header: string): ParsedHeader | null {
  let timestamp: number | null = null;
  const signatures: Uint8Array[] = [];
  for (const part of header.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) return null;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t") {
      if (timestamp !== null || !/^\d{1,15}$/u.test(value)) return null;
      timestamp = Number(value);
    } else if (key === "v1" && SIGNATURE.test(value)) {
      signatures.push(fromHex(value));
    }
  }
  return timestamp === null || signatures.length === 0 ? null : { timestamp, signatures };
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

/** Compares every byte, whatever the first difference, so the time taken does not depend on the content. */
function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) difference |= a[index]! ^ b[index]!;
  return difference === 0;
}

function bodyBytes(rawBody: RawBody): Uint8Array {
  if (typeof rawBody === "string") return encoder.encode(rawBody);
  if (rawBody instanceof Uint8Array) return rawBody;
  if (rawBody instanceof ArrayBuffer) return new Uint8Array(rawBody);
  throw new TroqPayConfigurationError(
    "Pass the raw request body (a string or bytes) exactly as it arrived, not a parsed object.",
  );
}

function subtleCrypto(): SubtleCrypto {
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  if (!subtle) {
    throw new TroqPayConfigurationError("Web Crypto (crypto.subtle) is not available. Use Node.js 20 or later.");
  }
  return subtle;
}

/**
 * Checks a webhook delivery and returns its event. Throws
 * TroqPaySignatureError, with a `reason`, when the header is malformed, no
 * `v1` value matches, or `t` is more than 5 minutes away from now.
 *
 * @param rawBody The request body exactly as received.
 * @param header The TroqPay-Signature header.
 * @param secret The endpoint secret, `whsec_...`.
 */
export async function verifyWebhook(
  rawBody: RawBody,
  header: string | readonly string[] | null | undefined,
  secret: string,
  options: VerifyWebhookOptions = {},
): Promise<WebhookEvent> {
  const key = typeof secret === "string" ? secret.trim() : "";
  if (!key.startsWith("whsec_")) {
    throw new TroqPayConfigurationError("Pass the whole endpoint secret, starting with whsec_.");
  }
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (typeof tolerance !== "number" || !Number.isFinite(tolerance) || tolerance < 0) {
    throw new TroqPayConfigurationError("`toleranceSeconds` must be 0 or more.");
  }
  const nowMs = options.now === undefined ? Date.now() : options.now instanceof Date ? options.now.getTime() : Number.NaN;
  if (Number.isNaN(nowMs)) throw new TroqPayConfigurationError("`now` must be a valid Date.");
  const body = bodyBytes(rawBody);
  const headerText = Array.isArray(header) ? header.join(",") : header;
  const parsed = typeof headerText === "string" ? parseHeader(headerText) : null;
  if (!parsed) {
    throw new TroqPaySignatureError(
      "malformed_header",
      "The TroqPay-Signature header is missing or malformed. Expected t=<unix seconds>,v1=<hex>.",
    );
  }

  const prefix = encoder.encode(`${parsed.timestamp}.`);
  const signedPayload = new Uint8Array(prefix.length + body.length);
  signedPayload.set(prefix);
  signedPayload.set(body, prefix.length);
  const subtle = subtleCrypto();
  const hmacKey = await subtle.importKey("raw", encoder.encode(key), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const expected = new Uint8Array(await subtle.sign("HMAC", hmacKey, signedPayload));
  let matched = false;
  for (const signature of parsed.signatures) matched = constantTimeEqual(expected, signature) || matched;
  if (!matched) {
    throw new TroqPaySignatureError(
      "signature_mismatch",
      "No signature matches this body and secret. Use the raw body exactly as received and the secret of this endpoint.",
    );
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > tolerance) {
    throw new TroqPaySignatureError(
      "timestamp_outside_tolerance",
      `The signature time is more than ${tolerance} seconds away from now. Check your clock, or this is an old delivery.`,
    );
  }

  try {
    return JSON.parse(new TextDecoder().decode(body)) as WebhookEvent;
  } catch {
    throw new TroqPayError("The webhook body is not valid JSON.");
  }
}

/** `troqpay.webhooks`: checks the deliveries TroqPay sends to your endpoints. */
export class Webhooks {
  /**
   * Checks the TroqPay-Signature header of a delivery and returns its event.
   * Throws TroqPaySignatureError when the check fails; answer that delivery
   * with a 400 and do not process it.
   */
  verify(
    rawBody: RawBody,
    header: string | readonly string[] | null | undefined,
    secret: string,
    options?: VerifyWebhookOptions,
  ): Promise<WebhookEvent> {
    return verifyWebhook(rawBody, header, secret, options);
  }
}
