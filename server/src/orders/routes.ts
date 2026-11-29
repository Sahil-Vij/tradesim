import { Router, type RequestHandler } from "express";
import type { Redis } from "ioredis";
import type pg from "pg";
import { InsufficientFundsError, withTransaction } from "../ledger.ts";
import { PRICE_DECIMALS, STALE_AFTER_MS } from "../prices/price.ts";
import { latestTick } from "../prices/store.ts";
import { csvLine, CSV_HEADER, findOrders, parseBefore, parseFilter } from "./history.ts";
import { claimKey, requestHash, saveResponse, validKey, type Saved } from "./idempotency.ts";
import { BracketPricesError, cancelOrder, OrderNotOpenError, placePendingOrder, type PendingOrder } from "./pending.ts";
import {
  fillMarketOrder,
  OrderTooSmallError,
  TRADABLE,
  type MarketOrder,
  type Order,
} from "./orders.ts";

export type OrderOptions = { pool: pg.Pool; redis: Redis; requireAuth: RequestHandler; now?: () => number };

// Quantities come in as whole numbers of 10^-8 of a coin, as strings, like every amount in the API.
// Limit, stop, take-profit and stop-loss prices likewise, in 10^-8 of a dollar per coin.
const AMOUNT = /^[1-9]\d{0,17}$/;
const ORDER_ID = /^[1-9]\d{0,17}$/;
const EXPORT_PAGE = 1000;

type Parsed = ({ type: "market" } & MarketOrder) | PendingOrder;

function parseOrder(body: unknown): Parsed | { error: string } {
  const { symbol, side, type = "market", quantity, limitPrice, stopPrice, takeProfitPrice, stopLossPrice } = (body ??
    {}) as Record<string, unknown>;
  if (type !== "market" && type !== "limit" && type !== "stop" && type !== "bracket") {
    return { error: "unsupported_order_type" };
  }
  if (typeof symbol !== "string" || !TRADABLE.has(symbol)) return { error: "unknown_symbol" };
  if (side !== "buy" && side !== "sell") return { error: "invalid_side" };
  if (typeof quantity !== "string" || !AMOUNT.test(quantity)) return { error: "invalid_quantity" };
  if (type === "market") return { type, symbol, side, quantity: BigInt(quantity) };
  if (type === "stop") {
    // A stop buy would fill at an unknown price, so there's no amount of cash to hold for it.
    if (side !== "sell") return { error: "stop_orders_are_sells" };
    if (typeof stopPrice !== "string" || !AMOUNT.test(stopPrice)) return { error: "invalid_stop_price" };
    return { type, symbol, side, quantity: BigInt(quantity), stopPrice: BigInt(stopPrice) };
  }
  if (typeof limitPrice !== "string" || !AMOUNT.test(limitPrice)) return { error: "invalid_limit_price" };
  if (type === "limit") return { type, symbol, side, quantity: BigInt(quantity), limitPrice: BigInt(limitPrice) };

  // A bracket buys, then sells at whichever comes first: the take profit above, or the stop loss below.
  if (side !== "buy") return { error: "bracket_orders_are_buys" };
  if (typeof takeProfitPrice !== "string" || !AMOUNT.test(takeProfitPrice)) return { error: "invalid_take_profit_price" };
  if (typeof stopLossPrice !== "string" || !AMOUNT.test(stopLossPrice)) return { error: "invalid_stop_loss_price" };
  const bracket = {
    type,
    symbol,
    side,
    quantity: BigInt(quantity),
    limitPrice: BigInt(limitPrice),
    takeProfitPrice: BigInt(takeProfitPrice),
    stopLossPrice: BigInt(stopLossPrice),
  } as const;
  if (!(bracket.stopLossPrice < bracket.limitPrice && bracket.limitPrice < bracket.takeProfitPrice)) {
    return { error: "invalid_bracket_prices" };
  }
  return bracket;
}

/** The fields that make two requests "the same order", for the idempotency check. */
function hashOf(order: Parsed): Buffer {
  const fields: Record<string, string> = { symbol: order.symbol, side: order.side, quantity: String(order.quantity) };
  // Market orders keep the fields they always had, so keys saved before limit orders still match.
  if (order.type === "limit") Object.assign(fields, { type: "limit", limitPrice: String(order.limitPrice) });
  if (order.type === "stop") Object.assign(fields, { type: "stop", stopPrice: String(order.stopPrice) });
  if (order.type === "bracket") {
    Object.assign(fields, {
      type: "bracket",
      limitPrice: String(order.limitPrice),
      takeProfitPrice: String(order.takeProfitPrice),
      stopLossPrice: String(order.stopLossPrice),
    });
  }
  return requestHash(fields);
}

const str = (n: bigint | null) => (n === null ? null : String(n));

function orderJson(order: Order) {
  return {
    id: String(order.id),
    symbol: order.symbol,
    side: order.side,
    type: order.type,
    status: order.status,
    quantity: String(order.quantity),
    quantityDecimals: 8,
    ...(order.type === "limit" || order.type === "bracket" ? { limitPrice: str(order.limitPrice) } : {}),
    ...(order.type === "stop" ? { stopPrice: str(order.stopPrice) } : {}),
    ...(order.type === "bracket"
      ? { takeProfitPrice: str(order.takeProfitPrice), stopLossPrice: str(order.stopLossPrice) }
      : {}),
    ...(order.parentId !== null ? { parentId: String(order.parentId) } : {}),
    price: str(order.price),
    priceDecimals: PRICE_DECIMALS,
    total: str(order.total),
    currency: order.currency,
    createdAt: order.createdAt.toISOString(),
    ...(order.type !== "market" ? { closedAt: order.closedAt?.toISOString() ?? null } : {}),
  };
}

