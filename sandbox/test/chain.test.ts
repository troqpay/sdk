/** Transaction batches, transfer events and the SPEI bank table (no network). */
import { Address, Keypair, Networks, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-base";
import { describe, expect, it } from "vitest";

import { assetContractId, buildBatchTransaction, parseTransferEvent, type BatchOp } from "../src/chain/batch";
import { testUsdc } from "../src/chain/keys";
import { SPEI_PARTICIPANT_COUNT, speiBankForClabe } from "../src/domain/spei-banks";
import { pickBatch, type OpRow } from "../src/jobs";

const issuer = Keypair.random();
const asset = testUsdc(issuer.publicKey());

function build(ops: BatchOp[], wallets: Keypair[]) {
  return buildBatchTransaction({
    issuer,
    sequence: "1000",
    asset,
    ops,
    walletKeys: new Map(wallets.map((wallet) => [wallet.publicKey(), wallet])),
  });
}

describe("batch transactions", () => {
  it("puts movements of several wallets in one transaction, the issuer as source", () => {
    const a = Keypair.random();
    const b = Keypair.random();
    const fresh = Keypair.random();
    const { envelope, hash } = build(
      [
        { kind: "create_wallet", wallet: fresh.publicKey() },
        { kind: "mint", wallet: a.publicKey(), amount: "89.55" },
        { kind: "burn", wallet: b.publicKey(), amount: "10" },
        { kind: "pay", wallet: a.publicKey(), destination: b.publicKey(), amount: "5", memo: null },
      ],
      [a, b, fresh],
    );
    const transaction = TransactionBuilder.fromXDR(envelope, Networks.TESTNET) as ReturnType<typeof TransactionBuilder.fromXDR> & {
      source: string;
      operations: Array<{ type: string; source?: string }>;
    };
    expect(transaction.source).toBe(issuer.publicKey());
    expect(transaction.operations.map((op) => op.type)).toEqual(["createAccount", "changeTrust", "payment", "payment", "payment"]);
    expect(transaction.operations[1]!.source).toBe(fresh.publicKey());
    // The issuer and the three wallets that move their own money or open a trustline.
    expect(transaction.signatures).toHaveLength(4);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("sends a payment with a memo alone", () => {
    const a = Keypair.random();
    const pay: BatchOp = { kind: "pay", wallet: a.publicKey(), destination: Keypair.random().publicKey(), amount: "1", memo: { type: "id", value: "4271" } };
    expect(() => build([pay, { kind: "mint", wallet: a.publicKey(), amount: "1" }], [a])).toThrow(/alone/u);
    const { envelope } = build([pay], [a]);
    const transaction = TransactionBuilder.fromXDR(envelope, Networks.TESTNET) as unknown as { memo: { type: string; value: unknown } };
    expect(transaction.memo.type).toBe("id");
  });

  it("refuses more than 20 signatures", () => {
    const wallets = Array.from({ length: 20 }, () => Keypair.random());
    expect(() => build(wallets.map((wallet) => ({ kind: "burn", wallet: wallet.publicKey(), amount: "1" })), wallets)).toThrow(/signatures/u);
  });

  it("picks only what fits: ready wallets, the signer cap, a memo payment alone", () => {
    const row = (id: string, kind: OpRow["kind"], wallet: string, memo: string | null = null): OpRow => ({
      id,
      kind,
      account_id: null,
      wallet_address: wallet,
      destination: kind === "pay" ? "GDEST" : null,
      amount: "1",
      memo,
      role: "payout_send",
      resource_id: null,
      status: "pending",
      tx_hash: null,
      solo: 0,
      attempts: 0,
      submitted_at: null,
    });
    const ready = new Set(["W1", "W2", "W3"]);
    const ops = [row("1", "burn", "W1"), row("2", "burn", "W2"), row("3", "mint", "W9"), row("4", "burn", "W3"), row("5", "mint", "W1"), row("6", "create_wallet", "W8")];
    // W9 has no wallet on the chain yet; W3 and the new W8 would pass the signer cap.
    expect(pickBatch(ops, ready, 2).map((op) => op.id)).toEqual(["1", "2", "5"]);
    expect(pickBatch(ops, ready, 4).map((op) => op.id)).toEqual(["1", "2", "4", "5", "6"]);
    expect(pickBatch([row("1", "pay", "W1", '{"type":"text","value":"x"}'), row("2", "burn", "W2")], ready, 4).map((op) => op.id)).toEqual(["1"]);
  });
});

describe("transfer events of the test USDC contract", () => {
  const contractId = assetContractId(asset);
  const from = Keypair.random().publicKey();
  const to = Keypair.random().publicKey();
  const topic = [
    nativeToScVal("transfer", { type: "symbol" }),
    new Address(from).toScVal(),
    new Address(to).toScVal(),
    nativeToScVal(`USDC:${issuer.publicKey()}`),
  ].map((value) => value.toXDR("base64"));

  it("reads who sent how much to whom", () => {
    const value = nativeToScVal(50_000_000n, { type: "i128" }).toXDR("base64");
    expect(contractId).toMatch(/^C[A-Z2-7]{55}$/u);
    expect(parseTransferEvent({ id: "1", ledger: 1, txHash: "ab", topic, value })).toEqual({ from, to, amount: 50_000_000n });
  });

  it("reads the amount of a payment to a muxed account", () => {
    const value = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: nativeToScVal("amount", { type: "symbol" }), val: nativeToScVal(7n, { type: "i128" }) }),
      new xdr.ScMapEntry({ key: nativeToScVal("to_muxed_id", { type: "symbol" }), val: nativeToScVal(1n, { type: "u64" }) }),
    ]).toXDR("base64");
    expect(parseTransferEvent({ id: "1", ledger: 1, txHash: "ab", topic, value })?.amount).toBe(7n);
  });

  it("ignores other events", () => {
    const mint = [nativeToScVal("mint", { type: "symbol" }).toXDR("base64"), topic[1]!, topic[2]!];
    expect(parseTransferEvent({ id: "1", ledger: 1, txHash: "ab", topic: mint, value: topic[0]! })).toBeNull();
  });
});

describe("SPEI banks by CLABE (Banco de Mexico list)", () => {
  it("finds the bank from the first three digits", () => {
    expect(speiBankForClabe("012180001183597198")).toEqual({ bankCode: "40012", bankName: "BBVA MEXICO" });
    expect(speiBankForClabe("646180123456789012")).toEqual({ bankCode: "90646", bankName: "STP" });
    expect(speiBankForClabe("002180012345678906")).toEqual({ bankCode: "40002", bankName: "BANAMEX" });
    expect(speiBankForClabe("999180012345678906")).toBeNull();
    expect(SPEI_PARTICIPANT_COUNT).toBe(93);
  });
});
