import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  TroqPay,
  TroqPayConfigurationError,
  TroqPaySignatureError,
  verifyWebhook,
  type SignatureFailureReason,
} from "../src/index.js";
import { TEST_KEY } from "./helpers.js";

type Vector = {
  name: string;
  secret: string;
  header: string;
  body: string;
  now: number;
  toleranceSeconds: number;
  expected: { valid: boolean; reason?: SignatureFailureReason };
};

const { vectors } = JSON.parse(
  readFileSync(new URL("../openapi/webhook-signature-vectors.json", import.meta.url), "utf8"),
) as { vectors: Vector[] };

const troqpay = new TroqPay({ apiKey: TEST_KEY, fetch: async () => new Response("{}") });

async function check(vector: Vector, body: string | Uint8Array | ArrayBuffer = vector.body) {
  try {
    await troqpay.webhooks.verify(body, vector.header, vector.secret, {
      now: new Date(vector.now * 1000),
      toleranceSeconds: vector.toleranceSeconds,
    });
    return { valid: true };
  } catch (error) {
    if (!(error instanceof TroqPaySignatureError)) throw error;
    return { valid: false, reason: error.reason };
  }
}

function sign(secret: string, timestamp: number, body: string | Buffer): string {
  const hex = createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), Buffer.from(body)]))
    .digest("hex");
  return `t=${timestamp},v1=${hex}`;
}

const valid = vectors.find((vector) => vector.name === "valid")!;

describe("webhooks.verify", () => {
  it("covers every case of the vectors file", () => {
    expect(vectors.map((vector) => vector.name)).toEqual(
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

  it.each(vectors.map((vector) => [vector.name, vector] as const))("%s", async (_name, vector) => {
    expect(await check(vector)).toEqual(vector.expected);
    // The same answer from bytes, as frameworks give the raw body.
    expect(await check(vector, Buffer.from(vector.body))).toEqual(vector.expected);
    expect(await check(vector, new TextEncoder().encode(vector.body).buffer)).toEqual(vector.expected);
  });

  it("returns the event", async () => {
    const event = await verifyWebhook(valid.body, valid.header, valid.secret, { now: new Date(valid.now * 1000) });
    expect(event).toMatchObject({ id: "evt_5f3a9c2e8b7d4a1f6e0c9b2a", type: "deposit.completed" });
    if (event.type === "deposit.completed") expect(event.data.deposit.creditedAmount).toBe("89.55");
  });

  it("uses a 5-minute tolerance by default, on both sides", async () => {
    const options = (seconds: number) => ({ now: new Date((1796817610 + seconds) * 1000) });
    await expect(verifyWebhook(valid.body, valid.header, valid.secret, options(300))).resolves.toBeDefined();
    await expect(verifyWebhook(valid.body, valid.header, valid.secret, options(-300))).resolves.toBeDefined();
    await expect(verifyWebhook(valid.body, valid.header, valid.secret, options(301))).rejects.toMatchObject({
      reason: "timestamp_outside_tolerance",
    });
    await expect(
      verifyWebhook(valid.body, valid.header, valid.secret, { ...options(301), toleranceSeconds: 600 }),
    ).resolves.toBeDefined();
  });

  it("checks the exact bytes, including UTF-8 text", async () => {
    const secret = valid.secret;
    const body = JSON.stringify({ id: "evt_1", type: "payout.completed", data: { payout: { name: "Luis Pérez ✓" } } });
    const now = 1796817610;
    const header = sign(secret, now, body);
    await expect(verifyWebhook(body, header, secret, { now: new Date(now * 1000) })).resolves.toMatchObject({
      id: "evt_1",
    });
    await expect(verifyWebhook(Buffer.from(body), header, secret, { now: new Date(now * 1000) })).resolves.toBeDefined();
    await expect(
      verifyWebhook(body.replace("é", "e"), header, secret, { now: new Date(now * 1000) }),
    ).rejects.toMatchObject({ reason: "signature_mismatch" });
    await expect(verifyWebhook(`${body} `, header, secret, { now: new Date(now * 1000) })).rejects.toMatchObject({
      reason: "signature_mismatch",
    });
  });

  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["no v1", "t=1796817610"],
    ["two timestamps", `t=1,${valid.header}`],
    ["a part without =", `${valid.header},junk`],
    ["uppercase hex", valid.header.toUpperCase().replace("T=", "t=").replace("V1=", "v1=")],
    ["a short signature", "t=1796817610,v1=abc123"],
  ])("rejects %s as malformed", async (_name, header) => {
    await expect(
      verifyWebhook(valid.body, header, valid.secret, { now: new Date(valid.now * 1000) }),
    ).rejects.toMatchObject({ name: "TroqPaySignatureError", reason: "malformed_header" });
  });

  it("accepts the header as an array and with spaces", async () => {
    const [t, v1] = valid.header.split(",");
    const now = { now: new Date(valid.now * 1000) };
    await expect(verifyWebhook(valid.body, [t!, v1!], valid.secret, now)).resolves.toBeDefined();
    await expect(verifyWebhook(valid.body, `${t}, ${v1}`, valid.secret, now)).resolves.toBeDefined();
  });

  it("refuses a parsed body, a secret without whsec_ and a bad time", async () => {
    const now = { now: new Date(valid.now * 1000) };
    await expect(
      verifyWebhook(JSON.parse(valid.body) as unknown as string, valid.header, valid.secret, now),
    ).rejects.toBeInstanceOf(TroqPayConfigurationError);
    await expect(verifyWebhook(valid.body, valid.header, valid.secret.slice(6), now)).rejects.toBeInstanceOf(
      TroqPayConfigurationError,
    );
    await expect(verifyWebhook(valid.body, valid.header, valid.secret, { now: new Date("nope") })).rejects.toBeInstanceOf(
      TroqPayConfigurationError,
    );
    await expect(
      verifyWebhook(valid.body, valid.header, valid.secret, { ...now, toleranceSeconds: -1 }),
    ).rejects.toBeInstanceOf(TroqPayConfigurationError);
  });
});
