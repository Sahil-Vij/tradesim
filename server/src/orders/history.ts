import type pg from "pg";
import { ORDER_COLUMNS, toOrder, TRADABLE, type Order } from "./orders.ts";

// Order history: the filters GET /api/orders and its CSV export share, and the CSV itself.

const ORDER_ID = /^[1-9]\d{0,17}$/;
const TYPES = new Set(["market", "limit", "stop", "bracket"]);
// "closed" is filled or cancelled: everything that's done waiting.
const STATUSES = new Set(["all", "open", "closed", "filled", "cancelled"]);

export type HistoryFilter = {
  symbol: string | null;
  type: string | null;
  status: string;
  /** Placed at or after this time. */
  from: Date | null;
  /** Placed before this time. */
  to: Date | null;
};

type Query = Record<string, unknown>;

function one(query: Query, name: string): string | null {
  const value = query[name];
  return value === undefined || value === "" ? null : String(value);
}

/**
 * Reads the filters from a query string. `from` and `to` are full timestamps, not dates: which
 * midnight a "day" starts at depends on the person's time zone, and only the browser knows it.
 */
export function parseFilter(query: Query): HistoryFilter | { error: string } {
  const symbol = one(query, "symbol");
  const type = one(query, "type");
  const status = one(query, "status") ?? "all";
  if (symbol !== null && !TRADABLE.has(symbol)) return { error: "unknown_symbol" };
  if (type !== null && !TYPES.has(type)) return { error: "invalid_type" };
  if (!STATUSES.has(status)) return { error: "invalid_status" };
  const times: Array<Date | null> = [];
  for (const name of ["from", "to"]) {
    const text = one(query, name);
    const time = text === null ? null : new Date(text);
    if (time !== null && (Number.isNaN(time.getTime()) || !/^\d{4}-\d{2}-\d{2}T/.test(text!))) {
      return { error: `invalid_${name}` };
    }
    times.push(time);
  }
  const [from = null, to = null] = times;
  if (from && to && from >= to) return { error: "invalid_range" };
  return { symbol, type, status, from, to };
}

export function parseBefore(query: Query): bigint | null | { error: string } {
  const before = one(query, "before");
  if (before === null) return null;
  return ORDER_ID.test(before) ? BigInt(before) : { error: "invalid_before" };
}

/**
 * A page of a user's orders matching `filter`, newest first, all with ids below `before`.
 * Paging by id: ids come from one sequence, so they run in the order orders were placed and
 * never tie, and (user_id, id) is indexed.
 */
export async function findOrders(
  db: pg.Pool | pg.ClientBase,
  userId: bigint,
  filter: HistoryFilter,
  before: bigint | null,
  limit: number,
): Promise<Order[]> {
  const { rows } = await db.query(
    `SELECT ${ORDER_COLUMNS} FROM orders
     WHERE user_id = $1
       AND ($2::bigint IS NULL OR id < $2)
       AND ($3::text IS NULL OR symbol = $3)
       AND ($4::text IS NULL OR type = $4)
       AND CASE $5::text
             WHEN 'all' THEN true
             WHEN 'closed' THEN status <> 'open'
             ELSE status = $5
           END
       AND ($6::timestamptz IS NULL OR created_at >= $6)
       AND ($7::timestamptz IS NULL OR created_at < $7)
     ORDER BY id DESC
     LIMIT $8`,
    [userId, before, filter.symbol, filter.type, filter.status, filter.from, filter.to, limit],
  );
  return rows.map(toOrder);
}

/** 10^-8 units as a plain decimal with all 8 places, which spreadsheets read as a number. */
function decimal(units: bigint | null, places: number): string {
  if (units === null) return "";
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(places + 1, "0");
  return `${negative ? "-" : ""}${digits.slice(0, -places)}.${digits.slice(-places)}`;
}

export const CSV_HEADER = [
  "id",
  "placed_at",
  "closed_at",
  "symbol",
  "side",
  "type",
  "status",
  "quantity",
  "limit_price",
  "stop_price",
  "take_profit_price",
  "stop_loss_price",
  "fill_price",
  "total",
  "currency",
  "bracket_id",
].join(",");

/**
 * One order as a CSV line. Every field is a number, an enum, a timestamp or empty, so none of
 * them needs quoting, and none can start with = + - @ and be run as a spreadsheet formula
 * (quantities and prices are never negative).
 */
export function csvLine(order: Order): string {
  return [
    String(order.id),
    order.createdAt.toISOString(),
    order.closedAt?.toISOString() ?? (order.type === "market" ? order.createdAt.toISOString() : ""),
    order.symbol,
    order.side,
    order.type,
    order.status,
    decimal(order.quantity, 8),
    decimal(order.limitPrice, 8),
    decimal(order.stopPrice, 8),
    decimal(order.takeProfitPrice, 8),
    decimal(order.stopLossPrice, 8),
    decimal(order.price, 8),
    decimal(order.total, 2),
    order.currency,
    order.parentId === null ? "" : String(order.parentId),
  ].join(",");
}
