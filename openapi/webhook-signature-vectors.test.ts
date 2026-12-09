import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

type Expected = { valid: boolean; reason?: string };

type Vector = {
  name: string;
  description: string;
  secret: string;
  header: string;
  body: string;
  now: number;
  toleranceSeconds: number;
  expected: Expected;
};

const file = JSON.parse(
  readFileSync(new URL("./webhook-signature-vectors.json", import.meta.url), "utf8"),
) as { scheme: { header: string; toleranceSeconds: number }; vectors: Vector[] };

/**
 * Reference check of the TroqPay-Signature header, step by step as the
 * contract describes it (openapi.yaml, Webhooks tag): HMAC-SHA256 over
 * "<t>.<raw body>", keyed with the whole secret text, lowercase hex, compared
 * in constant time with every v1 value, then the timestamp tolerance.
 */
function verify(vector: Vector): Expected {
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of vector.header.split(",")) {
    const separator = part.indexOf("=");
    if (separator <= 0) return { valid: false, reason: "malformed_header" };
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t" && /^\d+$/u.test(value)) timestamp = Number(value);
    if (key === "v1" && /^[0-9a-f]{64}$/u.test(value)) signatures.push(value);
  }
  if (timestamp === null || signatures.length === 0) {
    return { valid: false, reason: "malformed_header" };
  }
  const expected = Buffer.from(
    createHmac("sha256", vector.secret)
      .update(`${timestamp}.${vector.body}`)
      .digest("hex"),
  );
  const matches = signatures.some((signature) =>
    timingSafeEqual(Buffer.from(signature), expected));
  if (!matches) return { valid: false, reason: "signature_mismatch" };
  if (Math.abs(vector.now - timestamp) > vector.toleranceSeconds) {
    return { valid: false, reason: "timestamp_outside_tolerance" };
  }
  return { valid: true };
}

describe("TroqPay-Signature test vectors", () => {
  it("uses the header and the 5-minute tolerance of the contract", () => {
    expect(file.scheme.header).toBe("TroqPay-Signature");
    expect(file.scheme.toleranceSeconds).toBe(300);
    for (const vector of file.vectors) {
      expect(vector.toleranceSeconds).toBe(300);
    }
  });

  it("covers a valid delivery, an altered body, both tolerance edges and a rotation", () => {
    expect(file.vectors.map((vector) => vector.name)).toEqual(
      expect.arrayContaining([
        "valid",
        "body_altered",
        "timestamp_too_old",
        "timestamp_in_future",
        "rotation_new_secret",
        "rotation_previous_secret",
        "rotation_unknown_secret",
        "malformed_header",
      ]),
    );
  });

  it("signs \"<t>.<raw body>\" with the whole secret text, in lowercase hex", () => {
    const valid = file.vectors.find((vector) => vector.name === "valid");
    expect(valid).toBeDefined();
    const t = /^t=(\d+),/u.exec(valid!.header)?.[1];
    const hex = createHmac("sha256", valid!.secret)
      .update(`${t}.${valid!.body}`)
      .digest("hex");
    expect(valid!.header).toBe(`t=${t},v1=${hex}`);
  });

  it("carries two v1 values during a rotation", () => {
    const rotation = file.vectors.find((vector) => vector.name === "rotation_new_secret");
    expect(rotation?.header.match(/v1=/gu)).toHaveLength(2);
  });

  it.each(file.vectors.map((vector) => [vector.name, vector] as const))(
    "%s",
    (_name, vector) => {
      expect(verify(vector)).toEqual(vector.expected);
    },
  );
});
