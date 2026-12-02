import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { setAccessToken } from "./api.ts";
import { FakeWebSocket } from "./fakeWebSocket.ts";
import { subscribeLive } from "./live.ts";
import { usePrices } from "./usePrices.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const price = (symbol: string, value: string, ageMs = 500) => ({
  symbol,
  quote: "USD",
  price: value,
  decimals: 8,
  time: new Date().toISOString(),
  ageMs,
  stale: false,
});

function pricesServer(list = [price("BTC", "6000000000000"), price("ETH", "300000000000")]) {
  const fetchMock = vi.fn(async (path: string) => (path === "/api/prices" ? json({ prices: list }) : json({}, 404)));
  vi.stubGlobal("fetch", fetchMock);
  return () => fetchMock.mock.calls.filter(([path]) => path === "/api/prices").length;
}

afterEach(() => {
  vi.useRealTimers();
  setAccessToken(null);
});

test("pushed ticks update the price without polling", async () => {
  const reads = pricesServer();
  const { result } = renderHook(() => usePrices(1000));
  await waitFor(() => expect(result.current.prices).toHaveLength(2));
  act(() => FakeWebSocket.latest().open());
  await waitFor(() => expect(result.current.live).toBe("open"));
  const before = reads();

  act(() => FakeWebSocket.latest().receive({ type: "price", symbol: "BTC", price: "6100000000000", time: Date.now() }));
  await waitFor(() => expect(result.current.prices.find((p) => p.symbol === "BTC")?.price).toBe("6100000000000"));
  const btc = result.current.prices.find((p) => p.symbol === "BTC")!;
  expect(btc.direction).toBe("up");
  expect(btc.history).toEqual([6000000000000, 6100000000000]);

  // Over the socket there's no polling: give a timer a chance to fire and count the reads.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect(reads()).toBe(before);
});

test("with the socket down it polls, and stops once the socket is up", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const reads = pricesServer();
  const { result } = renderHook(() => usePrices(1000));
  await waitFor(() => expect(result.current.prices).toHaveLength(2));
  await act(() => vi.advanceTimersByTimeAsync(3000));
  expect(reads()).toBeGreaterThanOrEqual(3);
  expect(result.current.live).not.toBe("open");

  act(() => FakeWebSocket.latest().open());
  await waitFor(() => expect(result.current.live).toBe("open"));
  const atOpen = reads();
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(reads()).toBe(atOpen);
});

test("a price with no tick for 10 seconds turns stale while the socket is up", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  pricesServer([price("BTC", "6000000000000", 0)]);
  const { result } = renderHook(() => usePrices(1000));
  act(() => FakeWebSocket.latest().open());
  await waitFor(() => expect(result.current.prices).toHaveLength(1));
  expect(result.current.prices[0]!.stale).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(11_000));
  expect(result.current.prices[0]!.stale).toBe(true);
});

test("the socket signs in with the access token and follows sign-in and sign-out", () => {
  setAccessToken("token-1");
  const stop = subscribeLive({});
  const socket = FakeWebSocket.latest();
  expect(socket.url).toMatch(/^ws:\/\/.+\/api\/live$/);
  socket.open();
  expect(socket.sent).toEqual([{ type: "auth", token: "token-1" }]);
  setAccessToken("token-2");
  setAccessToken(null);
  expect(socket.sent).toEqual([
    { type: "auth", token: "token-1" },
    { type: "auth", token: "token-2" },
    { type: "logout" },
  ]);
  stop();
  expect(socket.readyState).toBe(FakeWebSocket.CLOSED);
});

test("an expired sign-in refreshes the token and sends the new one", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => (path === "/api/auth/refresh" ? json({ accessToken: "fresh" }) : json({}, 404))),
  );
  setAccessToken("old");
  const stop = subscribeLive({});
  const socket = FakeWebSocket.latest();
  socket.open();
  socket.receive({ type: "auth", ok: false, reason: "expired" });
  await waitFor(() => expect(socket.sent).toContainEqual({ type: "auth", token: "fresh" }));
  stop();
});

test("fills reach account listeners, and a dropped socket reconnects", async () => {
  vi.useFakeTimers();
  const onAccount = vi.fn();
  const stop = subscribeLive({ account: onAccount });
  const first = FakeWebSocket.latest();
  first.open();
  first.receive({ type: "account", reason: "fill" });
  expect(onAccount).toHaveBeenCalledWith({ type: "account", reason: "fill" });

  first.drop();
  await vi.advanceTimersByTimeAsync(1_000); // the first retry waits under a second
  expect(FakeWebSocket.instances).toHaveLength(2);
  stop();
});
