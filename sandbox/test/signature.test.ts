/** The sandbox signs webhooks exactly as the shared vectors of the contract say. */
import { describe, expect, it } from "vitest";

import { SIGNATURE_TOLERANCE_SECONDS, signatureHeader } from "../src/domain/webhooks";
import vectors from "./generated/webhook-signature-vectors.json";

type Vector = (typeof vectors.vectors)[number];

const byName = (name: string): Vector => {
  const vector = vectors.vectors.find((item) => item.name === name);
  if (!vector) throw new Error(`Missing vector ${name}`);
  return vector;
};

const timestampOf = (header: string) => Number(/^t=(\d+),/u.exec(header)?.[1]);

describe("TroqPay-Signature", () => {
  it("reproduces the valid vector", async () => {
    const vector = byName("valid");
    expect(await signatureHeader([vector.secret], timestampOf(vector.header), vector.body)).toBe(vector.header);
  });

  it("puts the new secret first, then the previous one, during a rotation", async () => {
    const current = byName("rotation_new_secret");
    const previous = byName("rotation_previous_secret");
    expect(current.header).toBe(previous.header);
    expect(await signatureHeader([current.secret, previous.secret], timestampOf(current.header), current.body)).toBe(current.header);
  });

  it("does not sign an altered body the same way", async () => {
    const vector = byName("body_altered");
    expect(await signatureHeader([vector.secret], timestampOf(vector.header), vector.body)).not.toBe(vector.header);
  });

  it("uses the tolerance of the contract", () => {
    expect(SIGNATURE_TOLERANCE_SECONDS).toBe(vectors.scheme.toleranceSeconds);
    expect(vectors.scheme.header).toBe("TroqPay-Signature");
  });
});
