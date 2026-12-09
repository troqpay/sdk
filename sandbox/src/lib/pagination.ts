import { z } from "zod";

import { invalid } from "./errors";

/** Lists are newest first; the cursor is the rowid of the last item seen. */
export const pageQuery = {
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().max(200).optional(),
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
};

export function decodeCursor(cursor: string | undefined): number | null {
  if (!cursor) return null;
  const match = /^c([0-9]+)$/u.exec(cursor);
  if (!match) throw invalid("invalid_request", "The query has invalid parameters.", [
    { field: "cursor", code: "invalid_cursor", message: "Use the nextCursor of the previous page." },
  ]);
  return Number(match[1]);
}

export function encodeCursor(rowid: number): string {
  return `c${rowid}`;
}

/** Builds WHERE parts for account, cursor and creation time. */
export function pageFilters(
  accountId: string,
  query: { cursor?: string | undefined; from?: string | undefined; to?: string | undefined },
): { where: string[]; params: unknown[] } {
  const where = ["account_id = ?"];
  const params: unknown[] = [accountId];
  const cursor = decodeCursor(query.cursor);
  if (cursor !== null) {
    where.push("rowid < ?");
    params.push(cursor);
  }
  if (query.from) {
    where.push("created_at >= ?");
    params.push(Date.parse(query.from));
  }
  if (query.to) {
    where.push("created_at < ?");
    params.push(Date.parse(query.to));
  }
  return { where, params };
}

export function page<T extends { rowid: number }, R>(rows: T[], limit: number, map: (row: T) => R) {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return {
    data: items.map(map),
    nextCursor: rows.length > limit && last ? encodeCursor(last.rowid) : null,
  };
}
