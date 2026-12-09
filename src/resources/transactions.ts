import { pathId, type HttpClient, type RequestOptions } from "../core/http.js";
import { PagePromise } from "../pagination.js";
import type { StatementParams, Transaction, TransactionList, TransactionListParams } from "../types.js";

const SPREADSHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** `troqpay.transactions`: the statement of the account, line by line. */
export class TransactionsResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** Statement lines, newest first. A fee is its own line, with `feeOf` pointing to its movement. */
  list(params: TransactionListParams = {}, options?: RequestOptions): PagePromise<Transaction> {
    return new PagePromise((cursor) =>
      this.#http.request<TransactionList>(
        { method: "GET", path: "/transactions", query: cursor ? { ...params, cursor } : params },
        options,
      ),
    );
  }

  /** One statement line. */
  async retrieve(transactionId: string, options?: RequestOptions): Promise<Transaction> {
    return this.#http.request({ method: "GET", path: `/transactions/${pathId(transactionId, "transactionId")}` }, options);
  }

  /** The receipt of a line with `receiptAvailable`, as PDF bytes. */
  async receipt(transactionId: string, options?: RequestOptions): Promise<Uint8Array> {
    return this.#http.request(
      {
        method: "GET",
        path: `/transactions/${pathId(transactionId, "transactionId")}/receipt`,
        binary: "application/pdf",
      },
      options,
    );
  }
}

/** `troqpay.statements`: the statement of a period, as a document. */
export class StatementsResource {
  readonly #http: HttpClient;

  constructor(http: HttpClient) {
    this.#http = http;
  }

  /** The statement from `from` to `to` (dates like 2026-12-01), as PDF bytes or, with `format: "xlsx"`, a spreadsheet. */
  async retrieve(params: StatementParams, options?: RequestOptions): Promise<Uint8Array> {
    return this.#http.request(
      {
        method: "GET",
        path: "/statements",
        query: params,
        binary: params?.format === "xlsx" ? SPREADSHEET : "application/pdf",
      },
      options,
    );
  }
}
