/**
 * Type-level checks. `npm run lint` type-checks this file, so a change that
 * loosens these types fails there; at run time the checks do nothing.
 */
import { describe, expectTypeOf, it } from "vitest";

import type {
  Fee,
  FinalDeposit,
  FinalPayout,
  PayoutAwaitingApproval,
  PixDeposit,
  SpeiDeposit,
  TroqPay,
  WebhookEvent,
} from "../src/index.js";

describe("types", () => {
  it("narrows a final deposit by status", () => {
    const narrow = (deposit: FinalDeposit) => {
      expectTypeOf(deposit.creditedAmount).toEqualTypeOf<string | null>();
      if (deposit.status === "completed") {
        expectTypeOf(deposit.creditedAmount).toEqualTypeOf<string>();
        expectTypeOf(deposit.fee).toEqualTypeOf<Fee>();
        expectTypeOf(deposit.completedAt).toEqualTypeOf<string>();
      } else {
        expectTypeOf(deposit.status).toEqualTypeOf<"failed" | "refunded" | "expired">();
      }
    };
    expectTypeOf(narrow).toBeFunction();
  });

  it("types the calls by their arguments", () => {
    const calls = (troqpay: TroqPay) => {
      expectTypeOf(troqpay.deposits.create({ rail: "pix", amount: "500.00" })).resolves.toEqualTypeOf<PixDeposit>();
      expectTypeOf(
        troqpay.deposits.create({ rail: "spei", amount: "1000.00", payerClabe: "002180012345678906" }),
      ).resolves.toEqualTypeOf<SpeiDeposit>();
      expectTypeOf(troqpay.deposits.waitFor("dep_1")).resolves.toEqualTypeOf<FinalDeposit>();
      expectTypeOf(troqpay.payouts.waitFor("po_1")).resolves.toEqualTypeOf<FinalPayout | PayoutAwaitingApproval>();
      expectTypeOf(troqpay.payouts.waitFor("po_1", { throughApproval: true })).resolves.toEqualTypeOf<FinalPayout>();
      expectTypeOf(troqpay.webhooks.verify("{}", "t=1,v1=0", "whsec_x")).resolves.toEqualTypeOf<WebhookEvent>();
      expectTypeOf(troqpay.transactions.receipt("txn_1")).resolves.toEqualTypeOf<Uint8Array>();
    };
    expectTypeOf(calls).toBeFunction();
  });

  it("accepts the sandbox account fields the contract leaves optional", () => {
    expectTypeOf<{ email: string }>().toExtend<Parameters<typeof TroqPay.createSandboxAccount>[0]>();
  });
});
