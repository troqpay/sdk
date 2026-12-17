/**
 * Builds and signs one testnet transaction for a batch of movements. The
 * issuer is the source of the transaction (one sequence, no races) and pays
 * the fees; each wallet that moves its own USDC signs as the source of its
 * operation. Stellar allows 100 operations and 20 signatures per transaction;
 * WALLET_BATCH_SIZE keeps the signatures within the CPU budget.
 */
import { Account, Address, Asset, Keypair, Memo, Operation, TransactionBuilder, scValToBigInt, xdr } from "@stellar/stellar-base";

import { toUnits } from "../lib/money";
import { NETWORK_PASSPHRASE } from "./network";
import type { RpcEvent } from "./rpc";

/** Stellar amounts are int64 stroops: at most 922,337,203,685.4775807. */
const MAX_STELLAR_UNITS = 9_223_372_036_854_775_807n;

/**
 * Whether Stellar takes this amount in a payment: a decimal with at most 7
 * places, above zero and within int64. Anything else can never be sent, so
 * the clock fails it at once instead of retrying it.
 */
export function isSendableAmount(amount: string | null): boolean {
  if (amount === null || !/^\d{1,19}(\.\d{1,7})?$/u.test(amount)) return false;
  const units = toUnits(amount);
  return units > 0n && units <= MAX_STELLAR_UNITS;
}

export type StellarMemo = { type: "text" | "id"; value: string };

export type BatchOp =
  | { kind: "create_wallet"; wallet: string }
  /** The USDC trustline on a wallet whose account exists already, with XLM for its reserve. */
  | { kind: "trust"; wallet: string }
  | { kind: "mint"; wallet: string; amount: string }
  | { kind: "burn"; wallet: string; amount: string }
  | { kind: "pay"; wallet: string; destination: string; amount: string; memo: StellarMemo | null };

export const STARTING_BALANCE_XLM = "3";
export const TRUST_RESERVE_XLM = "1";
export const MAX_OPERATIONS = 100;
export const MAX_SIGNATURES = 20;
/** A transaction can land only until this long after it was built. */
export const TX_TIMEOUT_SECONDS = 120;

export function operationCount(op: BatchOp): number {
  return op.kind === "create_wallet" || op.kind === "trust" ? 2 : 1;
}

export function buildBatchTransaction(input: {
  issuer: Keypair;
  sequence: string;
  asset: Asset;
  ops: BatchOp[];
  walletKeys: Map<string, Keypair>;
  baseFee?: number;
  /** Sets the issuer's home domain in the same transaction. */
  homeDomain?: string;
}): { envelope: string; hash: string } {
  const memos = input.ops.flatMap((op) => (op.kind === "pay" && op.memo ? [op.memo] : []));
  if (memos.length > 0 && input.ops.length > 1) throw new Error("A payment with a memo goes alone");
  const operations = input.ops.reduce((total, op) => total + operationCount(op), input.homeDomain === undefined ? 0 : 1);
  if (operations > MAX_OPERATIONS) throw new Error("Too many operations");
  const account = new Account(input.issuer.publicKey(), input.sequence);
  const builder = new TransactionBuilder(account, {
    fee: String(input.baseFee ?? 200),
    networkPassphrase: NETWORK_PASSPHRASE,
  }).setTimeout(TX_TIMEOUT_SECONDS);
  const memo = memos[0];
  if (memo) builder.addMemo(memo.type === "id" ? Memo.id(memo.value) : Memo.text(memo.value));
  if (input.homeDomain !== undefined) builder.addOperation(Operation.setOptions({ homeDomain: input.homeDomain }));
  const signers = new Map<string, Keypair>();
  const sign = (wallet: string) => {
    const keypair = input.walletKeys.get(wallet);
    if (!keypair) throw new Error(`No key for wallet ${wallet}`);
    signers.set(wallet, keypair);
  };
  for (const op of input.ops) {
    switch (op.kind) {
      case "create_wallet":
        builder.addOperation(Operation.createAccount({ destination: op.wallet, startingBalance: STARTING_BALANCE_XLM }));
        builder.addOperation(Operation.changeTrust({ asset: input.asset, source: op.wallet }));
        sign(op.wallet);
        break;
      case "trust":
        builder.addOperation(Operation.payment({ destination: op.wallet, asset: Asset.native(), amount: TRUST_RESERVE_XLM }));
        builder.addOperation(Operation.changeTrust({ asset: input.asset, source: op.wallet }));
        sign(op.wallet);
        break;
      case "mint":
        builder.addOperation(Operation.payment({ destination: op.wallet, asset: input.asset, amount: op.amount }));
        break;
      case "burn":
        builder.addOperation(
          Operation.payment({ destination: input.issuer.publicKey(), asset: input.asset, amount: op.amount, source: op.wallet }),
        );
        sign(op.wallet);
        break;
      case "pay":
        builder.addOperation(
          Operation.payment({ destination: op.destination, asset: input.asset, amount: op.amount, source: op.wallet }),
        );
        sign(op.wallet);
        break;
    }
  }
  if (signers.size + 1 > MAX_SIGNATURES) throw new Error("Too many signatures");
  const transaction = builder.build();
  transaction.sign(input.issuer, ...signers.values());
  return { envelope: transaction.toXDR(), hash: transaction.hash().toString("hex") };
}

/** The SEP-41 contract of the test USDC, where its transfer events appear. */
export function assetContractId(asset: Asset): string {
  return asset.contractId(NETWORK_PASSPHRASE);
}

/** A transfer event (CAP-67: classic payments too): who, to whom, how much. */
export function parseTransferEvent(event: RpcEvent): { from: string; to: string; amount: bigint } | null {
  try {
    const topics = event.topic.map((topic) => xdr.ScVal.fromXDR(topic, "base64"));
    if (topics.length < 3 || topics[0]!.sym().toString() !== "transfer") return null;
    const from = Address.fromScVal(topics[1]!).toString();
    const to = Address.fromScVal(topics[2]!).toString();
    let value = xdr.ScVal.fromXDR(event.value, "base64");
    if (value.switch().name === "scvMap") {
      const entry = value.map()?.find((item) => item.key().switch().name === "scvSymbol" && item.key().sym().toString() === "amount");
      if (!entry) return null;
      value = entry.val();
    }
    return { from, to, amount: scValToBigInt(value) };
  } catch {
    return null;
  }
}

/**
 * Builds and signs one transaction with fixed keys at module load. A cold
 * isolate pays the first-use cost of the signing and XDR code at startup,
 * so its first real batch stays within the per-invocation CPU limit. No
 * randomness and no I/O: allowed in the global scope.
 */
export function warmUpSigning(): void {
  const seed = (byte: number) => Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(byte) as unknown as Parameters<typeof Keypair.fromRawEd25519Seed>[0]);
  const issuer = seed(1);
  const wallet = seed(2);
  buildBatchTransaction({
    issuer,
    sequence: "1",
    asset: new Asset("USDC", issuer.publicKey()),
    ops: [{ kind: "burn", wallet: wallet.publicKey(), amount: "1" }],
    walletKeys: new Map([[wallet.publicKey(), wallet]]),
  });
}
