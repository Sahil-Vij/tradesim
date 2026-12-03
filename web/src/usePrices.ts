import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Price } from "./api.ts";
import { subscribeLive, type LiveStatus, type PriceFrame } from "./live.ts";

export type LivePrice = Price & {
  direction: "up" | "down" | null;
  /** Bumps each time the price changes, so a cell can replay its highlight. */
  changes: number;
  /** Prices seen since the page opened, oldest first, for the sparkline. Display only. */
  history: number[];
};

const HISTORY = 120;
/** Same as the server's STALE_AFTER_MS: a price with no tick for this long is shown as old. */
const STALE_AFTER_MS = 10_000;
/** Ticks for several symbols land within a few ms of each other; draw them as one update. */
const BATCH_MS = 50;

type Latest = { price: Price; receivedAt: number };

/**
 * Live prices. Ticks are pushed over the WebSocket; while it is down, this polls GET /api/prices
 * instead, so the page never goes blank. Each price remembers its last move and recent history.
 */
export function usePrices(intervalMs = 1000): { prices: LivePrice[]; error: boolean; live: LiveStatus } {
  const [prices, setPrices] = useState<LivePrice[]>([]);
  const [error, setError] = useState(false);
  const [live, setLive] = useState<LiveStatus>("closed");
  const latest = useRef(new Map<string, Latest>());
  const last = useRef(new Map<string, { price: bigint; direction: LivePrice["direction"]; changes: number; history: number[] }>());
  const batch = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Ages keep counting between ticks: the server's age when it was read, plus the time since.
  const render = useCallback(() => {
    const now = Date.now();
    const current = [...latest.current.values()]
      .map(({ price, receivedAt }) => {
        const ageMs = price.ageMs + Math.max(0, now - receivedAt);
        return { ...price, ageMs, stale: ageMs > STALE_AFTER_MS };
      })
      .sort((a, b) => a.symbol.localeCompare(b.symbol));
    setPrices(
      current.map((p) => {
        const price = BigInt(p.price);
        const before = last.current.get(p.symbol);
        const moved = before !== undefined && before.price !== price;
        const direction = moved ? (price > before.price ? "up" : "down") : (before?.direction ?? null);
        const changes = (before?.changes ?? 0) + (moved ? 1 : 0);
        const history = moved || !before ? [...(before?.history ?? []), Number(price)].slice(-HISTORY) : before.history;
        last.current.set(p.symbol, { price, direction, changes, history });
        return { ...p, direction, changes, history };
      }),
    );
  }, []);

  const load = useCallback(async () => {
    const body = await api<{ prices: Price[] }>("/api/prices");
    const at = Date.now();
    for (const p of body.prices) latest.current.set(p.symbol, { price: p, receivedAt: at });
    render();
  }, [render]);

  useEffect(() => {
    const onPrice = (frame: PriceFrame) => {
      const before = latest.current.get(frame.symbol)?.price;
      // A tick is as fresh as it gets the moment it arrives.
      latest.current.set(frame.symbol, {
        price: {
          symbol: frame.symbol,
          quote: before?.quote ?? "USD",
          decimals: before?.decimals ?? 8,
          price: frame.price,
          time: new Date(frame.time).toISOString(),
          ageMs: 0,
          stale: false,
        },
        receivedAt: Date.now(),
      });
      batch.current ??= setTimeout(() => {
        batch.current = null;
        render();
      }, BATCH_MS);
    };
    const stop = subscribeLive({ price: onPrice, status: setLive });
    return () => {
      stop();
      if (batch.current) clearTimeout(batch.current);
      batch.current = null;
    };
  }, [render]);

  useEffect(() => {
    let cancelled = false;
    const poll = () =>
      load()
        .then(() => !cancelled && setError(false))
        .catch(() => !cancelled && setError(true));
    // One read either way, so the list is complete before the first tick; then the socket takes
    // over and the timer only ages what's on screen. Without the socket, the timer polls.
    poll();
    const timer = setInterval(live === "open" ? render : poll, intervalMs);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [live, intervalMs, load, render]);

  return { prices, error: error && live !== "open", live };
}
