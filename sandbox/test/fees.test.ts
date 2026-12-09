/**
 * Fees equal the public fee table (December 2026), with the
 * sandbox's fixed rates: 1 USD = 5.50 BRL, 18.00 MXN or 1,200 ARS; 1 EUR = 1.10 USD.
 */
import { describe, expect, it } from "vitest";

import { DEPOSIT_FEES, PAYOUT_FEES, priceDeposit, pricePayout } from "../src/domain/pricing";
import { newAccount, op, settle } from "./helpers";
import contractDocument from "./generated/openapi.json";

type Json = Record<string, unknown>;

describe("fee table, as data", () => {
  it("money in", () => {
    expect(DEPOSIT_FEES).toEqual({
      pix: { currency: "BRL", percent: 149n, fixedUsd: "0" },
      spei: { currency: "MXN", percent: 149n, fixedUsd: "0" },
      ach: { currency: "USD", percent: 149n, fixedUsd: "1", minimum: "10" },
      wire: { currency: "USD", percent: 149n, fixedUsd: "15", minimum: "20" },
      swift: { currency: "USD", percent: 149n, fixedUsd: "25", minimum: "30" },
      sepa: { currency: "EUR", percent: 149n, fixedUsd: "2", minimum: "18" },
      stellar: { currency: "USDC", percent: 0n, fixedUsd: "0" },
    });
  });

  it("money out", () => {
    expect(PAYOUT_FEES).toEqual({
      pix: { currency: "BRL", percent: 149n, fixedUsd: "0", minimumFee: "2.99" },
      spei: { currency: "MXN", percent: 149n, fixedUsd: "2" },
      ach: { currency: "USD", percent: 149n, fixedUsd: "0" },
      wire: { currency: "USD", percent: 149n, fixedUsd: "15" },
      swift: { currency: "USD", percent: 149n, fixedUsd: "25" },
      sepa: { currency: "EUR", percent: 149n, fixedUsd: "2" },
      ar_transfer: { currency: "ARS", percent: 169n, fixedUsd: "2" },
      stellar: { currency: "USDC", percent: 0n, fixedUsd: "1" },
    });
  });
});

describe("fee table, priced", () => {
  it.each([
    ["pix", "1000.00", { percent: "1.49", fixed: "0.00", total: "14.90", currency: "BRL" }, "179.10"],
    ["spei", "1000.00", { percent: "1.49", fixed: "0.00", total: "14.90", currency: "MXN" }, "54.72"],
    ["ach", "200.00", { percent: "1.49", fixed: "1.00", total: "3.98", currency: "USD" }, "196.02"],
    ["wire", "1000.00", { percent: "1.49", fixed: "15.00", total: "29.90", currency: "USD" }, "970.10"],
    ["swift", "1000.00", { percent: "1.49", fixed: "25.00", total: "39.90", currency: "USD" }, "960.10"],
    // US$2 is EUR 1.82 at 1 EUR = 1.10 USD.
    ["sepa", "1000.00", { percent: "1.49", fixed: "1.82", total: "16.72", currency: "EUR" }, "1081.60"],
  ] as const)("deposit by %s of %s", (rail, amount, fee, credited) => {
    const price = priceDeposit(rail, amount);
    expect(price.fee).toEqual(fee);
    expect(Number(price.credited) / 1e7).toBeCloseTo(Number(credited), 7);
  });

  it.each([
    ["ach", "9.99"],
    ["wire", "19.99"],
    ["swift", "29.99"],
    ["sepa", "17.99"],
  ] as const)("below the minimum receipt by %s, everything is fee", (rail, amount) => {
    const price = priceDeposit(rail, amount);
    expect(price.fee.total).toBe(amount);
    expect(price.credited).toBe(0n);
  });

  it("USDC received on Stellar has no fee", () => {
    expect(priceDeposit("stellar", "25.5").fee.total).toBe("0.00");
    expect(priceDeposit("stellar", "25.5").credited).toBe(255_000_000n);
  });

  it.each([
    ["pix", "100.00", "1.49", "0.00", "541.80"],
    // 1.49% of 20 is 0.30; the minimum fee of BRL 2.99 is 0.55 USDC.
    ["pix", "20.00", "0.55", "0.00", "106.97"],
    ["spei", "89.55", "3.33", "2.00", "1551.96"],
    ["ach", "100.00", "1.49", "0.00", "98.51"],
    ["wire", "100.00", "16.49", "15.00", "83.51"],
    ["swift", "100.00", "26.49", "25.00", "73.51"],
    ["sepa", "100.00", "3.49", "2.00", "87.73"],
    ["ar_transfer", "100.00", "3.69", "2.00", "115572.00"],
  ] as const)("payout by %s of %s USDC", (type, source, total, fixed, target) => {
    const price = pricePayout(type, { sourceAmount: source });
    expect(price.fee).toMatchObject({ total, fixed, currency: "USDC" });
    expect(price.fee.percent).toBe(type === "ar_transfer" ? "1.69" : "1.49");
    expect(Number(price.target) / 1e7).toBeCloseTo(Number(target), 7);
  });

  it("USDC sent to a Stellar wallet costs 1 USDC on top", () => {
    const price = pricePayout("stellar", { targetAmount: "5.00" });
    expect(price.fee).toEqual({ percent: "0.00", fixed: "1.00", total: "1.00", currency: "USDC" });
    expect(price.source).toBe(60_000_000n);
  });
});

describe("fee table, through the API", () => {
  it("quotes a payout to every recipient type of the contract examples", async () => {
    const { key } = await newAccount();
    const examples = (contractDocument as unknown as { paths: Record<string, Record<string, Json>> }).paths["/recipients"]!.post!;
    const values = Object.values(
      (((examples.requestBody as Json).content as Json)["application/json"] as Json).examples as Record<string, { value: Json }>,
    ).map((example) => example.value);
    const expected: Record<string, [string, string]> = {
      pix: ["1.49", "541.80"],
      spei: ["3.49", "1737.18"],
      ach: ["1.49", "98.51"],
      wire: ["16.49", "83.51"],
      swift: ["26.49", "73.51"],
      sepa: ["3.49", "87.73"],
      ar_transfer: ["3.69", "115572.00"],
    };
    for (const body of values) {
      const recipient = await op("createRecipient", "/recipients", { key, body });
      const type = body.type as string;
      const amount = type === "stellar" ? { targetAmount: "5.00" } : { sourceAmount: "100.00" };
      const quote = await op("createQuote", "/quotes", { key, body: { type: "payout", recipientId: recipient.json.id, ...amount } });
      if (type === "stellar") {
        expect(quote.json).toMatchObject({ sourceAmount: "6.00", targetAmount: "5.00", fee: { total: "1.00" } });
      } else {
        const [total, target] = expected[type]!;
        expect(quote.json, type).toMatchObject({ sourceAmount: "100.00", targetAmount: target, fee: { total } });
      }
    }
  });

  it("credits an incoming SEPA transfer with the table's fee", async () => {
    const { key } = await newAccount();
    const deposit = await op("createSandboxIncomingPayment", "/sandbox/incoming-payments", {
      key,
      body: { currency: "EUR", rail: "sepa", amount: "1000.00", senderName: "Jean Dupont" },
    });
    expect(deposit.json).toMatchObject({ creditedAmount: "1081.60", fee: { total: "16.72", currency: "EUR" } });
    await settle();
    const balance = await op("listBalances", "/balances", { key });
    expect((balance.json.data as Json[])[0]).toMatchObject({ available: "1081.60" });
  });
});
