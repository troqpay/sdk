/** Abortable waits and random IDs, with the APIs every runtime has. */
import { TroqPayConfigurationError } from "../errors.js";

/** What an aborted operation throws: the signal's reason, like fetch does. */
export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("This operation was aborted.", "AbortError");
}

/** Waits `ms` milliseconds, or rejects with the abort reason when `signal` aborts first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * A random UUID (version 4). Uses getRandomValues, which also works on pages
 * served over plain http, where crypto.randomUUID does not exist.
 */
export function randomUuid(): string {
  const random = (globalThis as { crypto?: Crypto }).crypto;
  if (!random || typeof random.getRandomValues !== "function") {
    throw new TroqPayConfigurationError("This runtime has no crypto.getRandomValues. Use Node.js 20 or later.");
  }
  const bytes = random.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
