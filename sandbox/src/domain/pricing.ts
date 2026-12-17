/**
 * Prices of the sandbox: the public fee table (December 2026) and fixed
 * test exchange rates.
 */
import { business } from "../lib/errors";
import {
  format,
  formatUsdc,
  percentLabel,
  percentOf,
  roundDown,
  roundHalfUp,
  roundUp,
  toUnits,
  UNIT,
} from "../lib/money";

export type Currency = "USDC" | "USD" | "EUR" | "BRL" | "MXN" | "ARS";

/**
 * The largest amount one deposit, quote or payout takes, in its own
 * currency. Card networks and most payment APIs stop at eight digits; the
 * sandbox does too, so no amount reaches the chain that Stellar cannot carry.
 */
export const MAX_OPERATION_AMOUNT = "1000000.00";

function checkWithinLimit(units: bigint, currency: Currency): void {
  if (units > toUnits(MAX_OPERATION_AMOUNT)) {
    throw business("amount_out_of_range", `The amount must be at most ${MAX_OPERATION_AMOUNT} ${currency}.`);
  }
}
export type DepositRail = "pix" | "spei" | "ach" | "wire" | "swift" | "sepa" | "stellar";
export type RecipientType = "pix" | "spei" | "ach" | "wire" | "swift" | "sepa" | "ar_transfer" | "stellar";

/** Units of each currency for 1 USDC, as a fraction: 1 USD = 5.50 BRL, 18.00 MXN, 1,200 ARS; 1 EUR = 1.10 USD. */
const RATES: Record<Currency, { num: bigint; den: bigint }> = {
  USDC: { num: 1n, den: 1n },
  USD: { num: 1n, den: 1n },
  BRL: { num: 55n, den: 10n },
  MXN: { num: 18n, den: 1n },
  ARS: { num: 1200n, den: 1n },
  EUR: { num: 10n, den: 11n },
};

export function toLocal(usdcUnits: bigint, currency: Currency): bigint {
  const rate = RATES[currency];
  return (usdcUnits * rate.num) / rate.den;
}

export function toUsdc(localUnits: bigint, currency: Currency): bigint {
  const rate = RATES[currency];
  return (localUnits * rate.den) / rate.num;
}

/** "5.50", "18.00", "0.9090909": units of the currency for 1 USDC. */
export function rateLabel(currency: Currency): string {
  const units = (UNIT * RATES[currency].num) / RATES[currency].den;
  return units % 100_000n === 0n ? format(units, 2) : format(units, 7);
}

type FeeRule = {
  currency: Currency;
  percent: bigint; // hundredths of a percent
  fixedUsd: string;
  minimum?: string; // deposits: smallest amount credited, in the currency
  minimumFee?: string; // payouts: smallest fee, in the currency
};

/** Money in: the fee is deducted from the amount received. */
export const DEPOSIT_FEES: Record<DepositRail, FeeRule> = {
  pix: { currency: "BRL", percent: 149n, fixedUsd: "0" },
  spei: { currency: "MXN", percent: 149n, fixedUsd: "0" },
  ach: { currency: "USD", percent: 149n, fixedUsd: "1", minimum: "10" },
  wire: { currency: "USD", percent: 149n, fixedUsd: "15", minimum: "20" },
  swift: { currency: "USD", percent: 149n, fixedUsd: "25", minimum: "30" },
  sepa: { currency: "EUR", percent: 149n, fixedUsd: "2", minimum: "18" },
  stellar: { currency: "USDC", percent: 0n, fixedUsd: "0" },
};

/** Money out, from the USDC balance. Stellar: 1 USDC added to the amount. */
export const PAYOUT_FEES: Record<RecipientType, FeeRule> = {
  pix: { currency: "BRL", percent: 149n, fixedUsd: "0", minimumFee: "2.99" },
  spei: { currency: "MXN", percent: 149n, fixedUsd: "2" },
  ach: { currency: "USD", percent: 149n, fixedUsd: "0" },
  wire: { currency: "USD", percent: 149n, fixedUsd: "15" },
  swift: { currency: "USD", percent: 149n, fixedUsd: "25" },
  sepa: { currency: "EUR", percent: 149n, fixedUsd: "2" },
  ar_transfer: { currency: "ARS", percent: 169n, fixedUsd: "2" },
  stellar: { currency: "USDC", percent: 0n, fixedUsd: "1" },
};

export type Fee = { percent: string; fixed: string; total: string; currency: Currency };

