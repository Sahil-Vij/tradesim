import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { History, historyQuery } from "./History.tsx";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });

const order = (id: string, extra: object = {}) => ({
  id,
  symbol: "BTC",
  side: "buy",
  type: "market",
  status: "filled",
  quantity: "5000000",
  price: "6000000000000",
  total: "300000",
  currency: "USD",
  createdAt: "2026-11-28T10:00:00.000Z",
  ...extra,
});

function server(handler: (url: URL) => Response) {
  const urls: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      const url = new URL(path, "http://localhost");
      urls.push(url);
      return handler(url);
    }),
  );
  return urls;
}

afterEach(() => vi.unstubAllGlobals());

test("dates are the person's own midnights, and the To day is included", () => {
  const query = historyQuery({ symbol: "BTC", type: "", status: "filled", from: "2026-11-28", to: "2026-11-28" });
  expect(query.get("symbol")).toBe("BTC");
  expect(query.has("type")).toBe(false);
  expect(query.get("status")).toBe("filled");
  expect(query.get("from")).toBe(new Date(2026, 10, 28).toISOString());
  expect(query.get("to")).toBe(new Date(2026, 10, 29).toISOString());
  // Month ends roll over rather than producing 31 Nov.
  expect(historyQuery({ symbol: "", type: "", status: "", from: "", to: "2026-11-30" }).get("to")).toBe(
    new Date(2026, 11, 1).toISOString(),
  );
});

test("lists orders, shows a waiting order's trigger price, and pages with Show older orders", async () => {
  const urls = server((url) =>
    url.searchParams.get("before") === "8"
      ? json({ orders: [order("7", { symbol: "DOGE", price: "5924000", total: "5924" })], next: null })
      : json({
          orders: [
            order("9", { type: "limit", status: "open", limitPrice: "5800000000000", price: null, total: null }),
            order("8", { side: "sell", status: "filled" }),
          ],
          next: "8",
        }),
  );
  render(<History version="0" />);
  const history = screen.getByRole("region", { name: "Order history" });
  expect(await within(history).findByText("Limit buy")).toBeInTheDocument();
  expect(history).toHaveTextContent("$58,000.00limit");
  expect(within(history).getByText("Market sell")).toBeInTheDocument();
  expect(urls[0]!.searchParams.get("limit")).toBe("25");

  fireEvent.click(within(history).getByRole("button", { name: "Show older orders" }));
  expect(await within(history).findByText("DOGE")).toBeInTheDocument();
  expect(within(history).queryByRole("button", { name: "Show older orders" })).not.toBeInTheDocument();
  expect(within(history).getAllByRole("row")).toHaveLength(4); // header + 3
});

test("changing a filter reloads with it, and an empty result says so", async () => {
  const urls = server((url) => json({ orders: url.searchParams.has("symbol") ? [] : [order("1")], next: null }));
  render(<History version="0" />);
  const history = screen.getByRole("region", { name: "Order history" });
  await within(history).findByText("Market buy");
  fireEvent.change(within(history).getByLabelText("Coin"), { target: { value: "SOL" } });
  expect(await within(history).findByText("No orders match these filters.")).toBeInTheDocument();
  expect(urls.at(-1)!.searchParams.get("symbol")).toBe("SOL");
});

test("a From date after the To date is caught without asking the server", async () => {
  const urls = server(() => json({ orders: [], next: null }));
  render(<History version="0" />);
  const history = screen.getByRole("region", { name: "Order history" });
  await waitFor(() => expect(urls).toHaveLength(1));
  fireEvent.change(within(history).getByLabelText("From"), { target: { value: "2026-11-29" } });
  await waitFor(() => expect(urls).toHaveLength(2)); // From alone is a fine filter
  fireEvent.change(within(history).getByLabelText("To"), { target: { value: "2026-11-28" } });
  expect(within(history).getByText("The From date is after the To date.")).toBeInTheDocument();
  expect(within(history).getByRole("button", { name: /CSV/ })).toBeDisabled();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(urls.filter((u) => u.searchParams.has("to"))).toHaveLength(0);
});

test("Download CSV sends the same filters and saves the file under the server's name", async () => {
  const urls = server((url) =>
    url.pathname.endsWith(".csv")
      ? json("id,placed_at\r\n1,2026-11-28T10:00:00.000Z\r\n", 200, {
          "content-type": "text/csv",
          "content-disposition": 'attachment; filename="tradesim-orders-2026-11-29.csv"',
        })
      : json({ orders: [order("1")], next: null }),
  );
  const created = vi.fn(() => "blob:csv");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: created, revokeObjectURL: vi.fn() }));
  const clicked: HTMLAnchorElement[] = [];
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this);
  });

  render(<History version="0" />);
  const history = screen.getByRole("region", { name: "Order history" });
  await within(history).findByText("Market buy");
  fireEvent.change(within(history).getByLabelText("Status"), { target: { value: "filled" } });
  fireEvent.click(await within(history).findByRole("button", { name: "Download these as CSV" }));

  await waitFor(() => expect(clicked).toHaveLength(1));
  const csv = urls.find((u) => u.pathname === "/api/orders/export.csv")!;
  expect(csv.searchParams.get("status")).toBe("filled");
  expect(csv.searchParams.has("limit")).toBe(false);
  expect(clicked[0]!.download).toBe("tradesim-orders-2026-11-29.csv");
  expect(created).toHaveBeenCalledOnce();
  click.mockRestore();
});

test("a new version reloads the list", async () => {
  const urls = server(() => json({ orders: [], next: null }));
  const { rerender } = render(<History version="0" />);
  await waitFor(() => expect(urls).toHaveLength(1));
  rerender(<History version="1" />);
  await waitFor(() => expect(urls).toHaveLength(2));
});
