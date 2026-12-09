/** Polling for `deposits.waitFor` and `payouts.waitFor`. */
import { checkTimeoutMs } from "./core/http.js";
import { sleep } from "./core/timing.js";
import { TroqPayConfigurationError } from "./errors.js";

/** Options for `waitFor`. */
export interface WaitOptions {
  /** How long to wait, in milliseconds. Default 120000 (2 minutes). */
  timeoutMs?: number;
  /** Time between reads, in milliseconds. Default 1000. */
  intervalMs?: number;
  /** Stops waiting. */
  signal?: AbortSignal;
}

export const DEFAULT_WAIT_TIMEOUT_MS = 120_000;
export const DEFAULT_WAIT_INTERVAL_MS = 1_000;

/**
 * Reads the resource until `done(status)`, then returns it. When `timeoutMs`
 * passes first, throws the error `timeout` builds from the last read.
 */
export async function poll<R extends { status: string }>(
  read: (signal: AbortSignal | undefined) => Promise<R>,
  done: (status: string) => boolean,
  options: WaitOptions,
  timeout: (last: R, timeoutMs: number) => Error,
): Promise<R> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || Number.isNaN(timeoutMs) || timeoutMs < 0) {
    throw new TroqPayConfigurationError("`timeoutMs` must be 0 or more milliseconds.");
  }
  const intervalMs = checkTimeoutMs(options.intervalMs ?? DEFAULT_WAIT_INTERVAL_MS, "intervalMs");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = await read(options.signal);
    if (done(current.status)) return current;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeout(current, timeoutMs);
    await sleep(Math.min(intervalMs, remaining), options.signal);
  }
}