export type DepositPrice = {
  currency: Currency;
  amount: bigint;
  fee: Fee;
  feeUnits: bigint;
  rate: string | null;
  credited: bigint;
  feeUsdc: bigint;
};

/** What a deposit of `amount` (in the rail's currency) adds to the balance. */
export function priceDeposit(rail: DepositRail, amountText: string): DepositPrice {
  const rule = DEPOSIT_FEES[rail];
  const decimals = rule.currency === "USDC" ? 7 : 2;
  const amount = roundDown(toUnits(amountText), decimals);
  checkWithinLimit(amount, rule.currency);
  if (rule.currency === "USDC") {
    return {
      currency: "USDC",
      amount,
      fee: { percent: "0.00", fixed: "0.00", total: "0.00", currency: "USDC" },
      feeUnits: 0n,
      rate: null,
      credited: amount,
      feeUsdc: 0n,
    };
  }
  const fixed = roundHalfUp(toLocal(toUnits(rule.fixedUsd), rule.currency), 2);
  let total = roundHalfUp(percentOf(amount, rule.percent), 2) + fixed;
  // Below the minimum receipt, the whole amount goes to fees (contract: minimumAmount).
  if (rule.minimum !== undefined && amount < toUnits(rule.minimum)) total = amount;
  if (total > amount) total = amount;
  const credited = roundDown(toUsdc(amount - total, rule.currency), 2);
  return {
    currency: rule.currency,
    amount,
    fee: {
      percent: percentLabel(rule.percent),
      fixed: format(fixed, 2),
      total: format(total, 2),
      currency: rule.currency,
    },
    feeUnits: total,
    rate: rateLabel(rule.currency),
    credited,
    feeUsdc: roundHalfUp(toUsdc(total, rule.currency), 2),
  };
}

export type PayoutPrice = {
  currency: Currency;
  source: bigint;
  target: bigint;
  fee: Fee;
  feeUnits: bigint;
  rate: string;
};

/**
 * A payout. Bank and Pix: `sourceAmount` (USDC that leaves the balance, fee
 * included), rounded down to cents. Stellar: `targetAmount` (USDC the wallet
 * receives), the fee added on top.
 */
export function pricePayout(
  type: RecipientType,
  amounts: { sourceAmount?: string | undefined; targetAmount?: string | undefined },
): PayoutPrice {
  const rule = PAYOUT_FEES[type];
  if (type === "stellar") {
    if (amounts.targetAmount === undefined) {
      throw business("amount_type_not_supported", "USDC sent to a Stellar wallet is quoted by targetAmount.");
    }
    const target = toUnits(amounts.targetAmount);
    if (target <= 0n) throw business("amount_out_of_range", "The amount must be greater than zero.");
    checkWithinLimit(target, "USDC");
    const fee = toUnits(rule.fixedUsd);
    return {
      currency: "USDC",
      source: target + fee,
      target,
      fee: { percent: "0.00", fixed: format(fee, 2), total: format(fee, 2), currency: "USDC" },
      feeUnits: fee,
      rate: "1.00",
    };
  }
  if (amounts.sourceAmount === undefined) {
    throw business("amount_type_not_supported", "Bank and Pix payouts are quoted by sourceAmount.");
  }
  const source = roundDown(toUnits(amounts.sourceAmount), 2);
  checkWithinLimit(source, "USDC");
  const fixed = toUnits(rule.fixedUsd);
  let total = roundHalfUp(percentOf(source, rule.percent), 2) + fixed;
  if (rule.minimumFee !== undefined) {
    const minimum = roundUp(toUsdc(toUnits(rule.minimumFee), rule.currency), 2);
    if (total < minimum) total = minimum;
  }
  if (source <= total) {
    throw business(
      "amount_out_of_range",
      `The amount must be greater than the fee of ${format(total, 2)} USDC.`,
    );
  }
  return {
    currency: rule.currency,
    source,
    target: roundDown(toLocal(source - total, rule.currency), 2),
    fee: {
      percent: percentLabel(rule.percent),
      fixed: format(fixed, 2),
      total: format(total, 2),
      currency: "USDC",
    },
    feeUnits: total,
    rate: rateLabel(rule.currency),
  };
}

export function formatAmount(units: bigint, currency: Currency): string {
  return currency === "USDC" ? formatUsdc(units) : format(units, 2);
}

export const RECIPIENT_CURRENCY: Record<RecipientType, Currency> = {
  pix: "BRL",
  spei: "MXN",
  ach: "USD",
  wire: "USD",
  swift: "USD",
  sepa: "EUR",
  ar_transfer: "ARS",
  stellar: "USDC",
};
