// One WebSocket to /api/live for the whole page (see docs/design.md, "Prices and live updates").
// Prices arrive for everyone; once the access token is sent, so do this user's fills. While the
// socket is down the hooks fall back to polling, and it reconnects with backoff (1 to 30 seconds,
// full jitter, like the price worker's Binance connection).

import { getAccessToken, onAccessToken, refresh } from "./api.ts";

export type LiveStatus = "connecting" | "open" | "closed";
export type PriceFrame = { type: "price"; symbol: string; price: string; time: number };
export type AccountFrame = { type: "account"; reason: string };
type Frame = PriceFrame | AccountFrame | { type: "auth"; ok: boolean; reason?: string };

type Listener = {
  price?: (frame: PriceFrame) => void;
  account?: (frame: AccountFrame) => void;
  status?: (status: LiveStatus) => void;
};

const listeners = new Set<Listener>();
let socket: WebSocket | null = null;
let status: LiveStatus = "closed";
let attempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let stopTokenWatch: (() => void) | null = null;

function liveUrl(): string {
  const configured = import.meta.env.VITE_LIVE_URL as string | undefined;
  if (configured) return configured;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.host}/api/live`;
}

function setStatus(next: LiveStatus) {
  status = next;
  for (const l of listeners) l.status?.(next);
}

function sendToken(token: string | null) {
  if (socket?.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify(token ? { type: "auth", token } : { type: "logout" }));
}

function open() {
  if (typeof WebSocket === "undefined") return;
  setStatus("connecting");
  const ws = new WebSocket(liveUrl());
  socket = ws;
  ws.onopen = () => {
    attempt = 0;
    setStatus("open");
    sendToken(getAccessToken());
  };
  ws.onmessage = (event) => {
    let frame: Frame;
    try {
      frame = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (frame.type === "price") for (const l of listeners) l.price?.(frame);
    else if (frame.type === "account") for (const l of listeners) l.account?.(frame);
    // The token the socket signed in with ran out: get a new one the way a request would.
    else if (frame.type === "auth" && !frame.ok && frame.reason === "expired") {
      refresh().then((ok) => ok && sendToken(getAccessToken()));
    }
  };
  ws.onclose = () => {
    if (socket !== ws) return;
    socket = null;
    setStatus("closed");
    if (listeners.size === 0) return;
    const delay = Math.random() * Math.min(30_000, 1_000 * 2 ** attempt++);
    retryTimer = setTimeout(open, delay);
  };
}

function shutDown() {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  stopTokenWatch?.();
  stopTokenWatch = null;
  const ws = socket;
  socket = null;
  ws?.close();
  attempt = 0;
  status = "closed";
}

/**
 * Listens to the live socket, opening it with the first listener and closing it after the last.
 * Returns the function that stops listening.
 */
export function subscribeLive(listener: Listener): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    stopTokenWatch = onAccessToken(sendToken);
    open();
  } else {
    listener.status?.(status);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) shutDown();
  };
}
