import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { Redis } from "ioredis";
import type pg from "pg";
import { WebSocket } from "ws";
import { createApp } from "../src/app.ts";
import { signAccessToken } from "../src/auth/tokens.ts";
import { migrate } from "../src/db/migrate.ts";
import { publishFills } from "../src/live/events.ts";
import { attachLiveGateway, LIVE_PATH, type LiveGateway } from "../src/live/gateway.ts";
import { matchTick } from "../src/orders/pending.ts";
import { saveTick } from "../src/prices/store.ts";
import { createTestPool, skipWithoutDb } from "./db.ts";
import { createTestRedis, REDIS_URL, skipWithoutRedis } from "./redis.ts";

const JWT_SECRET = "w".repeat(32);
const usd = (dollars: bigint) => dollars * 100_000_000n;
const coins = (n: bigint) => n * 100_000_000n;

type Frame = { type: string; [key: string]: unknown };

/** A browser stand-in: every frame it receives is kept, and `next` waits for one that matches. */
async function connect(url: string) {
  const socket = new WebSocket(url);
  const frames: Frame[] = [];
  const waiters: Array<{ match: (f: Frame) => boolean; resolve: (f: Frame) => void }> = [];
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString()) as Frame;
    frames.push(frame);
    for (const w of [...waiters]) {
      if (w.match(frame)) {
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve(frame);
      }
    }
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return {
    socket,
    frames,
    send: (message: object) => socket.send(JSON.stringify(message)),
    next(match: (f: Frame) => boolean, ms = 3_000): Promise<Frame> {
      const seen = frames.find(match);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for a frame")), ms);
        waiters.push({ match, resolve: (f) => (clearTimeout(timer), resolve(f)) });
      });
    },
    close: () => socket.close(),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

