/**
 * Runs examples/quickstart.ts, the README quickstart, unchanged: the key and
 * the sandbox URL come from the environment, as they would for you.
 */
import { afterEach, describe, expect, inject, it, vi } from "vitest";

import { newAccount } from "./support.js";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the quickstart", () => {
  it("adds BRL 500 by Pix, gets the USDC and pays pesos by SPEI to a CLABE", async () => {
    const { apiKey, troqpay } = await newAccount("Quickstart Ltda");
    vi.stubEnv("TROQPAY_API_KEY", apiKey);
    vi.stubEnv("TROQPAY_BASE_URL", inject("sandboxUrl"));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
      lines.push(parts.map(String).join(" "));
    });

    await import("../../examples/quickstart.js");

    expect(lines).toEqual([
      expect.stringMatching(/^Pix code: 000201/u),
      "Received 89.55 USDC, fee 7.45 BRL",
      "Luis gets 1551.96 MXN, fee 3.33 USDC",
      expect.stringMatching(/^Payout po_[0-9a-f]+: completed$/u),
    ]);

    // TroqPay found the bank from the CLABE alone, and the USDC went out.
    const recipients = await troqpay.recipients.list();
    expect(recipients.data).toHaveLength(1);
    expect(recipients.data[0]).toMatchObject({ type: "spei", name: "Luis Pérez", currency: "MXN", country: "MX" });
    expect(recipients.data[0]!.account?.bankName).toMatch(/\S/u);
    const balances = await troqpay.balances.list();
    expect(balances.data[0]).toMatchObject({ currency: "USDC", available: "0.00", pending: "0.00" });
  });
});
