import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { Redis } from "ioredis";
import { WebSocketServer, type WebSocket } from "ws";
import { readAccessToken } from "../auth/tokens.ts";
import { TICKS_CHANNEL } from "../prices/store.ts";
import { ACCOUNT_CHANNEL_PREFIX } from "./events.ts";

// See docs/design.md, "Prices and live updates". The browser opens one socket to /api/live.
// Prices are public, so every socket gets every tick. After the browser sends its access token,
// the socket also hears about that user's orders filling, which happens in the order worker,
// far from any request the page made. One Redis subscriber per API process serves every socket.

export const LIVE_PATH = "/api/live";
const HEARTBEAT_MS = 30_000;

export type LiveGatewayOptions = {
  server: Server;
  redisUrl: string;
  jwtSecret: string;
  now?: () => number;
  heartbeatMs?: number;
  /** Channel names, so tests running side by side don't hear each other. */
  ticksChannel?: string;
  accountChannelPrefix?: string;
};

type Client = {
  socket: WebSocket;
  userId: bigint | null;
  expiresAt: number;
  alive: boolean;
};

export type LiveGateway = {
  /** Resolves once the Redis subscriptions are in place. */
  ready: Promise<void>;
  close: () => Promise<void>;
};

export function attachLiveGateway(options: LiveGatewayOptions): LiveGateway {
  const {
    server,
    redisUrl,
    jwtSecret,
    now = Date.now,
    heartbeatMs = HEARTBEAT_MS,
    ticksChannel = TICKS_CHANNEL,
    accountChannelPrefix = ACCOUNT_CHANNEL_PREFIX,
  } = options;
  // Small frames only: the browser sends nothing bigger than a token.
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 });
  const clients = new Set<Client>();
  const subscriber = new Redis(redisUrl);

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (path !== LIVE_PATH) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  };
  server.on("upgrade", onUpgrade);

  wss.on("connection", (socket: WebSocket) => {
    const client: Client = { socket, userId: null, expiresAt: 0, alive: true };
    clients.add(client);
    socket.on("pong", () => {
      client.alive = true;
    });
    socket.on("message", (data) => {
      handleMessage(client, data.toString()).catch(() => {});
    });
    socket.on("close", () => clients.delete(client));
    socket.on("error", () => socket.terminate());
  });

  async function handleMessage(client: Client, raw: string) {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof message !== "object" || message === null) return;
    const { type, token } = message as { type?: unknown; token?: unknown };
    if (type === "auth" && typeof token === "string") {
      const claims = await readAccessToken(token, jwtSecret, now());
      client.userId = claims?.userId ?? null;
      client.expiresAt = claims?.expiresAt ?? 0;
      send(client.socket, { type: "auth", ok: claims !== null });
    } else if (type === "logout") {
      client.userId = null;
      client.expiresAt = 0;
    }
  }

  // A socket stays signed in only as long as its token would be accepted by a request. Past that,
  // the browser is told to send a fresh one, which it gets the same way a request would.
  function stillSignedIn(client: Client): boolean {
    if (client.userId === null) return false;
    if (now() < client.expiresAt) return true;
    client.userId = null;
    send(client.socket, { type: "auth", ok: false, reason: "expired" });
    return false;
  }

  subscriber.on("message", (channel: string, message: string) => {
    if (channel !== ticksChannel) return;
    let tick: { symbol: string; price: string; time: number };
    try {
      tick = JSON.parse(message);
    } catch {
      return;
    }
    const frame = JSON.stringify({ type: "price", symbol: tick.symbol, price: tick.price, time: tick.time });
    for (const client of clients) sendRaw(client.socket, frame);
  });

  subscriber.on("pmessage", (_pattern: string, channel: string, message: string) => {
    const id = channel.slice(accountChannelPrefix.length);
    if (!/^\d+$/.test(id)) return;
    const userId = BigInt(id);
    let event: unknown;
    try {
      event = JSON.parse(message);
    } catch {
      return;
    }
    const frame = JSON.stringify({ type: "account", ...(event as object) });
    for (const client of clients) {
      if (client.userId === userId && stillSignedIn(client)) sendRaw(client.socket, frame);
    }
  });

  const ready = Promise.all([
    subscriber.subscribe(ticksChannel),
    subscriber.psubscribe(`${accountChannelPrefix}*`),
  ]).then(() => undefined);
  // Callers that never await `ready` shouldn't crash the process on a Redis hiccup at start.
  ready.catch(() => {});

  // A browser that vanished without closing (a laptop lid, a dropped network) never sends a close
  // frame. Pinging finds it: no pong by the next round and the socket is dropped.
  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.socket.terminate();
        clients.delete(client);
        continue;
      }
      client.alive = false;
      client.socket.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  return {
    ready,
    close: async () => {
      clearInterval(heartbeat);
      server.off("upgrade", onUpgrade);
      for (const client of clients) client.socket.terminate();
      clients.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await subscriber.quit().catch(() => {});
    },
  };
}

function send(socket: WebSocket, message: object) {
  sendRaw(socket, JSON.stringify(message));
}

function sendRaw(socket: WebSocket, frame: string) {
  if (socket.readyState === socket.OPEN) socket.send(frame);
}
