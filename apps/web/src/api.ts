/** Browser client for the Counterpoint API (simulated funds). The API key lives in localStorage. */
import { useEffect, useRef, useState } from "react";

const KEY = "counterpoint.apiKey";

export function getKey(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}
export function setKey(k: string | null): void {
  try {
    if (k) localStorage.setItem(KEY, k);
    else localStorage.removeItem(KEY);
  } catch {
    /* storage blocked: session-only */
  }
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  // Identity routes use the session cookie only; a stored demo key must not shadow it.
  const key = path.startsWith("/v1/auth/") || path.startsWith("/v1/user") ? null : getKey();
  const res = await fetch(path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json.error?.code ?? "HTTP_ERROR", json.error?.message ?? res.statusText);
  return json as T;
}

export interface Market {
  symbol: string;
  base: string;
  quote: string;
  status: string;
  tickSize: string;
  lotSize: string;
  minNotional: string;
  priceDecimals: number;
  quantityDecimals: number;
}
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
  state: string;
  rejectReason: string | null;
  cancelReason: string | null;
  createdAt: string;
}
export interface Balance {
  asset: string;
  available: string;
  reserved: string;
}
export interface TradeMsg {
  id: string;
  price: string;
  quantity: string;
  takerSide: "buy" | "sell";
  ts: number;
}
export interface CandleMsg {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string;
}

/** One shared WebSocket per page; reconnects and resubscribes (fresh snapshots) on drop. */
type Listener = (m: Record<string, unknown>) => void;
class Feed {
  private ws: WebSocket | null = null;
  private listeners = new Map<string, Set<Listener>>();
  private authed = false;
  private sessionAuth = false;
  status: "connecting" | "open" | "closed" = "connecting";
  private statusListeners = new Set<(s: string) => void>();

  constructor() {
    this.connect();
  }
  private connect() {
    const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/v1/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;
    this.setStatus("connecting");
    ws.onopen = () => {
      this.setStatus("open");
      this.authed = false;
      const key = getKey();
      if (key) ws.send(JSON.stringify({ op: "auth", apiKey: key }));
      else if (this.sessionAuth) ws.send(JSON.stringify({ op: "auth", session: true }));
      for (const ch of this.listeners.keys()) if (ch !== "orders") ws.send(JSON.stringify({ op: "subscribe", channel: ch }));
    };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data as string) as Record<string, unknown>;
      if (m.type === "authenticated") {
        this.authed = true;
        if (this.listeners.has("orders")) ws.send(JSON.stringify({ op: "subscribe", channel: "orders" }));
      }
      const ch = m.ch as string | undefined;
      if (ch) for (const l of this.listeners.get(ch) ?? []) l(m);
    };
    ws.onclose = () => {
      this.setStatus("closed");
      setTimeout(() => this.connect(), 1000);
    };
  }
  private setStatus(s: Feed["status"]) {
    this.status = s;
    for (const l of this.statusListeners) l(s);
  }
  onStatus(l: (s: string) => void) {
    this.statusListeners.add(l);
    return () => this.statusListeners.delete(l);
  }
  subscribe(ch: string, l: Listener): () => void {
    let set = this.listeners.get(ch);
    const fresh = !set;
    if (!set) this.listeners.set(ch, (set = new Set()));
    set.add(l);
    if (fresh && this.ws?.readyState === WebSocket.OPEN) {
      if (ch === "orders") {
        if (this.authed) this.ws.send(JSON.stringify({ op: "subscribe", channel: ch }));
      } else this.ws.send(JSON.stringify({ op: "subscribe", channel: ch }));
    }
    return () => {
      set!.delete(l);
      if (set!.size === 0) {
        this.listeners.delete(ch);
        if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ op: "unsubscribe", channel: ch }));
      }
    };
  }
  /** A signed-in web user authenticates the private channel with the session cookie (no key in the browser). */
  setSessionAuth(on: boolean) {
    if (this.sessionAuth === on) return;
    this.sessionAuth = on;
    this.reauth();
  }
  reauth() {
    this.ws?.close();
  }
}

export const feed = new Feed();

export function useFeedStatus(): string {
  const [s, setS] = useState<string>(feed.status);
  useEffect(() => {
    const off = feed.onStatus(setS);
    return () => void off();
  }, []);
  return s;
}

export interface BookState {
  bids: Array<[string, string]>;
  asks: Array<[string, string]>;
  seq: number;
  gaps: number;
}

/** Book from snapshot + deltas; a sequence gap triggers a resubscribe for a fresh snapshot. */
export function useBook(symbol: string): BookState {
  const [book, setBook] = useState<BookState>({ bids: [], asks: [], seq: 0, gaps: 0 });
  const ref = useRef({ bids: new Map<string, string>(), asks: new Map<string, string>(), seq: -1, gaps: 0 });
  useEffect(() => {
    const st = ref.current;
    st.bids.clear();
    st.asks.clear();
    st.seq = -1;
    let raf = 0;
    const publish = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const sort = (m: Map<string, string>, desc: boolean) => [...m.entries()].sort((a, b) => (desc ? Number(b[0]) - Number(a[0]) : Number(a[0]) - Number(b[0])));
        setBook({ bids: sort(st.bids, true), asks: sort(st.asks, false), seq: st.seq, gaps: st.gaps });
      });
    };
    let off = () => {};
    const sub = () => {
      off = feed.subscribe(`book.${symbol}`, (m) => {
        if (m.type === "snapshot") {
          st.bids = new Map(m.bids as Array<[string, string]>);
          st.asks = new Map(m.asks as Array<[string, string]>);
          st.seq = m.seq as number;
        } else if (m.type === "delta") {
          if (st.seq >= 0 && m.seq !== st.seq + 1) {
            // gap: drop and resubscribe for a fresh snapshot
            st.gaps++;
            off();
            st.seq = -1;
            sub();
            return;
          }
          st.seq = m.seq as number;
          for (const [side, p, q] of m.changes as Array<[string, string, string]>) {
            const map = side === "buy" ? st.bids : st.asks;
            if (Number(q) === 0) map.delete(p);
            else map.set(p, q);
          }
        }
        publish();
      });
    };
    sub();
    return () => {
      off();
      cancelAnimationFrame(raf);
    };
  }, [symbol]);
  return book;
}

export function useChannel<T>(channel: string | null, reduce: (prev: T, m: Record<string, unknown>) => T, initial: T): T {
  const [v, setV] = useState<T>(initial);
  useEffect(() => {
    setV(initial);
    if (!channel) return;
    return feed.subscribe(channel, (m) => setV((p) => reduce(p, m)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [channel]);
  return v;
}
