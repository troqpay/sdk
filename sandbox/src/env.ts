/** Bindings and variables of the sandbox Worker (wrangler.jsonc). */
export interface Env {
  DB: D1Database;
  CLOCK: DurableObjectNamespace;
  /** "testnet" (default) or "offline": the chain is simulated, for tests and plan B. */
  STELLAR_MODE?: string;
  /** "manual" in tests: requests never wake the clock; tests run ticks. */
  CLOCK_MODE?: string;
  /** Seconds until a simulated payment completes. */
  SIMULATION_DELAY_SECONDS?: string;
  /** Seconds a payment in review waits before it completes. */
  REVIEW_DELAY_SECONDS?: string;
  RPC_URL?: string;
  FRIENDBOT_URL?: string;
  PUBLIC_BASE_URL?: string;
  /** Wallets that sign one testnet transaction. Sized by the CPU budget. */
  WALLET_BATCH_SIZE?: string;
  /** Ready wallets the clock keeps for new accounts. */
  POOL_TARGET?: string;
  /** Cloudflare rate limiter per API key, best effort; each instance also counts. */
  API_KEY_LIMITER?: RateLimit;
  /** New sandbox accounts across all servers, per hour and per day, and per IP address and hour. */
  SIGNUPS_PER_HOUR?: string;
  SIGNUPS_PER_DAY?: string;
  SIGNUPS_PER_IP_PER_HOUR?: string;
  /** Rows the sandbox may write in a UTC day before it refuses writes (ROWS_WRITTEN_PER_DAY in http.ts). */
  ROWS_WRITTEN_PER_DAY?: string;
  /** Secrets (wrangler secret put). Test values only. */
  ISSUER_SECRET?: string;
  WALLET_KEY?: string;
  ADMIN_TOKEN?: string;
}

export type Mode = "testnet" | "offline";

export function stellarMode(env: Env): Mode {
  return env.STELLAR_MODE === "offline" ? "offline" : "testnet";
}

export function numberVar(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function simulationDelayMs(env: Env): number {
  return numberVar(env.SIMULATION_DELAY_SECONDS, 10) * 1000;
}

export function reviewDelayMs(env: Env): number {
  return numberVar(env.REVIEW_DELAY_SECONDS, 60) * 1000;
}

/** The issuer's home domain: where its stellar.toml is served. */
export function homeDomain(env: Env): string {
  return new URL(env.PUBLIC_BASE_URL ?? "https://sandbox.troqpay.com").host;
}
