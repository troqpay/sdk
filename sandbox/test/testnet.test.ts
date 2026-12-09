/**
 * Testnet mode against a mocked Stellar RPC: wallet creation, a deposit
 * settled by a real signed transaction, and USDC that arrives from a wallet
 * outside the sandbox. The live check runs after deploy.
 */
import { Address, Keypair, Networks, TransactionBuilder, nativeToScVal, xdr } from "@stellar/stellar-base";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { createSandboxAccount } from "../src/domain/accounts";
import type { Env } from "../src/env";
import { runTick } from "../src/jobs";
import { Db } from "../src/lib/db";
import { op } from "./helpers";

type Json = Record<string, unknown>;

const issuer = Keypair.random();
const walletKey = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));
const testnetEnv = {
  ...(env as unknown as Env),
  STELLAR_MODE: "testnet",
  ISSUER_SECRET: issuer.secret(),
  WALLET_KEY: walletKey,
  POOL_TARGET: "0",
} as Env;

const BufferCtor = (globalThis as unknown as { Buffer: { from(bytes: number[]): Uint8Array } }).Buffer;

function accountEntry(address: string, sequence: string): string {
  return xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: Keypair.fromPublicKey(address).xdrAccountId(),
      balance: xdr.Int64.fromString("100000000000"),
      seqNum: xdr.Int64.fromString(sequence) as never,
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: BufferCtor.from([1, 0, 0, 0]) as never,
      signers: [],
      ext: new xdr.AccountEntryExt(0),
    }),
  ).toXDR("base64");
}

/** A Stellar RPC that accepts every transaction and reports one outside transfer. */
function mockRpc(outsideTransfer: { to: string; amount: bigint } | null) {
  const sent: string[] = [];
  let sequence = 500n;
  const fetchFn = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as { method: string; params?: Json };
    const reply = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
    switch (request.method) {
      case "getLedgerEntries": {
        const [key] = (request.params?.keys as string[]) ?? [];
        return reply({ entries: [{ key, xdr: accountEntry(issuer.publicKey(), String(sequence)) }] });
      }
      case "sendTransaction": {
        const envelope = request.params?.transaction as string;
        sent.push(envelope);
        sequence += 1n;
        const hash = TransactionBuilder.fromXDR(envelope, Networks.TESTNET).hash().toString("hex");
        return reply({ status: "PENDING", hash });
      }
      case "getTransaction":
        return reply({ status: "SUCCESS" });
      case "getLatestLedger":
        return reply({ sequence: 1000 });
      case "getEvents": {
        const events =
          outsideTransfer === null
            ? []
            : [
                {
                  id: "0004294967296-0000000001",
                  ledger: 1000,
                  txHash: "c".repeat(64),
                  topic: [
                    nativeToScVal("transfer", { type: "symbol" }),
                    new Address(Keypair.random().publicKey()).toScVal(),
                    new Address(outsideTransfer.to).toScVal(),
                    nativeToScVal(`USDC:${issuer.publicKey()}`),
                  ].map((value) => value.toXDR("base64")),
                  value: nativeToScVal(outsideTransfer.amount, { type: "i128" }).toXDR("base64"),
                },
              ];
        return reply({ events, cursor: "cursor-1", latestLedger: 1000 });
      }
      default:
        return new Response("unexpected", { status: 500 });
    }
  }) as typeof fetch;
  return { fetch: fetchFn, sent };
}

function operationsOf(envelope: string): string[] {
  const transaction = TransactionBuilder.fromXDR(envelope, Networks.TESTNET) as unknown as {
    source: string;
    operations: Array<{ type: string }>;
  };
  expect(transaction.source).toBe(issuer.publicKey());
  return transaction.operations.map((operation) => operation.type);
}

describe("testnet mode (mocked RPC)", () => {
  it("creates the wallet, then settles a deposit with a signed testnet transaction", async () => {
    const { account, apiKey } = await createSandboxAccount(new Db(env.DB), testnetEnv, { email: "testnet@example.com", type: "business", name: "Acme Ltda" }, Date.now());
    const wallet = await env.DB.prepare("SELECT status FROM wallets WHERE address = ?").bind(account.wallet_address).first<{ status: string }>();
    expect(wallet?.status).toBe("creating");
    const deposit = await op("createDeposit", "/deposits", { key: apiKey, body: { rail: "pix", amount: "10.00" } });
    const rpc = mockRpc(null);
    const later = Date.now() + 11_000;
    // 1: the wallet is created (createAccount and its trustline); the mint waits for it.
    await runTick(testnetEnv, later, { fetch: rpc.fetch });
    expect(rpc.sent.map(operationsOf)).toEqual([["createAccount", "changeTrust"]]);
    // 2: confirmed; 3: the mint goes out; 4: confirmed, the deposit completes.
    for (let step = 1; step <= 3; step += 1) await runTick(testnetEnv, later + step * 5_000, { fetch: rpc.fetch });
    expect(rpc.sent.map(operationsOf)).toEqual([["createAccount", "changeTrust"], ["payment"]]);
    const done = await op("getDeposit", `/deposits/${deposit.json.id as string}`, { key: apiKey });
    const mintHash = TransactionBuilder.fromXDR(rpc.sent[1]!, Networks.TESTNET).hash().toString("hex");
    expect(done.json).toMatchObject({ status: "completed", creditedAmount: "1.79", stellarTxHash: mintHash });
  });

  it("records USDC that arrives from a wallet outside the sandbox, once", async () => {
    const { account, apiKey } = await createSandboxAccount(new Db(env.DB), testnetEnv, { email: "outside@example.com", type: "personal" }, Date.now());
    await env.DB.prepare("DELETE FROM clock_state").run();
    const rpc = mockRpc({ to: account.wallet_address, amount: 70_000_000n });
    const now = Date.now();
    await runTick(testnetEnv, now, { fetch: rpc.fetch });
    await runTick(testnetEnv, now + 61_000, { fetch: rpc.fetch });
    const deposits = await op("listDeposits", "/deposits?rail=stellar", { key: apiKey });
    expect(deposits.json.data as Json[]).toHaveLength(1);
    expect((deposits.json.data as Json[])[0]).toMatchObject({ status: "completed", amount: "7.00", creditedAmount: "7.00" });
    const balance = await op("listBalances", "/balances", { key: apiKey });
    expect((balance.json.data as Json[])[0]).toMatchObject({ available: "7.00" });
  });
});
