import { Asset, Keypair } from "@stellar/stellar-base";

import { stellarMode, type Env } from "../env";
import { sha256Bytes } from "../lib/util";

let cached: { secret: string | undefined; keypair: Keypair } | null = null;

/**
 * The issuer of the test USDC, which also pays the fees. ISSUER_SECRET on
 * testnet; in offline mode a fixed key, so the asset shown is stable.
 */
export async function issuerKeypair(env: Env): Promise<Keypair> {
  if (cached && cached.secret === env.ISSUER_SECRET) return cached.keypair;
  let keypair: Keypair;
  if (env.ISSUER_SECRET) keypair = Keypair.fromSecret(env.ISSUER_SECRET);
  else if (stellarMode(env) === "offline") {
    const seed = await sha256Bytes("troqpay-sandbox-offline-issuer");
    keypair = Keypair.fromRawEd25519Seed(seed as unknown as Parameters<typeof Keypair.fromRawEd25519Seed>[0]);
  } else throw new Error("ISSUER_SECRET is not set");
  cached = { secret: env.ISSUER_SECRET, keypair };
  return keypair;
}

export function testUsdc(issuer: string): Asset {
  return new Asset("USDC", issuer);
}

export function newWalletKeypair(): { address: string; secret: string } {
  const keypair = Keypair.random();
  return { address: keypair.publicKey(), secret: keypair.secret() };
}
