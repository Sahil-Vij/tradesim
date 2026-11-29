import { useEffect, useState } from "react";
import { api, download, type Order } from "./api.ts";
import { formatPrice, formatUnits, formatUsd } from "./money.ts";
import { orderLabel } from "./OpenOrders.tsx";

const COINS = ["BTC", "ETH", "SOL", "BNB", "XRP", "DOGE"];
const PAGE = 25;

export type Filters = { symbol: string; type: string; status: string; from: string; to: string };
const NO_FILTERS: Filters = { symbol: "", type: "", status: "", from: "", to: "" };

/** The start of a day typed into a date input, in the browser's own time zone, as an instant. */
function startOfDay(date: string, plusDays = 0): string {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y!, m! - 1, d! + plusDays).toISOString();
}

/**
 * The filters as a query string. Dates become instants here because only the browser knows
 * which midnight "28 Nov" starts at. The `to` day is included, so it runs to the next midnight.
 */
export function historyQuery(filters: Filters): URLSearchParams {
  const query = new URLSearchParams();
  if (filters.symbol) query.set("symbol", filters.symbol);
  if (filters.type) query.set("type", filters.type);
  if (filters.status) query.set("status", filters.status);
  if (filters.from) query.set("from", startOfDay(filters.from));
  if (filters.to) query.set("to", startOfDay(filters.to, 1));
  return query;
}

const statusStyle: Record<string, string> = {
  open: "text-saffron",
  filled: "text-paper",
  cancelled: "text-fog line-through decoration-fog/50",
};

type Props = {
  /** Changes whenever orders may have changed (one placed, cancelled or filled), to reload. */
  version: string;
};

