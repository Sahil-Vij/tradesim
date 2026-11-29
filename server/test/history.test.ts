import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { Redis } from "ioredis";
import type pg from "pg";
import { createApp } from "../src/app.ts";
import { migrate } from "../src/db/migrate.ts";
import { csvLine, parseFilter } from "../src/orders/history.ts";
import type { Order } from "../src/orders/orders.ts";
import { saveTick } from "../src/prices/store.ts";
import { createTestPool, skipWithoutDb } from "./db.ts";
import { createTestRedis, skipWithoutRedis } from "./redis.ts";

const usd = (dollars: bigint) => dollars * 100_000_000n; // a price of $d in 10^-8 units

test("parseFilter accepts the filters and refuses bad ones", () => {
  assert.deepEqual(parseFilter({}), { symbol: null, type: null, status: "all", from: null, to: null });
  assert.deepEqual(parseFilter({ symbol: "", status: "" }), { symbol: null, type: null, status: "all", from: null, to: null });
  const f = parseFilter({ symbol: "BTC", type: "stop", status: "filled", from: "2026-11-28T18:30:00.000Z" });
  assert.deepEqual(f, { symbol: "BTC", type: "stop", status: "filled", from: new Date("2026-11-28T18:30:00Z"), to: null });
  assert.deepEqual(parseFilter({ symbol: "XYZ" }), { error: "unknown_symbol" });
  assert.deepEqual(parseFilter({ type: "trailing" }), { error: "invalid_type" });
  assert.deepEqual(parseFilter({ status: "pending" }), { error: "invalid_status" });
  // A bare date has no time zone, so which midnight it means is a guess. Only timestamps.
  assert.deepEqual(parseFilter({ from: "2026-11-28" }), { error: "invalid_from" });
  assert.deepEqual(parseFilter({ to: "yesterday" }), { error: "invalid_to" });
  assert.deepEqual(parseFilter({ from: "2026-11-29T00:00:00Z", to: "2026-11-29T00:00:00Z" }), { error: "invalid_range" });
});

test("csvLine writes plain decimals, ISO times and blanks, nothing a spreadsheet could run", () => {
  const order: Order = {
    id: 42n,
    symbol: "DOGE",
    side: "buy",
    type: "market",
    status: "filled",
    quantity: 100_000_000_000n, // 1,000 DOGE
    limitPrice: null,
    stopPrice: null,
    takeProfitPrice: null,
    stopLossPrice: null,
    parentId: null,
    price: 5_924_000n,
    total: 5_924n,
    currency: "USD",
    createdAt: new Date("2026-11-29T03:00:00.123Z"),
    closedAt: null,
  };
  assert.equal(
    csvLine(order),
    "42,2026-11-29T03:00:00.123Z,2026-11-29T03:00:00.123Z,DOGE,buy,market,filled,1000.00000000,,,,,0.05924000,59.24,USD,",
  );
  const child = { ...order, id: 43n, type: "stop" as const, side: "sell" as const, status: "open" as const, stopPrice: 1n, price: null, total: null, parentId: 7n };
  assert.equal(csvLine(child), "43,2026-11-29T03:00:00.123Z,,DOGE,sell,stop,open,1000.00000000,,0.00000001,,,,,USD,7");
  for (const field of csvLine(child).split(",")) assert.doesNotMatch(field, /^[=+\-@]/);
});

