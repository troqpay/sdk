/// <reference types="vite/client" />
/** The sandbox is fixed to Stellar testnet. These tests fail if that changes. */
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-base";
import { describe, expect, it } from "vitest";

import { buildBatchTransaction } from "../src/chain/batch";
import { testUsdc } from "../src/chain/keys";
import { DEFAULT_RPC_URL, NETWORK_ID, NETWORK_PASSPHRASE } from "../src/chain/network";

const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

describe("network", () => {
  it("is Stellar testnet", () => {
    expect(NETWORK_PASSPHRASE).toBe("Test SDF Network ; September 2015");
    expect(NETWORK_PASSPHRASE).toBe(Networks.TESTNET);
    expect(NETWORK_ID).toBe("stellar:testnet");
    expect(DEFAULT_RPC_URL).toContain("testnet");
  });

  it("has no path to the public network in the code", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(10);
    for (const [file, text] of Object.entries(sources)) {
      expect(text, file).not.toMatch(/Networks\.PUBLIC|Public Global Stellar Network|horizon\.stellar\.org|mainnet/iu);
    }
  });

  it("signs transactions that are valid on testnet only", () => {
    const issuer = Keypair.random();
    const wallet = Keypair.random();
    const { envelope } = buildBatchTransaction({
      issuer,
      sequence: "100",
      asset: testUsdc(issuer.publicKey()),
      ops: [{ kind: "burn", wallet: wallet.publicKey(), amount: "1.5" }],
      walletKeys: new Map([[wallet.publicKey(), wallet]]),
    });
    const transaction = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
    expect(transaction.networkPassphrase).toBe(Networks.TESTNET);
    const signatures = transaction.signatures.map((signature) => signature.signature());
    expect(issuer.verify(transaction.hash(), signatures[0]!)).toBe(true);
    const onPublic = TransactionBuilder.fromXDR(envelope, Networks.PUBLIC);
    expect(issuer.verify(onPublic.hash(), signatures[0]!)).toBe(false);
  });
});