export function ordersRouter({ pool, redis, requireAuth, now = Date.now }: OrderOptions): Router {
  const router = Router();

  router.post("/", requireAuth, async (req, res) => {
    const userId: bigint = res.locals.userId;
    const key = req.get("idempotency-key");
    if (!validKey(key)) {
      res.status(400).json({ error: "idempotency_key_required" });
      return;
    }
    const order = parseOrder(req.body);
    if ("error" in order) {
      res.status(400).json({ error: order.error });
      return;
    }

    // A market order needs a fresh price. Read it outside the transaction: it comes from Redis,
    // and holding row locks while waiting on another service makes every other order for this
    // user wait too. A limit or stop order doesn't: it waits for the price to come to it.
    let price: bigint | null = null;
    if (order.type === "market") {
      const tick = await latestTick(redis, order.symbol);
      if (tick && now() - tick.time <= STALE_AFTER_MS) price = tick.price;
    }

    let result: Saved & { replayed?: boolean };
    try {
      result = await withTransaction(pool, async (client) => {
        const claim = await claimKey(client, userId, key, hashOf(order));
        if (claim.kind === "replay") return { ...claim.saved, replayed: true };
        if (claim.kind === "mismatch") return { statusCode: 422, body: { error: "idempotency_key_reused" } };
        // Failures below throw, so the transaction (and the claimed key) rolls back and a retry
        // with the same key runs again. Only an order that was placed is saved.
        let placed: Order;
        if (order.type !== "market") {
          placed = await placePendingOrder(client, userId, order);
        } else {
          if (price === null) throw new StalePriceError();
          placed = await fillMarketOrder(client, userId, order, price);
        }
        const saved = { statusCode: 201, body: { order: orderJson(placed) } };
        await saveResponse(client, userId, key, saved);
        return saved;
      });
    } catch (err) {
      if (err instanceof InsufficientFundsError) {
        res.status(422).json({ error: order.side === "buy" ? "insufficient_funds" : "insufficient_holdings" });
        return;
      }
      if (err instanceof OrderTooSmallError) {
        res.status(422).json({ error: "order_too_small" });
        return;
      }
      if (err instanceof BracketPricesError) {
        res.status(400).json({ error: "invalid_bracket_prices" });
        return;
      }
      if (err instanceof StalePriceError) {
        res.set("retry-after", "1").status(503).json({ error: "price_unavailable" });
        return;
      }
      throw err;
    }
    if (result.replayed) res.set("idempotent-replayed", "true");
    res.status(result.statusCode).json(result.body);
  });

  // GET /api/orders?symbol=BTC&type=limit&status=open|closed|filled|cancelled&from=<ISO>&to=<ISO>
  //   &limit=50&before=<id>, newest first. `next` is the `before` for the following page, or null
  //   on the last one.
  router.get("/", requireAuth, async (req, res) => {
    const filter = parseFilter(req.query);
    if ("error" in filter) return void res.status(400).json({ error: filter.error });
    const limit = req.query.limit === undefined ? 50 : Number(req.query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return void res.status(400).json({ error: "invalid_limit" });
    const before = parseBefore(req.query);
    if (before !== null && typeof before === "object") return void res.status(400).json({ error: before.error });

    const orders = (await findOrders(pool, res.locals.userId, filter, before, limit)).map(orderJson);
    res.json({ orders, next: orders.length === limit ? orders.at(-1)!.id : null });
  });

  // GET /api/orders/export.csv with the same filters: every matching order, newest first. Read
  // a page at a time and streamed, so a long history never sits in memory whole.
  router.get("/export.csv", requireAuth, async (req, res) => {
    const filter = parseFilter(req.query);
    if ("error" in filter) return void res.status(400).json({ error: filter.error });
    res.set({
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="tradesim-orders-${new Date(now()).toISOString().slice(0, 10)}.csv"`,
      "cache-control": "no-store",
    });
    res.write(`${CSV_HEADER}\r\n`);
    let before: bigint | null = null;
    for (;;) {
      const page = await findOrders(pool, res.locals.userId, filter, before, EXPORT_PAGE);
      if (page.length > 0) res.write(page.map((order) => `${csvLine(order)}\r\n`).join(""));
      if (page.length < EXPORT_PAGE) break;
      before = page.at(-1)!.id;
    }
    res.end();
  });

  // Cancelling twice is harmless: the second one gets 409 with the order as it now is.
  router.delete("/:id", requireAuth, async (req, res) => {
    const id = String(req.params.id);
    if (!ORDER_ID.test(id)) {
      res.status(404).json({ error: "order_not_found" });
      return;
    }
    try {
      const order = await withTransaction(pool, (client) => cancelOrder(client, res.locals.userId, BigInt(id)));
      if (!order) {
        res.status(404).json({ error: "order_not_found" });
        return;
      }
      res.json({ order: orderJson(order) });
    } catch (err) {
      if (err instanceof OrderNotOpenError) {
        res.status(409).json({ error: "order_not_open", order: orderJson(err.order) });
        return;
      }
      throw err;
    }
  });

  return router;
}

class StalePriceError extends Error {}
