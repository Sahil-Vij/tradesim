import { useEffect, useId, useMemo, useState, type FormEvent } from "react";
import { api, ApiError, type Order, type OrderType } from "./api.ts";
import type { LivePrice } from "./usePrices.ts";
import { formatPrice, formatUnits, formatUsd, maxQuantity, orderTotal, parseAmount } from "./money.ts";
import { RollingNumber } from "./RollingNumber.tsx";

const messages: Record<string, string> = {
  insufficient_funds: "Not enough dollars for this order.",
  insufficient_holdings: "You don't hold that many coins.",
  order_too_small: "The smallest order is $1.",
  price_unavailable: "The price is out of date right now. Try again in a moment.",
  invalid_bracket_prices: "A bracket needs stop loss < buy price < take profit.",
};

// A stop buy has no price to hold cash at, and a bracket starts with a buy, so each side offers
// the types the server takes for it.
const typesFor: Record<"buy" | "sell", Array<{ type: OrderType; label: string }>> = {
  buy: [
    { type: "market", label: "Market" },
    { type: "limit", label: "Limit" },
    { type: "bracket", label: "Bracket" },
  ],
  sell: [
    { type: "market", label: "Market" },
    { type: "limit", label: "Limit" },
    { type: "stop", label: "Stop-loss" },
  ],
};

const hints: Record<OrderType, { buy: string; sell: string }> = {
  market: { buy: "Fills at the last price, with no fees or slippage.", sell: "Fills at the last price, with no fees or slippage." },
  limit: {
    buy: "Waits until the price is at or below your limit. The cost is set aside until then.",
    sell: "Waits until the price is at or above your limit. The coins are set aside until then.",
  },
  stop: { buy: "", sell: "Sells at the next price once it falls to your stop, which can be lower if it gaps." },
  bracket: {
    buy: "Buys at your limit, then sells at the take profit or the stop loss, whichever comes first.",
    sell: "",
  },
};

/** A price in 10^-8 dollars as something a person would type: 63754.3, 0.05674. */
function typedPrice(units: bigint): string {
  return formatPrice(units).slice(1).replaceAll(",", "");
}

type Props = {
  symbol: string;
  name: string;
  price: LivePrice | undefined;
  /** Null until the wallet has loaded. */
  cash: bigint | null;
  held: bigint;
  onPlaced: (order: Order) => void;
};

