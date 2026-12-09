import { TroqPayError } from "./errors.js";

/** One page of a list. `nextCursor` is null on the last page. */
export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

/**
 * What every `list` call returns. Await it for one page, or iterate it with
 * `for await` to get every item, page after page:
 *
 * ```ts
 * const page = await troqpay.deposits.list({ limit: 10 });
 * for await (const deposit of troqpay.deposits.list({ status: "completed" })) {
 *   console.log(deposit.id);
 * }
 * ```
 *
 * Nothing is requested until you await or iterate it.
 */
export class PagePromise<T> implements PromiseLike<Page<T>>, AsyncIterable<T> {
  readonly #fetchPage: (cursor: string | undefined) => Promise<Page<T>>;
  #firstPage: Promise<Page<T>> | undefined;

  constructor(fetchPage: (cursor: string | undefined) => Promise<Page<T>>) {
    this.#fetchPage = fetchPage;
  }

  #first(): Promise<Page<T>> {
    this.#firstPage ??= this.#fetchPage(undefined);
    return this.#firstPage;
  }

  then<Fulfilled = Page<T>, Rejected = never>(
    onfulfilled?: ((page: Page<T>) => Fulfilled | PromiseLike<Fulfilled>) | null,
    onrejected?: ((reason: unknown) => Rejected | PromiseLike<Rejected>) | null,
  ): Promise<Fulfilled | Rejected> {
    return this.#first().then(onfulfilled, onrejected);
  }

  catch<Rejected = never>(
    onrejected?: ((reason: unknown) => Rejected | PromiseLike<Rejected>) | null,
  ): Promise<Page<T> | Rejected> {
    return this.#first().catch(onrejected);
  }

  finally(onfinally?: (() => void) | null): Promise<Page<T>> {
    return this.#first().finally(onfinally);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    let page = await this.#first();
    let cursor: string | undefined;
    for (;;) {
      yield* page.data;
      if (!page.nextCursor) return;
      if (page.nextCursor === cursor) throw new TroqPayError("The API returned the same page cursor twice.");
      cursor = page.nextCursor;
      page = await this.#fetchPage(cursor);
    }
  }
}
