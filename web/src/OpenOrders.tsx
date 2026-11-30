import { useState } from "react";
import { api, ApiError, type Order } from "./api.ts";
import { formatPrice, formatUnits } from "./money.ts";
import type { LivePrice } from "./usePrices.ts";

type Props = {
  orders: Order[];
  priceOf: (symbol: string) => LivePrice | undefined;
  /** Called after a cancel, whether it worked or the order had already filled. */
  onChanged: () => void;
};

/** What a person calls this order. A bracket's two sells are its take profit and stop loss. */
export function orderLabel(order: Order): string {
  if (order.parentId) return order.type === "stop" ? "Stop loss" : "Take profit";
  if (order.type === "stop") return "Stop-loss sell";
  if (order.type === "bracket") return "Bracket buy";
  return `Limit ${order.side}`;
}

/**
 * Colour for an order's label: green for buys, red for sells, except a bracket's take profit, which
 * is a sell but the good outcome, so it reads green like the "Take profit at" field that set it.
 */
export function labelTone(order: Order): string {
  if (order.parentId && order.type === "limit") return "text-gain";
  return order.side === "buy" ? "text-gain" : "text-loss";
}

/** The price the order is waiting for. */
function triggerOf(order: Order): string | null {
  return (order.type === "stop" ? order.stopPrice : order.limitPrice) ?? null;
}

/** How far the live price has to move to reach `trigger`, in hundredths of a percent. */
function distanceBps(trigger: bigint, live: bigint): bigint {
  return ((trigger - live) * 10_000n) / live;
}

export function OpenOrders({ orders, priceOf, onChanged }: Props) {
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function cancel(order: Order) {
    setCancelling(order.id);
    setError(null);
    try {
      await api(`/api/orders/${order.id}`, { method: "DELETE" });
    } catch (err) {
      // 409: it filled (or was cancelled) first. The refresh below shows what happened.
      if (!(err instanceof ApiError && err.status === 409)) setError("Couldn't cancel that order. Try again.");
    } finally {
      setCancelling(null);
      onChanged();
    }
  }

  return (
    <section aria-label="Open orders" className="animate-rise rounded-xl border border-rule bg-slate [animation-delay:200ms]">
      <div className="flex items-baseline justify-between px-5 pt-4 pb-3">
        <h2 className="text-base font-semibold">Open orders</h2>
        {error ? (
          <span role="alert" className="text-xs text-loss">
            {error}
          </span>
        ) : (
          orders.length > 0 && <span className="text-xs text-fog">Checked against every price tick</span>
        )}
      </div>
      {orders.length === 0 ? (
        <p className="border-t border-rule px-5 py-8 text-sm text-fog">
          Nothing waiting. Limit, stop-loss and bracket orders show here until they fill.
        </p>
      ) : (
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-fog">
            <tr className="border-y border-rule">
              <th className="px-5 py-2 font-normal">Order</th>
              <th className="px-3 py-2 text-right font-normal">Amount</th>
              <th className="px-3 py-2 text-right font-normal">Price</th>
              <th className="hidden px-3 py-2 text-right font-normal sm:table-cell">From now</th>
              <th className="px-5 py-2">
                <span className="sr-only">Cancel</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {orders.map((order) => {
              const trigger = triggerOf(order);
              const live = priceOf(order.symbol);
              const bps = trigger && live ? distanceBps(BigInt(trigger), BigInt(live.price)) : null;
              const label = orderLabel(order);
              return (
                <tr key={order.id} className="border-t border-rule/70 first:border-t-0">
                  <td className="px-5 py-3">
                    <span className="font-medium">{order.symbol}</span>
                    <span className={`ml-2 ${labelTone(order)}`}>{label}</span>
                    {order.type === "bracket" && order.takeProfitPrice && order.stopLossPrice && (
                      <div className="mt-0.5 text-xs text-fog">
                        then sells at {formatPrice(order.takeProfitPrice)} or {formatPrice(order.stopLossPrice)}
                      </div>
                    )}
                    {order.parentId && <div className="mt-0.5 text-xs text-fog">Bracket exit; cancels with its pair</div>}
                  </td>
                  <td className="px-3 py-3 text-right">{formatUnits(order.quantity, 8)}</td>
                  <td className="px-3 py-3 text-right">{trigger ? formatPrice(trigger) : "—"}</td>
                  <td className="hidden px-3 py-3 text-right text-fog sm:table-cell">
                    {bps === null ? "—" : `${bps > 0n ? "+" : bps < 0n ? "−" : ""}${formatUnits(bps < 0n ? -bps : bps, 2, 2)}%`}
                  </td>
                  <td className="px-5 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => cancel(order)}
                      disabled={cancelling !== null}
                      aria-label={`Cancel ${label.toLowerCase()} ${order.symbol}`}
                      className="rounded-md border border-rule px-2.5 py-1 text-xs text-fog transition-colors hover:border-loss hover:text-loss disabled:opacity-40"
                    >
                      {cancelling === order.id ? "Cancelling" : "Cancel"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