export function TradePanel({ symbol, name, price, cash: loadedCash, held, onPlaced }: Props) {
  const cash = loadedCash ?? 0n;
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [type, setType] = useState<OrderType>("market");
  const [amount, setAmount] = useState("");
  const [limit, setLimit] = useState("");
  const [stop, setStop] = useState("");
  const [takeProfit, setTakeProfit] = useState("");
  const [stopLoss, setStopLoss] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string; n: number } | null>(null);
  // One key per order the person means to place. Clicking twice, or retrying after a network
  // error, sends the same key, so the server places it once. A new order gets a new key.
  const [key, setKey] = useState(() => crypto.randomUUID());

  const unitPrice = price ? BigInt(price.price) : null;

  useEffect(() => {
    setAmount("");
    setLimit("");
    setStop("");
    setTakeProfit("");
    setStopLoss("");
    setMessage(null);
  }, [symbol]);
  useEffect(() => setKey(crypto.randomUUID()), [symbol, side, type, amount, limit, stop, takeProfit, stopLoss]);

  function pickSide(next: "buy" | "sell") {
    setSide(next);
    if (!typesFor[next].some((t) => t.type === type)) setType("market");
  }

  // Start the limit at the live price, so the person adjusts from there instead of typing it all.
  // Not the stop: a stop at the live price would fire on the next tick.
  function pickType(next: OrderType) {
    setType(next);
    if (unitPrice && (next === "limit" || next === "bracket") && !limit) setLimit(typedPrice(unitPrice));
  }

  const quantity = parseAmount(amount, 8);
  const limitPrice = parseAmount(limit, 8);
  const stopPrice = parseAmount(stop, 8);
  const takeProfitPrice = parseAmount(takeProfit, 8);
  const stopLossPrice = parseAmount(stopLoss, 8);
  // What the total is worked out at: the last price for a market order, otherwise the trigger.
  const at = type === "market" ? unitPrice : type === "stop" ? stopPrice : limitPrice;
  const total = quantity && at ? orderTotal(quantity, at) : null;

  const problem = useMemo(() => {
    const blank = (p: bigint | null) => p === null || p === 0n;
    if (type === "limit" || type === "bracket") {
      if (limit && blank(limitPrice)) return "Enter the limit as a price, like 61500.";
    }
    if (type === "stop" && stop && blank(stopPrice)) return "Enter the stop as a price, like 58000.";
    if (type === "bracket") {
      if (takeProfit && blank(takeProfitPrice)) return "Enter the take profit as a price.";
      if (stopLoss && blank(stopLossPrice)) return "Enter the stop loss as a price.";
      if (limitPrice && takeProfitPrice && takeProfitPrice <= limitPrice) return "The take profit has to be above the buy price.";
      if (limitPrice && stopLossPrice && stopLossPrice >= limitPrice) return "The stop loss has to be below the buy price.";
    }
    if (!amount) return null;
    if (quantity === null || quantity === 0n) return "Enter an amount, like 0.05.";
    if (type === "market" && (!unitPrice || price?.stale)) return "Waiting for a live price.";
    if (total === null) return null;
    if (total < 100n) return "The smallest order is $1.";
    if (side === "buy" && total > cash) return "Not enough dollars.";
    if (side === "sell" && quantity > held) return `You hold ${formatUnits(held, 8)} ${symbol}.`;
    return null;
  }, [
    type, limit, limitPrice, stop, stopPrice, takeProfit, takeProfitPrice, stopLoss, stopLossPrice,
    amount, quantity, unitPrice, price?.stale, total, side, cash, held, symbol,
  ]);

  const complete =
    quantity !== null &&
    quantity > 0n &&
    (type === "market" ||
      (type === "limit" && !!limitPrice) ||
      (type === "stop" && !!stopPrice) ||
      (type === "bracket" && !!limitPrice && !!takeProfitPrice && !!stopLossPrice));

  function fill(fraction: bigint) {
    if (side === "buy") {
      if (!at) return;
      setAmount(formatUnits((maxQuantity(cash, at) * fraction) / 100n, 8).replaceAll(",", ""));
    } else {
      setAmount(formatUnits((held * fraction) / 100n, 8).replaceAll(",", ""));
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!complete || problem) return;
    const body: Record<string, string> = { symbol, side, quantity: String(quantity) };
    if (type !== "market") body.type = type;
    if (type === "limit" || type === "bracket") body.limitPrice = String(limitPrice);
    if (type === "stop") body.stopPrice = String(stopPrice);
    if (type === "bracket") Object.assign(body, { takeProfitPrice: String(takeProfitPrice), stopLossPrice: String(stopLossPrice) });

    setBusy(true);
    setMessage(null);
    try {
      const { order } = await api<{ order: Order }>("/api/orders", {
        method: "POST",
        headers: { "idempotency-key": key },
        body: JSON.stringify(body),
      });
      setMessage({ kind: "ok", n: Date.now(), text: describe(order) });
      setAmount("");
      onPlaced(order);
    } catch (err) {
      const text = err instanceof ApiError ? (messages[err.code] ?? "The order didn't go through.") : null;
      // A network error might mean the order did go through. Keep the key so trying again is safe.
      setMessage({ kind: "error", n: Date.now(), text: text ?? "Lost connection. Press the button again; it won't order twice." });
    } finally {
      setBusy(false);
    }
  }

  const buying = side === "buy";
  const waits = type !== "market";

  return (
    <form onSubmit={submit} className="rounded-xl border border-rule bg-slate p-5" aria-label="Trade">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-lg font-semibold">{symbol}</h2>
          <p className="text-sm text-fog">{name}</p>
        </div>
        <div className="text-right">
          <div
            className={`font-condensed text-xl font-medium ${
              price?.direction === "up" ? "text-gain" : price?.direction === "down" ? "text-loss" : ""
            }`}
          >
            {unitPrice ? <RollingNumber value={formatPrice(unitPrice)} /> : "—"}
          </div>
          {price?.stale && <p className="text-xs text-saffron">Price is out of date</p>}
        </div>
      </div>

      <div className="relative mt-5 grid grid-cols-2 rounded-md bg-ink p-1">
        <span
          aria-hidden="true"
          className={`absolute inset-y-1 left-1 w-[calc(50%-4px)] rounded transition-[transform,background-color] duration-300 ease-out ${
            buying ? "bg-gain" : "translate-x-full bg-loss"
          }`}
        />
        {(["buy", "sell"] as const).map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => pickSide(s)}
            aria-pressed={side === s}
            className={`relative rounded py-1.5 text-sm font-semibold transition-colors ${
              side === s ? "text-ink" : "text-fog hover:text-paper"
            }`}
          >
            {s === "buy" ? "Buy" : "Sell"}
          </button>
        ))}
      </div>

      <div role="group" aria-label="Order type" className="mt-3 flex gap-1 border-b border-rule">
        {typesFor[side].map((t) => (
          <button
            key={t.type}
            type="button"
            onClick={() => pickType(t.type)}
            aria-pressed={type === t.type}
            className={`-mb-px border-b-2 px-3 py-1.5 text-sm transition-colors ${
              type === t.type ? "border-saffron text-paper" : "border-transparent text-fog hover:text-paper"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {(type === "limit" || type === "bracket") && (
        <PriceField label={type === "bracket" ? "Buy at or below" : "Limit price"} value={limit} onChange={setLimit} />
      )}
      {type === "stop" && <PriceField label="Stop price" value={stop} onChange={setStop} />}
      {type === "bracket" && (
        <div className="grid grid-cols-2 gap-3">
          <PriceField label="Take profit at" value={takeProfit} onChange={setTakeProfit} tone="gain" />
          <PriceField label="Stop loss at" value={stopLoss} onChange={setStopLoss} tone="loss" />
        </div>
      )}

      <label className="mt-4 block text-sm text-fog">
        Amount of {symbol}
        <div className="mt-1.5 flex items-center rounded-md border border-rule bg-ink transition-colors focus-within:border-saffron">
          <input
            inputMode="decimal"
            placeholder="0.00"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="w-full bg-transparent px-3 py-2.5 text-lg text-paper outline-none placeholder:text-fog/50"
          />
          <span className="pr-3 text-sm text-fog">{symbol}</span>
        </div>
      </label>
      <div className="mt-2 grid grid-cols-3 gap-2">
        {[25n, 50n, 100n].map((f) => (
          <button
            key={String(f)}
            type="button"
            onClick={() => fill(f)}
            className="rounded-md border border-rule py-1 text-xs text-fog transition-colors hover:border-fog hover:text-paper active:bg-raised"
          >
            {f === 100n ? "Max" : `${f}%`}
          </button>
        ))}
      </div>

      <dl className="mt-5 space-y-2 border-t border-rule pt-4 text-sm">
        <div className="flex justify-between text-fog">
          <dt>{buying ? "Cash available" : "You hold"}</dt>
          <dd>{buying ? (loadedCash === null ? "—" : <RollingNumber value={formatUsd(cash)} />) : `${formatUnits(held, 8)} ${symbol}`}</dd>
        </div>
        <div className="flex items-baseline justify-between">
          <dt className="text-fog">{buying ? (waits ? "Set aside now" : "You pay about") : "You get about"}</dt>
          <dd className="text-lg font-semibold" data-testid="estimate">
            {total !== null ? <RollingNumber value={formatUsd(total)} /> : "—"}
          </dd>
        </div>
      </dl>

      <div className="min-h-6 mt-3" aria-live="polite">
        {problem ? (
          <p className="text-sm text-saffron">{problem}</p>
        ) : message ? (
          <p
            key={message.n}
            role={message.kind === "error" ? "alert" : "status"}
            className={`animate-rise flex gap-2 rounded-md px-3 py-2 text-sm ${
              message.kind === "ok" ? "bg-gain/10 text-gain" : "bg-loss/10 text-loss"
            }`}
          >
            <span aria-hidden="true">{message.kind === "ok" ? "✓" : "!"}</span>
            {message.text}
          </p>
        ) : null}
      </div>

      <button
        type="submit"
        disabled={busy || !complete || problem !== null}
        className={`mt-3 flex w-full items-center justify-center gap-2 rounded-md py-2.5 font-semibold text-ink transition-[filter,transform,opacity] hover:brightness-110 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:brightness-100 ${
          buying ? "bg-gain" : "bg-loss"
        }`}
      >
        {busy && <span className="h-4 w-4 animate-spin rounded-full border-2 border-ink/30 border-t-ink" aria-hidden="true" />}
        {busy ? "Placing order" : submitLabel(side, type, symbol)}
      </button>
      <p className="mt-2 text-center text-xs text-fog">{hints[type][side]}</p>
    </form>
  );
}

function submitLabel(side: "buy" | "sell", type: OrderType, symbol: string): string {
  const verb = side === "buy" ? "Buy" : "Sell";
  if (type === "market") return `${verb} ${symbol} at market`;
  if (type === "limit") return `Place limit ${side}`;
  if (type === "stop") return "Place stop-loss";
  return "Place bracket";
}

function describe(order: Order): string {
  const amount = `${formatUnits(order.quantity, 8)} ${order.symbol}`;
  if (order.status !== "open" && order.price && order.total) {
    const verb = order.side === "buy" ? "Bought" : "Sold";
    return `${verb} ${amount} at ${formatPrice(order.price)} for ${formatUsd(order.total)}.`;
  }
  if (order.type === "stop") return `Stop-loss set: sells ${amount} if the price falls to ${formatPrice(order.stopPrice!)}.`;
  if (order.type === "bracket") return `Bracket placed: buys ${amount} at ${formatPrice(order.limitPrice!)} or less.`;
  return `Limit ${order.side} placed: ${amount} at ${formatPrice(order.limitPrice!)}.`;
}

function PriceField({
  label,
  value,
  onChange,
  tone,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  tone?: "gain" | "loss";
}) {
  const id = useId();
  return (
    <div className="mt-4 text-sm text-fog">
      <label htmlFor={id} className={tone === "gain" ? "text-gain" : tone === "loss" ? "text-loss" : ""}>
        {label}
      </label>
      <div className="mt-1.5 flex items-center rounded-md border border-rule bg-ink transition-colors focus-within:border-saffron">
        <span aria-hidden="true" className="pl-3 text-fog">$</span>
        <input
          id={id}
          inputMode="decimal"
          placeholder="0.00"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="w-full bg-transparent px-2 py-2 text-paper outline-none placeholder:text-fog/50"
        />
      </div>
    </div>
  );
}