describe("live gateway", { skip: skipWithoutRedis }, () => {
  let server: Server;
  let live: LiveGateway;
  let url: string;
  let publisher: Redis;
  let clock = Date.now();
  const id = randomBytes(6).toString("hex");
  const ticksChannel = `test:${id}:ticks`;
  const accountChannelPrefix = `test:${id}:account:`;

  before(async () => {
    const { createServer } = await import("node:http");
    server = createServer((_req, res) => res.end()).listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    live = attachLiveGateway({
      server,
      redisUrl: REDIS_URL!,
      jwtSecret: JWT_SECRET,
      now: () => clock,
      ticksChannel,
      accountChannelPrefix,
    });
    await live.ready;
    publisher = new Redis(REDIS_URL!);
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}${LIVE_PATH}`;
  });
  after(async () => {
    await live.close();
    await publisher.quit();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("every socket gets every price tick, signed in or not", async () => {
    const a = await connect(url);
    const b = await connect(url);
    try {
      await publisher.publish(ticksChannel, JSON.stringify({ symbol: "BTC", price: "6000000000000", time: 1 }));
      for (const s of [a, b]) {
        assert.deepEqual(await s.next((f) => f.type === "price"), {
          type: "price",
          symbol: "BTC",
          price: "6000000000000",
          time: 1,
        });
      }
    } finally {
      a.close();
      b.close();
    }
  });

  test("account events reach only the signed-in owner", async () => {
    const owner = await connect(url);
    const stranger = await connect(url);
    const anonymous = await connect(url);
    try {
      owner.send({ type: "auth", token: await signAccessToken(7n, JWT_SECRET, clock) });
      stranger.send({ type: "auth", token: await signAccessToken(8n, JWT_SECRET, clock) });
      await owner.next((f) => f.type === "auth" && f.ok === true);
      await stranger.next((f) => f.type === "auth" && f.ok === true);

      await publisher.publish(`${accountChannelPrefix}7`, JSON.stringify({ reason: "fill" }));
      assert.deepEqual(await owner.next((f) => f.type === "account"), { type: "account", reason: "fill" });
      await settle();
      assert.equal(stranger.frames.some((f) => f.type === "account"), false);
      assert.equal(anonymous.frames.some((f) => f.type === "account"), false);
    } finally {
      owner.close();
      stranger.close();
      anonymous.close();
    }
  });

  test("a forged token is refused and hears nothing private", async () => {
    const s = await connect(url);
    try {
      s.send({ type: "auth", token: await signAccessToken(7n, "z".repeat(32), clock) });
      assert.equal((await s.next((f) => f.type === "auth")).ok, false);
      await publisher.publish(`${accountChannelPrefix}7`, JSON.stringify({ reason: "fill" }));
      await settle();
      assert.equal(s.frames.some((f) => f.type === "account"), false);
    } finally {
      s.close();
    }
  });

  test("once the token runs out the socket is asked for a new one instead of getting events", async () => {
    const s = await connect(url);
    const start = clock;
    try {
      s.send({ type: "auth", token: await signAccessToken(9n, JWT_SECRET, start) });
      await s.next((f) => f.type === "auth" && f.ok === true);
      clock = start + 16 * 60 * 1000; // past the 15-minute access token
      await publisher.publish(`${accountChannelPrefix}9`, JSON.stringify({ reason: "fill" }));
      assert.deepEqual(await s.next((f) => f.type === "auth" && f.ok === false), {
        type: "auth",
        ok: false,
        reason: "expired",
      });
      assert.equal(s.frames.some((f) => f.type === "account"), false);

      // A fresh token signs it back in.
      s.send({ type: "auth", token: await signAccessToken(9n, JWT_SECRET, clock) });
      await s.next((f) => f.type === "auth" && f.ok === true && s.frames.filter((x) => x.type === "auth").length === 3);
      await publisher.publish(`${accountChannelPrefix}9`, JSON.stringify({ reason: "fill" }));
      await s.next((f) => f.type === "account");
    } finally {
      clock = start;
      s.close();
    }
  });

  test("junk from the browser is ignored, not fatal", async () => {
    const s = await connect(url);
    try {
      s.socket.send("{not json");
      s.send({ type: "auth" }); // no token
      s.send({ type: "something else" });
      await publisher.publish(ticksChannel, JSON.stringify({ symbol: "ETH", price: "1", time: 2 }));
      await s.next((f) => f.type === "price" && f.symbol === "ETH");
    } finally {
      s.close();
    }
  });

  test("other paths can't open a socket", async () => {
    const wrong = url.replace(LIVE_PATH, "/api/elsewhere");
    await assert.rejects(connect(wrong));
  });
});

describe("fills reach the page", { skip: skipWithoutDb || skipWithoutRedis }, () => {
  let pool: pg.Pool;
  let drop: () => Promise<void>;
  let redis: Redis;
  let cleanup: () => Promise<void>;
  let server: Server;
  let live: LiveGateway;
  let base: string;
  const accountChannelPrefix = `test:${randomBytes(6).toString("hex")}:account:`;

  before(async () => {
    ({ pool, drop } = await createTestPool());
    await migrate(pool);
    ({ redis, cleanup } = createTestRedis());
    server = createApp({ pool, redis, jwtSecret: JWT_SECRET, secureCookies: false }).listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    live = attachLiveGateway({ server, redisUrl: REDIS_URL!, jwtSecret: JWT_SECRET, accountChannelPrefix });
    await live.ready;
    base = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await live.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all([drop(), cleanup()]);
  });

  test("a limit buy filled by the order worker is pushed to its owner's open page", async () => {
    await saveTick(redis, { symbol: "BTC", price: usd(1_000n), time: Date.now() });
    const signup = await fetch(`http://${base}/api/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "live@example.com", password: "long enough" }),
    });
    const { accessToken } = await signup.json();
    const placed = await fetch(`http://${base}/api/orders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${accessToken}`,
        "idempotency-key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        symbol: "BTC",
        side: "buy",
        type: "limit",
        quantity: String(coins(1n)),
        limitPrice: String(usd(900n)),
      }),
    });
    assert.equal(placed.status, 201);

    const page = await connect(`ws://${base}${LIVE_PATH}`);
    try {
      page.send({ type: "auth", token: accessToken });
      await page.next((f) => f.type === "auth" && f.ok === true);

      // What the order worker does with a tick that crosses the limit.
      const filled = await matchTick(pool, { symbol: "BTC", price: usd(890n), time: Date.now() + 1_000 });
      assert.equal(filled.length, 1);
      const plain = new Redis(REDIS_URL!);
      try {
        await publishFills(plain, pool, filled.map((o) => o.id), accountChannelPrefix);
      } finally {
        await plain.quit();
      }
      assert.deepEqual(await page.next((f) => f.type === "account"), { type: "account", reason: "fill" });
    } finally {
      page.close();
    }
  });
});
