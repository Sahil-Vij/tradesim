import { describe, expect, it } from "vitest";
import type { Order } from "./api.ts";
import { labelTone, orderLabel } from "./OpenOrders.tsx";

const order = (o: Partial<Order>): Order => ({
  id: "1",
  symbol: "BTC",
  side: "buy",
  quantity: "0.04000000",
  price: null,
  total: null,
  currency: "USD",
  createdAt: "2026-11-30T10:00:00.000Z",
  ...o,
});

describe("labelTone", () => {
  it("shows a bracket's take profit in green even though it sells", () => {
    const tp = order({ side: "sell", type: "limit", parentId: "9" });
    expect(orderLabel(tp)).toBe("Take profit");
    expect(labelTone(tp)).toBe("text-gain");
  });

  it("keeps a bracket's stop loss red", () => {
    const sl = order({ side: "sell", type: "stop", parentId: "9" });
    expect(orderLabel(sl)).toBe("Stop loss");
    expect(labelTone(sl)).toBe("text-loss");
  });

  it("colours everything else by side", () => {
    expect(labelTone(order({ side: "buy", type: "limit" }))).toBe("text-gain");
    expect(labelTone(order({ side: "sell", type: "limit" }))).toBe("text-loss");
    expect(labelTone(order({ side: "sell", type: "stop" }))).toBe("text-loss");
    expect(labelTone(order({ side: "buy", type: "bracket" }))).toBe("text-gain");
  });
});
