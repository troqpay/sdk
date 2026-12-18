/**
 * D1 with a query budget. The platform caps D1 queries per invocation; the
 * clock stops taking new work before it gets there.
 */
export class Db {
  used = 0;

  constructor(
    readonly d1: D1Database,
    readonly budget = Number.POSITIVE_INFINITY,
  ) {}

  remaining(): number {
    return this.budget - this.used;
  }

  stmt(sql: string, ...params: unknown[]): D1PreparedStatement {
    return this.d1.prepare(sql).bind(...params.map((value) => (value === undefined ? null : value)));
  }

  async first<T>(sql: string, ...params: unknown[]): Promise<T | null> {
    this.used += 1;
    return this.stmt(sql, ...params).first<T>();
  }

  async all<T>(sql: string, ...params: unknown[]): Promise<T[]> {
    this.used += 1;
    const result = await this.stmt(sql, ...params).all<T>();
    return result.results;
  }

  async run(sql: string, ...params: unknown[]): Promise<D1Result> {
    this.used += 1;
    return this.stmt(sql, ...params).run();
  }

  /** Runs statements in one round trip, in a transaction. Counted one by one. */
  async batch(statements: D1PreparedStatement[]): Promise<D1Result[]> {
    if (statements.length === 0) return [];
    this.used += statements.length;
    return this.d1.batch(statements);
  }
}

/** Collects statements to run together. */
export class Writes {
  readonly statements: D1PreparedStatement[] = [];

  constructor(readonly db: Db) {}

  add(sql: string, ...params: unknown[]): this {
    this.statements.push(this.db.stmt(sql, ...params));
    return this;
  }

  async commit(): Promise<void> {
    await this.db.batch(this.statements.splice(0));
  }

  /** Drops what was collected and not committed (a step that failed halfway). */
  discard(): void {
    this.statements.splice(0);
  }
}
