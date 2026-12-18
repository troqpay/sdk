/**
 * A small Stellar testnet in memory, for tests without the network. It keeps
 * accounts and trustlines of the test USDC and runs the operations the
 * sandbox sends, behind the same JSON-RPC calls and Friendbot. It checks
 * sequence numbers, signatures and time bounds, applies each transaction
 * whole or not at all when the next ledger closes (on the next read), and
 * reset() wipes everything, like a testnet reset.
 */
import { Keypair, Networks, StrKey, TransactionBuilder, xdr, type Asset, type Transaction } from "@stellar/stellar-base";

import { toUnits } from "../src/lib/money";

const BASE_RESERVE = 5_000_000n;
const FRIENDBOT_XLM = 100_000_000_000n;

type Account = { sequence: bigint; xlm: bigint; homeDomain: string; subentries: number };
type Fault = "lose" | "hide" | "drop-response";
type Operation = {
  type: string;
  source?: string;
  destination?: string;
  startingBalance?: string;
  amount?: string;
  asset?: Asset;
  line?: Asset;
  homeDomain?: string;
};
type Json = Record<string, unknown>;

const BufferCtor = (globalThis as unknown as { Buffer: { from(bytes: number[]): Uint8Array } }).Buffer;

class OperationFailed extends Error {}

export class FakeTestnet {
  accounts = new Map<string, Account>();
  /** Test USDC per address that has the trustline, in units of 10^-7. */
  usdc = new Map<string, bigint>();
  /** Test USDC the issuer paid to each address since the last reset. */
  minted = new Map<string, bigint>();
  /**
   * What happens to the next accepted transactions: "lose" (never lands),
   * "hide" (lands, but reads as not found), "drop-response" (lands, but the
   * answer to sendTransaction never arrives).
   */
  faults: Fault[] = [];
  ledger = 4_000;
  /** The oldest ledger the RPC still keeps events for (about 7 days on testnet). */
  oldestLedger = 1;
  private queue: Transaction[] = [];
  private results = new Map<string, "SUCCESS" | "FAILED">();
  private hidden = new Set<string>();

  constructor(
    readonly issuer: string,
    readonly asset: Asset,
  ) {}

  /** A testnet reset: accounts, trustlines and transactions are gone, and the ledger count starts over. */
  reset(): void {
    this.accounts = new Map();
    this.usdc = new Map();
    this.minted = new Map();
    this.queue = [];
    this.results = new Map();
    this.hidden = new Set();
    this.ledger = 2;
  }

  /** Friendbot: creates and funds an account. */
  fund(address: string): boolean {
    if (this.accounts.has(address)) return false;
    this.accounts.set(address, { sequence: BigInt(this.ledger) << 32n, xlm: FRIENDBOT_XLM, homeDomain: "", subentries: 0 });
    return true;
  }

