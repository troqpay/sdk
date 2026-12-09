/** Which API a key talks to, and where the SDK may run with it. */
import { TroqPayConfigurationError } from "../errors.js";

export const SANDBOX_BASE_URL = "https://sandbox.troqpay.com/v1";
export const PRODUCTION_BASE_URL = "https://api.troqpay.com/v1";

/** `test` keys use the sandbox, `live` keys use production. */
export type KeyMode = "test" | "live";

export function keyMode(apiKey: string): KeyMode {
  if (apiKey.startsWith("tpk_test_")) return "test";
  if (apiKey.startsWith("tpk_live_")) return "live";
  if (/^trq_(test|live)_/u.test(apiKey)) {
    throw new TroqPayConfigurationError(
      "This key is for TroqPay's previous API, which is retired. Use a tpk_test_ or tpk_live_ key.",
    );
  }
  throw new TroqPayConfigurationError("`apiKey` must start with tpk_test_ (sandbox) or tpk_live_ (production).");
}

/**
 * True in a web page, a web worker or a React Native app: code that runs on
 * other people's devices, where a live key must never go.
 */
export function isBrowserLike(): boolean {
  const scope = globalThis as {
    window?: { document?: unknown } | null;
    importScripts?: unknown;
    navigator?: { product?: unknown } | null;
  };
  if (typeof scope.window === "object" && scope.window !== null && scope.window.document !== undefined) return true;
  if (typeof scope.importScripts === "function") return true;
  return scope.navigator?.product === "ReactNative";
}

/** TROQPAY_BASE_URL from the environment, where there is one (Node.js and similar). */
function environmentBaseUrl(): string | undefined {
  try {
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
    const value = env?.TROQPAY_BASE_URL?.trim();
    return value ? value : undefined;
  } catch {
    // Some runtimes throw when a program reads the environment without permission.
    return undefined;
  }
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "[::1]" ||
    /^127(\.\d{1,3}){3}$/u.test(hostname)
  );
}

/**
 * The API root to call, ending in /v1. `baseUrl` may leave out /v1, like the
 * offline sandbox at http://localhost:8787. A live key needs https, except on
 * this machine.
 */
export function normalizeBaseUrl(value: string, mode: KeyMode): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TroqPayConfigurationError("`baseUrl` must be a full URL, like http://localhost:8787.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new TroqPayConfigurationError("`baseUrl` must use https or http.");
  }
  if (url.username || url.password) {
    throw new TroqPayConfigurationError("`baseUrl` must not contain a user name or password.");
  }
  if (url.protocol === "http:" && mode === "live" && !isLoopback(url.hostname)) {
    throw new TroqPayConfigurationError("A live key needs an https `baseUrl`.");
  }
  const path = url.pathname.replace(/\/+$/u, "");
  return `${url.origin}${path.endsWith("/v1") ? path : `${path}/v1`}`;
}

/**
 * The `baseUrl` option wins. Without it, a test key also reads TROQPAY_BASE_URL
 * (for a local sandbox); a live key always goes to production.
 */
export function resolveBaseUrl(option: string | undefined, mode: KeyMode): string {
  if (option !== undefined && typeof option !== "string") {
    throw new TroqPayConfigurationError("`baseUrl` must be a string.");
  }
  const explicit = option?.trim();
  if (explicit) return normalizeBaseUrl(explicit, mode);
  if (mode === "test") {
    const fromEnvironment = environmentBaseUrl();
    if (fromEnvironment) return normalizeBaseUrl(fromEnvironment, mode);
    return SANDBOX_BASE_URL;
  }
  return PRODUCTION_BASE_URL;
}
