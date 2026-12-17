/**
 * Stellar RPC over fetch (no stellar-sdk): only the calls the sandbox needs.
 * Each call is one subrequest.
 */
import { Keypair, xdr, type Asset } from "@stellar/stellar-base";

import type { Env } from "../env";
import { DEFAULT_FRIENDBOT_URL, DEFAULT_RPC_URL } from "./network";

export type FetchFn = typeof fetch;

export class RpcError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpcError";
  }
}

export async function rpc<T>(env: Env, fetchFn: FetchFn, method: string, params?: unknown): Promise<T> {
  const response = await fetchFn(env.RPC_URL ?? DEFAULT_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new RpcError(`${method} answered ${response.status}`);
  const payload = (await response.json()) as { result?: T; error?: { message?: string } };
  if (payload.error || payload.result === undefined) {
    throw new RpcError(`${method} failed: ${payload.error?.message ?? "no result"}`);
  }
  return payload.result;
}

type LedgerEntriesResult = { entries?: Array<{ key: string; xdr: string }> | null };

export function accountKey(address: string): xdr.LedgerKey {
  return xdr.LedgerKey.account(
    new xdr.LedgerKeyAccount({ accountId: Keypair.fromPublicKey(address).xdrAccountId() }),
  );
}

export function trustlineKey(address: string, asset: Asset): xdr.LedgerKey {
  return xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({
      accountId: Keypair.fromPublicKey(address).xdrAccountId(),
      asset: asset.toTrustLineXDRObject(),
    }),
  );
}

/** SEP-29: a wallet that needs a memo sets this data entry. */
export function memoRequiredKey(address: string): xdr.LedgerKey {
  return xdr.LedgerKey.data(
    new xdr.LedgerKeyData({
      accountId: Keypair.fromPublicKey(address).xdrAccountId(),
      dataName: "config.memo_required",
    }),
  );
}

export async function getLedgerEntries(
  env: Env,
  fetchFn: FetchFn,
  keys: xdr.LedgerKey[],
): Promise<Map<string, xdr.LedgerEntryData>> {
  const result = await rpc<LedgerEntriesResult>(env, fetchFn, "getLedgerEntries", {
    keys: keys.map((key) => key.toXDR("base64")),
  });
  const found = new Map<string, xdr.LedgerEntryData>();
  for (const entry of result.entries ?? []) {
    found.set(entry.key, xdr.LedgerEntryData.fromXDR(entry.xdr, "base64"));
  }
  return found;
}

/** Friendbot creates and funds a testnet account. It answers 400 when the account exists. */
export async function friendbot(env: Env, fetchFn: FetchFn, address: string): Promise<number> {
  const response = await fetchFn(`${env.FRIENDBOT_URL ?? DEFAULT_FRIENDBOT_URL}/?addr=${encodeURIComponent(address)}`, {
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  return response.status;
}

/** The account's XLM balance in stroops, or null when the account does not exist. */
export async function accountXlm(env: Env, fetchFn: FetchFn, address: string): Promise<bigint | null> {
  const key = accountKey(address);
  const data = (await getLedgerEntries(env, fetchFn, [key])).get(key.toXDR("base64"));
  return data ? BigInt(data.account().balance().toString()) : null;
}

export async function accountSequence(env: Env, fetchFn: FetchFn, address: string): Promise<string | null> {
  const key = accountKey(address);
  const entries = await getLedgerEntries(env, fetchFn, [key]);
  const data = entries.get(key.toXDR("base64"));
  return data ? data.account().seqNum().toString() : null;
}

export type DestinationCheck =
  | { status: "invalid" }
  | { status: "not_found" }
  | { status: "no_usdc" }
  | { status: "ready"; memoRequired: boolean };

/** Whether a wallet can receive the test USDC: one getLedgerEntries call. */
export async function checkDestination(
  env: Env,
  fetchFn: FetchFn,
  address: string,
  asset: Asset,
): Promise<DestinationCheck> {
  const keys = [accountKey(address), trustlineKey(address, asset), memoRequiredKey(address)];
  const entries = await getLedgerEntries(env, fetchFn, keys);
  const [account, trustline, memo] = keys.map((key) => entries.get(key.toXDR("base64")));
  if (!account) return { status: "not_found" };
  if (!trustline) return { status: "no_usdc" };
  return { status: "ready", memoRequired: Boolean(memo) };
}

export type SendResult = { status: "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR"; hash: string };

export async function sendTransaction(env: Env, fetchFn: FetchFn, envelope: string): Promise<SendResult> {
  return rpc<SendResult>(env, fetchFn, "sendTransaction", { transaction: envelope });
}

export type TransactionStatus = { status: "SUCCESS" | "FAILED" | "NOT_FOUND" };

export async function getTransaction(env: Env, fetchFn: FetchFn, hash: string): Promise<TransactionStatus> {
  return rpc<TransactionStatus>(env, fetchFn, "getTransaction", { hash });
}

export type RpcEvent = {
  id: string;
  ledger: number;
  txHash: string;
  topic: string[];
  value: string;
};

export type EventsResult = { events: RpcEvent[]; cursor?: string; latestLedger: number };

export async function getLatestLedger(env: Env, fetchFn: FetchFn): Promise<number> {
  const result = await rpc<{ sequence: number }>(env, fetchFn, "getLatestLedger");
  return result.sequence;
}

/** Transfer events of one contract (the test USDC's asset contract). */
export async function getTransferEvents(
  env: Env,
  fetchFn: FetchFn,
  contractId: string,
  from: { cursor: string } | { startLedger: number },
): Promise<EventsResult> {
  const transfer = xdr.ScVal.scvSymbol("transfer").toXDR("base64");
  return rpc<EventsResult>(env, fetchFn, "getEvents", {
    ...("startLedger" in from ? { startLedger: from.startLedger } : {}),
    filters: [{ type: "contract", contractIds: [contractId], topics: [[transfer, "*", "*", "*"]] }],
    pagination: { limit: 100, ...("cursor" in from ? { cursor: from.cursor } : {}) },
  });
}