  balance(address: string): bigint | undefined {
    return this.usdc.get(address);
  }

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname.startsWith("friendbot")) {
      return new Response("{}", { status: this.fund(url.searchParams.get("addr") ?? "") ? 200 : 400 });
    }
    if (url.hostname.startsWith("soroban")) {
      const request = JSON.parse(String(init?.body)) as { method: string; params?: Json };
      const answer = this.call(request.method, request.params ?? {});
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, ...answer }), { status: 200 });
    }
    return new Response("ok", { status: 200 });
  }) as typeof fetch;

  private call(method: string, params: Json): { result?: unknown; error?: { code: number; message: string } } {
    switch (method) {
      case "getLedgerEntries":
        this.close();
        return { result: { entries: (params.keys as string[]).flatMap((key) => this.entry(key)), latestLedger: this.ledger } };
      case "sendTransaction":
        return { result: this.submit(params.transaction as string) };
      case "getTransaction": {
        this.close();
        const hash = params.hash as string;
        const status = this.hidden.has(hash) ? "NOT_FOUND" : (this.results.get(hash) ?? "NOT_FOUND");
        return { result: { status, latestLedger: this.ledger } };
      }
      case "getLatestLedger":
        return { result: { sequence: this.ledger } };
      case "getEvents": {
        const pagination = (params.pagination ?? {}) as { cursor?: string };
        const from = pagination.cursor ? Number(pagination.cursor.split("-")[0]) : Number(params.startLedger);
        if (!(from <= this.ledger)) return { error: { code: -32600, message: "the start is after the latest ledger" } };
        if (from < this.oldestLedger) {
          return { error: { code: -32600, message: `startLedger must be within the ledger range: ${this.oldestLedger} - ${this.ledger}` } };
        }
        return { result: { events: [], cursor: `${this.ledger}-0`, latestLedger: this.ledger } };
      }
      default:
        return { error: { code: -32601, message: `unknown method ${method}` } };
    }
  }

  private submit(envelope: string): { status: string; hash: string } {
    const transaction = TransactionBuilder.fromXDR(envelope, Networks.TESTNET) as Transaction;
    const hash = transaction.hash().toString("hex");
    if (this.results.has(hash) || this.queue.some((queued) => queued.hash().toString("hex") === hash)) return { status: "DUPLICATE", hash };
    const source = this.accounts.get(transaction.source);
    const maxTime = Number(transaction.timeBounds?.maxTime ?? 0);
    const refused =
      !source ||
      BigInt(transaction.sequence) !== source.sequence + 1n ||
      (maxTime !== 0 && maxTime < Date.now() / 1000) ||
      !this.signedByAll(transaction);
    if (refused) return { status: "ERROR", hash };
    if (this.queue.some((queued) => queued.source === transaction.source)) return { status: "TRY_AGAIN_LATER", hash };
    const fault = this.faults.shift();
    if (fault === "lose") return { status: "PENDING", hash };
    if (fault === "hide") this.hidden.add(hash);
    this.queue.push(transaction);
    if (fault === "drop-response") throw new Error("The connection was reset");
    return { status: "PENDING", hash };
  }

  private signedByAll(transaction: Transaction): boolean {
    const operations = transaction.operations as unknown as Operation[];
    const signers = new Set([transaction.source, ...operations.map((operation) => operation.source ?? transaction.source)]);
    const hash = transaction.hash();
    return [...signers].every((signer) =>
      transaction.signatures.some((signature) => Keypair.fromPublicKey(signer).verify(hash, signature.signature())),
    );
  }

  /** The next ledger: every queued transaction is applied, all of its operations or none. */
  private close(): void {
    for (const transaction of this.queue.splice(0)) {
      const source = this.accounts.get(transaction.source);
      if (!source || BigInt(transaction.sequence) !== source.sequence + 1n) continue;
      source.sequence = BigInt(transaction.sequence);
      const accounts = new Map([...this.accounts].map(([address, account]) => [address, { ...account }]));
      const usdc = new Map(this.usdc);
      const minted = new Map(this.minted);
      let result: "SUCCESS" | "FAILED" = "SUCCESS";
      try {
        for (const operation of transaction.operations as unknown as Operation[]) {
          this.apply(operation, operation.source ?? transaction.source, { accounts, usdc, minted });
        }
        this.accounts = accounts;
        this.usdc = usdc;
        this.minted = minted;
      } catch (error) {
        if (!(error instanceof OperationFailed)) throw error;
        result = "FAILED";
      }
      this.results.set(transaction.hash().toString("hex"), result);
    }
    this.ledger += 1;
  }

  private apply(
    operation: Operation,
    sourceAddress: string,
    state: { accounts: Map<string, Account>; usdc: Map<string, bigint>; minted: Map<string, bigint> },
  ): void {
    const fail = (why: string): never => {
      throw new OperationFailed(why);
    };
    const source = state.accounts.get(sourceAddress) ?? fail("no source account");
    const reserve = (account: Account, extra = 0) => (2n + BigInt(account.subentries + extra)) * BASE_RESERVE;
    switch (operation.type) {
      case "createAccount": {
        const destination = operation.destination ?? "";
        const amount = toUnits(operation.startingBalance ?? "0");
        if (state.accounts.has(destination)) fail("account exists");
        if (source.xlm - amount < reserve(source)) fail("underfunded");
        source.xlm -= amount;
        state.accounts.set(destination, { sequence: BigInt(this.ledger) << 32n, xlm: amount, homeDomain: "", subentries: 0 });
        return;
      }
      case "changeTrust": {
        if (operation.line?.getCode() !== "USDC" || operation.line.getIssuer() !== this.issuer) fail("unknown asset");
        if (state.usdc.has(sourceAddress)) return;
        if (source.xlm < reserve(source, 1)) fail("low reserve");
        source.subentries += 1;
        state.usdc.set(sourceAddress, 0n);
        return;
      }
      case "payment": {
        const destinationAddress = operation.destination ?? "";
        const destination = state.accounts.get(destinationAddress) ?? fail("no destination");
        const amount = toUnits(operation.amount ?? "0");
        if (operation.asset?.isNative()) {
          if (source.xlm - amount < reserve(source)) fail("underfunded");
          source.xlm -= amount;
          destination.xlm += amount;
          return;
        }
        if (operation.asset?.getCode() !== "USDC" || operation.asset.getIssuer() !== this.issuer) fail("unknown asset");
        if (sourceAddress !== this.issuer) {
          const held = state.usdc.get(sourceAddress) ?? fail("no trustline");
          if (held < amount) fail("underfunded");
          state.usdc.set(sourceAddress, held - amount);
        } else state.minted.set(destinationAddress, (state.minted.get(destinationAddress) ?? 0n) + amount);
        if (destinationAddress !== this.issuer) {
          const held = state.usdc.get(destinationAddress) ?? fail("no trustline");
          state.usdc.set(destinationAddress, held + amount);
        }
        return;
      }
      case "setOptions":
        if (operation.homeDomain !== undefined) source.homeDomain = operation.homeDomain;
        return;
      default:
        fail(`unsupported operation ${operation.type}`);
    }
  }

  private entry(key: string): Array<{ key: string; xdr: string; lastModifiedLedgerSeq: number }> {
    const ledgerKey = xdr.LedgerKey.fromXDR(key, "base64");
    const found = (data: xdr.LedgerEntryData) => [{ key, xdr: data.toXDR("base64"), lastModifiedLedgerSeq: this.ledger }];
    if (ledgerKey.switch().name === "account") {
      const address = StrKey.encodeEd25519PublicKey(ledgerKey.account().accountId().ed25519());
      const account = this.accounts.get(address);
      if (!account) return [];
      return found(
        xdr.LedgerEntryData.account(
          new xdr.AccountEntry({
            accountId: Keypair.fromPublicKey(address).xdrAccountId(),
            balance: xdr.Int64.fromString(String(account.xlm)),
            seqNum: xdr.Int64.fromString(String(account.sequence)) as never,
            numSubEntries: account.subentries,
            inflationDest: null,
            flags: 0,
            homeDomain: account.homeDomain,
            thresholds: BufferCtor.from([1, 0, 0, 0]) as never,
            signers: [],
            ext: new xdr.AccountEntryExt(0),
          }),
        ),
      );
    }
    if (ledgerKey.switch().name === "trustline") {
      const address = StrKey.encodeEd25519PublicKey(ledgerKey.trustLine().accountId().ed25519());
      const held = this.usdc.get(address);
      const ours = ledgerKey.trustLine().asset().toXDR("base64") === this.asset.toTrustLineXDRObject().toXDR("base64");
      if (held === undefined || !ours) return [];
      return found(
        xdr.LedgerEntryData.trustline(
          new xdr.TrustLineEntry({
            accountId: Keypair.fromPublicKey(address).xdrAccountId(),
            asset: this.asset.toTrustLineXDRObject(),
            balance: xdr.Int64.fromString(String(held)),
            limit: xdr.Int64.fromString("9223372036854775807"),
            flags: 1,
            ext: new xdr.TrustLineEntryExt(0),
          }),
        ),
      );
    }
    return [];
  }
}
