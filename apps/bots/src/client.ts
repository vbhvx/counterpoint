/**
 * Bot SDK: a small typed client for the Counterpoint HTTP API and WebSocket feed.
 * Simulated funds only. Prices and quantities are decimal strings, exactly as the API takes them.
 */
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";

export interface Order {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: "buy" | "sell";
  type: "limit" | "market";
  timeInForce: "GTC" | "IOC";
  price: string | null;
  quantity: string;
  filled: string;
  remaining: string;
  state: "NEW" | "PARTIAL" | "FILLED" | "CANCELED" | "REJECTED";
  rejectReason: string | null;
  cancelReason: string | null;
}

export interface PlaceOrder {
  symbol: string;
  side: "buy" | "sell";
  type: "limit" | "market";
  price?: string;
  quantity: string;
  timeInForce?: "GTC" | "IOC";
  /** Defaults to a fresh UUID. Reuse it when retrying so the order is placed at most once. */
  clientOrderId?: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: unknown,
  ) {
    super(`${status} ${code}: ${message}`);
  }
}

export interface MarketInfo {
  symbol: string;
  base: string;
  quote: string;
  status: string;
  tickSize: string;
  lotSize: string;
  minNotional: string;
  priceDecimals: number;
  quantityDecimals: number;
  ticker: { bestBid: string | null; bestAsk: string | null; last: string | null } | null;
}

export class CounterpointClient {
  constructor(
    readonly baseUrl: string,
    readonly apiKey?: string,
  ) {}

  /** Open a new simulated account. The returned key is shown once. */
  static async createAccount(baseUrl: string, name: string, kind: "human" | "bot" = "bot"): Promise<{ client: CounterpointClient; accountId: string; apiKey: string }> {
    const r = await new CounterpointClient(baseUrl).request<{ accountId: string; apiKey: string }>("POST", "/v1/accounts", { name, kind });
    return { client: new CounterpointClient(baseUrl, r.apiKey), accountId: r.accountId, apiKey: r.apiKey };
  }

  async request<T>(method: string, path: string, body?: unknown, retries = 2): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await fetch(this.baseUrl + path, {
          method,
          headers: {
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (e) {
        // Network failure: safe to retry because orders carry a client order id.
        if (attempt < retries) {
          await sleep(200 * 2 ** attempt);
          continue;
        }
        throw e;
      }
      const json = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } };
      if ((res.status === 429 || res.status === 503) && attempt < retries) {
        await sleep(250 * 2 ** attempt);
        continue;
      }
      if (!res.ok) throw new ApiError(res.status, json.error?.code ?? "HTTP_ERROR", json.error?.message ?? res.statusText, json);
      return json as T;
    }
  }

  markets() {
    return this.request<{ markets: MarketInfo[] }>("GET", "/v1/markets").then((r) => r.markets);
  }

  book(symbol: string, depth = 20) {
    return this.request<{ seq: number; bids: Array<[string, string]>; asks: Array<[string, string]> }>("GET", `/v1/markets/${symbol}/book?depth=${depth}`);
  }

  balances() {
    return this.request<{ balances: Array<{ asset: string; available: string; reserved: string }> }>("GET", "/v1/balances").then((r) => r.balances);
  }

  /** Place an order. Rejections (422) are returned as the rejected order, not thrown. */
  async placeOrder(p: PlaceOrder): Promise<Order> {
    const body = { ...p, clientOrderId: p.clientOrderId ?? randomUUID() };
    try {
      return (await this.request<{ order: Order }>("POST", "/v1/orders", body)).order;
    } catch (e) {
      if (e instanceof ApiError && e.status === 422 && (e.body as { order?: Order }).order) return (e.body as { order: Order }).order;
      throw e;
    }
  }

  cancel(orderId: string) {
    return this.request<{ order: Order }>("DELETE", `/v1/orders/${orderId}`).then((r) => r.order);
  }

  cancelAll(symbol: string) {
    return this.request<{ canceled: number }>("DELETE", `/v1/orders?symbol=${encodeURIComponent(symbol)}`);
  }

  openOrders(symbol?: string) {
    return this.request<{ orders: Order[] }>("GET", `/v1/orders?status=open${symbol ? `&symbol=${symbol}` : ""}`).then((r) => r.orders);
  }

  faucet(asset: string) {
    return this.request("POST", "/v1/faucet", { asset });
  }

  /** Connect to the market-data feed. Reconnects (and so resubscribes, getting a fresh snapshot) on drop. */
  stream(channels: string[], onMessage: (msg: Record<string, unknown>) => void): { close(): void } {
    let ws: WebSocket | null = null;
    let closed = false;
    const url = this.baseUrl.replace(/^http/, "ws") + "/v1/ws";
    const connect = () => {
      ws = new WebSocket(url);
      ws.on("open", () => {
        if (this.apiKey && channels.includes("orders")) ws!.send(JSON.stringify({ op: "auth", apiKey: this.apiKey }));
        for (const ch of channels) if (ch !== "orders") ws!.send(JSON.stringify({ op: "subscribe", channel: ch }));
      });
      ws.on("message", (d) => {
        const m = JSON.parse(d.toString()) as Record<string, unknown>;
        if (m.type === "authenticated") ws!.send(JSON.stringify({ op: "subscribe", channel: "orders" }));
        onMessage(m);
      });
      ws.on("close", () => {
        if (!closed) setTimeout(connect, 500);
      });
      ws.on("error", () => undefined);
    };
    connect();
    return {
      close() {
        closed = true;
        ws?.close();
      },
    };
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
