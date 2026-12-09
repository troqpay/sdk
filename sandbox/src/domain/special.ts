/**
 * Special values of the sandbox (contract, Sandbox tag): the cents
 * of an amount, or a word in the sender's or the recipient's name, force an
 * outcome.
 */
import { centsOf } from "../lib/money";

export type Scenario = "fail" | "refund" | "expire" | "review" | "approval";

const BY_CENTS: Record<string, Scenario> = {
  "13": "fail",
  "66": "refund",
  "77": "expire",
  "88": "review",
  "99": "approval",
};

const BY_NAME: ReadonlyArray<[RegExp, Scenario]> = [
  [/fail/iu, "fail"],
  [/refund/iu, "refund"],
  [/review/iu, "review"],
];

export function scenarioFor(
  kind: "deposit" | "payout",
  amount: string,
  names: ReadonlyArray<string | null | undefined> = [],
): Scenario | null {
  const byCents = BY_CENTS[centsOf(amount)];
  if (byCents && !(byCents === "approval" && kind === "deposit")) return byCents;
  for (const name of names) {
    if (!name) continue;
    for (const [pattern, scenario] of BY_NAME) if (pattern.test(name)) return scenario;
  }
  return null;
}
