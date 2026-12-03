// Talks to the server. The access token lives only in memory (see docs/design.md, "Auth"); the
// refresh token is an HttpOnly cookie the browser sends to /api/auth by itself.

let accessToken: string | null = null;
const tokenListeners = new Set<(token: string | null) => void>();

export function setAccessToken(token: string | null) {
  accessToken = token;
  for (const listener of tokenListeners) listener(token);
}

export function getAccessToken(): string | null {
  return accessToken;
}

/** Hears every new token (sign-in, refresh, sign-out). The live socket uses it to stay signed in. */
export function onAccessToken(listener: (token: string | null) => void): () => void {
  tokenListeners.add(listener);
  return () => tokenListeners.delete(listener);
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function send(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (accessToken) headers.set("authorization", `Bearer ${accessToken}`);
  if (init.body) headers.set("content-type", "application/json");
  return fetch(path, { ...init, headers });
}

// Several requests can hit an expired token at once; they share one refresh, because each
// refresh rotates the cookie and a second one with the old cookie would revoke the session.
let refreshing: Promise<boolean> | null = null;

export function refresh(): Promise<boolean> {
  refreshing ??= (async () => {
    try {
      const res = await fetch("/api/auth/refresh", { method: "POST" });
      if (!res.ok) return false;
      setAccessToken((await res.json()).accessToken);
      return true;
    } catch {
      return false;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/** Sends a request and returns its JSON. Retries once with a fresh token if the old one expired. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res = await send(path, init);
  if (res.status === 401 && accessToken && (await refresh())) res = await send(path, init);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, body.error ?? "request_failed");
  return body as T;
}

/** `balance` is spendable; `held` is set aside by open orders and still yours. */
/** Fetches a file the server builds (like the CSV export) and hands it to the browser to save. */
export async function download(path: string, fallbackName: string): Promise<void> {
  let res = await send(path);
  if (res.status === 401 && accessToken && (await refresh())) res = await send(path);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body.error ?? "request_failed");
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

export type Wallet = { asset: string; balance: string; held?: string; decimals: number };
/** `quantity` is free to sell; `held` is set aside for open sell orders. */
export type Holding = { asset: string; quantity: string; held?: string; decimals: number };
export type Price = {
  symbol: string;
  quote: string;
  price: string;
  decimals: number;
  time: string;
  ageMs: number;
  stale: boolean;
};
export type OrderType = "market" | "limit" | "stop" | "bracket";
export type Order = {
  id: string;
  symbol: string;
  side: "buy" | "sell";
  type?: OrderType;
  status?: "open" | "filled" | "cancelled";
  quantity: string;
  limitPrice?: string | null;
  stopPrice?: string | null;
  takeProfitPrice?: string | null;
  stopLossPrice?: string | null;
  /** Set on a bracket's take-profit and stop-loss sells: the bracket that opened them. */
  parentId?: string;
  /** Null until the order fills. */
  price: string | null;
  total: string | null;
  currency: string;
  createdAt: string;
  closedAt?: string | null;
};