describe("order history", { skip: skipWithoutDb || skipWithoutRedis }, () => {
  let pool: pg.Pool;
  let drop: () => Promise<void>;
  let redis: Redis;
  let cleanup: () => Promise<void>;
  let server: Server;
  let base: string;
  let users = 0;

  before(async () => {
    ({ pool, drop } = await createTestPool());
    await migrate(pool);
    ({ redis, cleanup } = createTestRedis());
    server = createApp({ pool, redis, jwtSecret: "j".repeat(32), secureCookies: false }).listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all([drop(), cleanup()]);
  });

  async function trader(): Promise<string> {
    const res = await fetch(`${base}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `history${++users}@example.com`, password: "long enough" }),
    });
    return (await res.json()).accessToken;
  }
  async function place(token: string, body: object): Promise<string> {
    const res = await fetch(`${base}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 201);
    return (await res.json()).order.id;
  }
  const get = (token: string, path: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const ids = async (token: string, query: string) =>
    ((await (await get(token, `/api/orders${query}`)).json()).orders as Array<{ id: string }>).map((o) => o.id);

  /**
   * One trader with a spread of orders, placed on three different days:
   * a = BTC market buy (filled), b = DOGE market buy (filled), c = BTC limit buy (open),
   * d = BTC limit buy (cancelled), e = BTC stop sell (open).
   */
  async function history() {
    const now = Date.now();
    await saveTick(redis, { symbol: "BTC", price: usd(1_000n), time: now });
    await saveTick(redis, { symbol: "DOGE", price: 5_924_000n, time: now });
    const token = await trader();
    const a = await place(token, { symbol: "BTC", side: "buy", quantity: "200000000" });
    const b = await place(token, { symbol: "DOGE", side: "buy", quantity: "100000000000" });
    const c = await place(token, { symbol: "BTC", side: "buy", type: "limit", quantity: "100000000", limitPrice: String(usd(500n)) });
    const d = await place(token, { symbol: "BTC", side: "buy", type: "limit", quantity: "100000000", limitPrice: String(usd(400n)) });
    await fetch(`${base}/api/orders/${d}`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } });
    const e = await place(token, { symbol: "BTC", side: "sell", type: "stop", quantity: "100000000", stopPrice: String(usd(300n)) });
    const day = (id: string, at: string) => pool.query("UPDATE orders SET created_at = $2 WHERE id = $1", [id, at]);
    await day(a, "2026-11-27T10:00:00Z");
    await day(b, "2026-11-28T10:00:00Z");
    await day(c, "2026-11-28T20:00:00Z");
    await day(d, "2026-11-29T01:00:00Z");
    await day(e, "2026-11-29T02:00:00Z");
    return { token, a, b, c, d, e };
  }

  test("filters by coin, type, status and time, and combines them", async () => {
    const { token, a, b, c, d, e } = await history();
    assert.deepEqual(await ids(token, ""), [e, d, c, b, a]);
    assert.deepEqual(await ids(token, "?symbol=DOGE"), [b]);
    assert.deepEqual(await ids(token, "?type=limit"), [d, c]);
    assert.deepEqual(await ids(token, "?type=market"), [b, a]);
    assert.deepEqual(await ids(token, "?status=open"), [e, c]);
    assert.deepEqual(await ids(token, "?status=closed"), [d, b, a]);
    assert.deepEqual(await ids(token, "?status=filled"), [b, a]);
    assert.deepEqual(await ids(token, "?status=cancelled"), [d]);
    // 28 Nov in India is 27 Nov 18:30 to 28 Nov 18:30 UTC: b is in, c (20:00 UTC) is the 29th there.
    assert.deepEqual(await ids(token, "?from=2026-11-27T18:30:00.000Z&to=2026-11-28T18:30:00.000Z"), [b]);
    assert.deepEqual(await ids(token, "?from=2026-11-28T10:00:00Z"), [e, d, c, b], "from is inclusive");
    assert.deepEqual(await ids(token, "?to=2026-11-28T10:00:00Z"), [a], "to is exclusive");
    assert.deepEqual(await ids(token, "?symbol=BTC&status=closed&from=2026-11-28T00:00:00Z"), [d]);
  });

  test("filters and paging work together", async () => {
    const { token, c, d, e } = await history();
    const first = await (await get(token, "/api/orders?symbol=BTC&type=limit&limit=1")).json();
    assert.deepEqual(first.orders.map((o: { id: string }) => o.id), [d]);
    assert.equal(first.next, d);
    const second = await (await get(token, `/api/orders?symbol=BTC&type=limit&limit=1&before=${first.next}`)).json();
    assert.deepEqual(second.orders.map((o: { id: string }) => o.id), [c]);
    assert.ok(!second.orders.some((o: { id: string }) => o.id === e));
  });

  test("the CSV export has a header and every matching order, as a download", async () => {
    const { token, a, b } = await history();
    const res = await get(token, "/api/orders/export.csv?status=filled");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.match(res.headers.get("content-disposition")!, /^attachment; filename="tradesim-orders-\d{4}-\d{2}-\d{2}\.csv"$/);
    const lines = (await res.text()).split("\r\n");
    assert.equal(lines.at(-1), "", "ends with a line break");
    assert.equal(lines[0], "id,placed_at,closed_at,symbol,side,type,status,quantity,limit_price,stop_price,take_profit_price,stop_loss_price,fill_price,total,currency,bracket_id");
    assert.deepEqual(lines.slice(1, -1).map((l) => l.split(",")[0]), [b, a]);
    assert.equal(lines[2], `${a},2026-11-27T10:00:00.000Z,2026-11-27T10:00:00.000Z,BTC,buy,market,filled,2.00000000,,,,,1000.00000000,2000.00,USD,`);
  });

  test("the export goes past one page and leaves other people's orders out", async () => {
    const now = Date.now();
    await saveTick(redis, { symbol: "BTC", price: usd(1_000n), time: now });
    const token = await trader();
    const other = await trader();
    await place(other, { symbol: "BTC", side: "buy", quantity: "100000000" });
    // 1,001 orders straight into the table: more than one 1,000-row page, without 1,001 requests.
    const { rows } = await pool.query("SELECT id FROM users ORDER BY id DESC LIMIT 2");
    const userId = rows[1].id;
    await pool.query(
      `INSERT INTO orders (user_id, symbol, side, type, status, quantity, price, total, currency, entry_id)
       SELECT $1, 'BTC', 'buy', 'market', 'filled', 1000000, $2, 1000, 'USD', (SELECT max(id) FROM journal_entries)
       FROM generate_series(1, 1001)`,
      [userId, usd(1_000n)],
    );
    const text = await (await get(token, "/api/orders/export.csv")).text();
    const lines = text.split("\r\n").slice(1, -1);
    assert.equal(lines.length, 1001);
    assert.equal(new Set(lines.map((l) => l.split(",")[0])).size, 1001, "no order twice across the page boundary");
  });

  test("the export checks its filters and needs a signed-in user", async () => {
    const token = await trader();
    const res = await get(token, "/api/orders/export.csv?type=trailing");
    assert.equal(res.status, 400);
    assert.deepEqual(await res.json(), { error: "invalid_type" });
    assert.equal((await fetch(`${base}/api/orders/export.csv`)).status, 401);
  });
});