export function History({ version }: Props) {
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [orders, setOrders] = useState<Order[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const invalidRange = filters.from && filters.to && filters.from > filters.to;
  const query = historyQuery(filters).toString();

  useEffect(() => {
    if (invalidRange) return;
    let cancelled = false;
    const params = new URLSearchParams(query);
    params.set("limit", String(PAGE));
    api<{ orders: Order[]; next: string | null }>(`/api/orders?${params}`)
      .then((page) => {
        if (cancelled) return;
        setOrders(page.orders);
        setNext(page.next);
        setError(null);
      })
      .catch(() => !cancelled && setError("Couldn't load your orders."));
    return () => {
      cancelled = true;
    };
  }, [query, version, invalidRange]);

  async function loadMore() {
    if (!next) return;
    const params = new URLSearchParams(query);
    params.set("limit", String(PAGE));
    params.set("before", next);
    try {
      const page = await api<{ orders: Order[]; next: string | null }>(`/api/orders?${params}`);
      setOrders((shown) => [...(shown ?? []), ...page.orders]);
      setNext(page.next);
    } catch {
      setError("Couldn't load more orders.");
    }
  }

  async function exportCsv() {
    setExporting(true);
    try {
      await download(`/api/orders/export.csv${query ? `?${query}` : ""}`, "tradesim-orders.csv");
    } catch {
      setError("The export didn't work. Try again.");
    } finally {
      setExporting(false);
    }
  }

  const set = (field: keyof Filters) => (value: string) => setFilters((f) => ({ ...f, [field]: value }));
  const filtered = query !== "";

  return (
    <section aria-label="Order history" className="animate-rise rounded-xl border border-rule bg-slate [animation-delay:240ms]">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-4 pb-3">
        <h2 className="text-base font-semibold">Order history</h2>
        <button
          type="button"
          onClick={exportCsv}
          disabled={exporting || !!invalidRange}
          className="rounded-md border border-rule px-3 py-1 text-xs text-fog transition-colors hover:border-saffron hover:text-paper disabled:opacity-40"
        >
          {exporting ? "Preparing CSV" : filtered ? "Download these as CSV" : "Download CSV"}
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2 border-t border-rule px-5 py-3 text-xs sm:grid-cols-5">
        <Select label="Coin" value={filters.symbol} onChange={set("symbol")} options={[["", "All coins"], ...COINS.map((c) => [c, c])]} />
        <Select
          label="Type"
          value={filters.type}
          onChange={set("type")}
          options={[["", "All types"], ["market", "Market"], ["limit", "Limit"], ["stop", "Stop"], ["bracket", "Bracket"]]}
        />
        <Select
          label="Status"
          value={filters.status}
          onChange={set("status")}
          options={[["", "Any status"], ["open", "Open"], ["filled", "Filled"], ["cancelled", "Cancelled"]]}
        />
        <DateInput label="From" value={filters.from} onChange={set("from")} />
        <DateInput label="To" value={filters.to} onChange={set("to")} />
      </div>

      {invalidRange ? (
        <p className="border-t border-rule px-5 py-6 text-sm text-saffron">The From date is after the To date.</p>
      ) : error ? (
        <p role="alert" className="border-t border-rule px-5 py-6 text-sm text-loss">
          {error}
        </p>
      ) : orders === null ? (
        <div className="border-t border-rule px-5 py-6">
          <div className="h-4 w-48 animate-pulse rounded bg-raised" />
        </div>
      ) : orders.length === 0 ? (
        <p className="border-t border-rule px-5 py-8 text-sm text-fog">
          {filtered ? "No orders match these filters." : "No orders yet. Your trades will be listed here."}
        </p>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-fog">
                <tr className="border-y border-rule">
                  <th className="px-5 py-2 font-normal">Placed</th>
                  <th className="px-3 py-2 font-normal">Order</th>
                  <th className="px-3 py-2 text-right font-normal">Amount</th>
                  <th className="px-3 py-2 text-right font-normal">Price</th>
                  <th className="hidden px-3 py-2 text-right font-normal sm:table-cell">Total</th>
                  <th className="px-5 py-2 text-right font-normal">Status</th>
                </tr>
              </thead>
              <tbody>
                {orders.map((order) => {
                  // A filled order shows what it filled at; one still waiting, its trigger.
                  const shown = order.price ?? (order.type === "stop" ? order.stopPrice : order.limitPrice);
                  return (
                    <tr key={order.id} className="border-t border-rule/70 first:border-t-0">
                      <td className="whitespace-nowrap px-5 py-2.5 text-fog">
                        <time dateTime={order.createdAt}>
                          {new Date(order.createdAt).toLocaleString(undefined, {
                            day: "numeric",
                            month: "short",
                            hour: "2-digit",
                            minute: "2-digit",
                          })}
                        </time>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <span className="font-medium">{order.symbol}</span>
                        <span className={`ml-2 ${order.side === "buy" ? "text-gain" : "text-loss"}`}>
                          {order.type === "market" ? `Market ${order.side}` : orderLabel(order)}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 text-right">{formatUnits(order.quantity, 8)}</td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-right">
                        {shown ? formatPrice(shown) : "—"}
                        {!order.price && shown && <span className="ml-1 text-xs text-fog">{order.type === "stop" ? "stop" : "limit"}</span>}
                      </td>
                      <td className="hidden px-3 py-2.5 text-right sm:table-cell">{order.total ? formatUsd(order.total) : "—"}</td>
                      <td className={`px-5 py-2.5 text-right capitalize ${statusStyle[order.status ?? "filled"]}`}>
                        {order.status ?? "filled"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {next && (
            <button
              type="button"
              onClick={loadMore}
              className="w-full border-t border-rule py-2.5 text-sm text-fog transition-colors hover:bg-raised/60 hover:text-paper"
            >
              Show older orders
            </button>
          )}
        </>
      )}
    </section>
  );
}

function Select({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: string[][];
}) {
  return (
    <label className="block text-fog">
      {label}
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 block w-full rounded-md border border-rule bg-ink px-2 py-1.5 text-sm text-paper outline-none focus:border-saffron"
      >
        {options.map(([v, text]) => (
          <option key={v} value={v}>
            {text}
          </option>
        ))}
      </select>
    </label>
  );
}

function DateInput({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="block text-fog">
      {label}
      <input
        type="date"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="mt-1 block w-full rounded-md border border-rule bg-ink px-2 py-1.5 text-sm text-paper outline-none [color-scheme:dark] focus:border-saffron"
      />
    </label>
  );
}
