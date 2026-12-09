/**
 * Decimal money as bigint "units" of 10^-7 (the USDC precision on Stellar).
 * Amount strings in the API are validated before they get here.
 */

export const UNIT = 10_000_000n;

export function toUnits(value: string): bigint {
  const [whole = "0", fraction = ""] = value.split(".");
  return BigInt(whole) * UNIT + BigInt(fraction.padEnd(7, "0").slice(0, 7));
}

function step(decimals: number): bigint {
  return 10n ** BigInt(7 - decimals);
}

export function roundDown(units: bigint, decimals: number): bigint {
  const size = step(decimals);
  return (units / size) * size;
}

export function roundHalfUp(units: bigint, decimals: number): bigint {
  const size = step(decimals);
  return ((units + size / 2n) / size) * size;
}

export function roundUp(units: bigint, decimals: number): bigint {
  const size = step(decimals);
  return ((units + size - 1n) / size) * size;
}

/** A fixed number of decimals, rounding down. */
export function format(units: bigint, decimals = 2): string {
  const digits = (units / step(decimals)).toString().padStart(decimals + 1, "0");
  return decimals === 0 ? digits : `${digits.slice(0, -decimals)}.${digits.slice(-decimals)}`;
}

/** USDC: 2 decimals, or up to 7 when the amount has more precision. */
export function formatUsdc(units: bigint): string {
  if (units % step(2) === 0n) return format(units, 2);
  return format(units, 7).replace(/0+$/u, "");
}

/** Percent in hundredths (1.49% is 149), not rounded. */
export function percentOf(units: bigint, hundredthsOfPercent: bigint): bigint {
  return (units * hundredthsOfPercent) / 10_000n;
}

export function percentLabel(hundredthsOfPercent: bigint): string {
  return format(hundredthsOfPercent * (UNIT / 100n), 2);
}

export function sum(values: readonly bigint[]): bigint {
  return values.reduce((total, value) => total + value, 0n);
}

/** The cents of an amount as the client wrote it (".13" from "250.13"). */
export function centsOf(value: string): string {
  return format(toUnits(value), 2).slice(-2);
}
