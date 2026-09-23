/**
 * Quoteline (module 57): market-data fan-out over WebSocket.
 *
 * Public channels (per symbol):  book.<S>   trades.<S>   ticker.<S>   candles.<S>.<1m|5m|1h>
 * Private channel (after auth):  orders     (order updates and balance changes for that account)
 *
 * Protocol: snapshot + delta with per-channel sequence numbers. A book delta carries ABSOLUTE
 * level quantities, and `seq` increments by exactly 1 per message on that channel; a client that
 * sees a gap discards its book and resubscribes for a fresh snapshot.
 *
 * Everything here is fed from the writer's post-COMMIT hook, so subscribers never see state that
 * might still be rolled back. The hub keeps its own committed mirror of each book.
 *
 * Slow consumers: if a socket's send buffer exceeds `maxBufferedBytes`, it is terminated (bounded
 * memory per client). The client reconnects and resubscribes, which yields a fresh snapshot.
 */
import type { IncomingMessage, Server } from "node:http";
import type { Exchange, Market, Side } from "@counterpoint/engine";
import type pg from "pg";
import { WebSocket, WebSocketServer } from "ws";
import type { KeyRing } from "../auth.js";
import type { CommitItem } from "../db/store.js";
import { fmtAsset, fmtPrice, fmtQty, orderJson, tradeJson } from "../fmt.js";

export const CANDLE_INTERVALS: Record<string, number> = { "1m": 60_000, "5m": 300_000, "1h": 3_600_000 };

export interface Candle {
  t: number;
  o: bigint;
  h: bigint;
  l: bigint;
  c: bigint;
  v: bigint;
  n: number;
}

interface SymbolState {
  bookSeq: number;
  tradeSeq: number;
  tickerSeq: number;
  bids: Map<bigint, bigint>;
  asks: Map<bigint, bigint>;
  last: bigint | null;
  recent: ReturnType<typeof tradeJson>[];
  candles: Map<string, Candle | null>;
  candleSeq: Map<string, number>;
}

interface Client {
  ws: WebSocket;
  channels: Set<string>;
  accountId: string | null;
  /** Upgrade-request headers, used for cookie-session auth. */
  headers: { cookie?: string; origin?: string; host?: string };
}

export interface HubOptions {
  maxBufferedBytes?: number;
  maxChannelsPerClient?: number;
}

export class MarketDataHub {
  private readonly symbols = new Map<string, SymbolState>();
  private readonly subs = new Map<string, Set<Client>>();
  private readonly byAccount = new Map<string, Set<Client>>();
  private wss: WebSocketServer | null = null;
  private readonly maxBuffered: number;
  private readonly maxChannels: number;
  /** Resolves a cookie session to a trading principal (set by the app). Same-origin is checked by the caller. */
  sessionResolver: ((h: { cookie?: string; origin?: string; host?: string }) => Promise<{ accountId: string } | null>) | null = null;
  readonly stats = { connections: 0, messages: 0, slowConsumerDisconnects: 0 };

  constructor(
    private readonly getExchange: () => Exchange,
    private readonly pool: pg.Pool,
    private readonly keys: KeyRing,
    opts: HubOptions = {},
  ) {
    this.maxBuffered = opts.maxBufferedBytes ?? 1 << 20;
    this.maxChannels = opts.maxChannelsPerClient ?? 32;
  }

  /** Build the committed mirror from the (just recovered) engine and the trades table. */
  async init(): Promise<void> {
    const ex = this.getExchange();
    for (const m of ex.markets()) await this.initSymbol(m);
  }

  private async initSymbol(m: Market): Promise<SymbolState> {
    const ex = this.getExchange();
    const book = ex.book(m.symbol)!;
    const st: SymbolState = {
      bookSeq: 0,
      tradeSeq: 0,
      tickerSeq: 0,
      bids: new Map(book.bids.levels.map((l) => [l.price, l.total])),
      asks: new Map(book.asks.levels.map((l) => [l.price, l.total])),
      last: null,
      recent: [],
      candles: new Map(),
      candleSeq: new Map(),
    };
    this.symbols.set(m.symbol, st);
    const r = await this.pool.query<{ id: string; price: string; qty: string; taker_side: Side; seq: string; ts_ms: string }>(
      "SELECT id, price::text, qty::text, taker_side, seq, ts_ms FROM trades WHERE symbol = $1 ORDER BY id DESC LIMIT 50",
      [m.symbol],
    );
    st.recent = r.rows
      .reverse()
      .map((t) => tradeJson(m, { id: Number(t.id), symbol: m.symbol, price: BigInt(t.price), qty: BigInt(t.qty), takerSide: t.taker_side, seq: Number(t.seq), ts: Number(t.ts_ms) } as never));
    const lastRow = r.rows[r.rows.length - 1];
    st.last = lastRow ? BigInt(lastRow.price) : null;
    for (const [iv, ms] of Object.entries(CANDLE_INTERVALS)) {
      const c = await this.loadCandles(m.symbol, ms, 1);
      st.candles.set(iv, c[c.length - 1] ?? null);
      st.candleSeq.set(iv, 0);
    }
    return st;
  }

  /** OHLCV from the trades table (committed). */
  async loadCandles(symbol: string, intervalMs: number, limit: number): Promise<Candle[]> {
    const r = await this.pool.query<{ t: string; o: string; h: string; l: string; c: string; v: string; n: string }>(
      `SELECT (ts_ms / $2) * $2 AS t,
              (array_agg(price ORDER BY id))[1]::text AS o, max(price)::text AS h, min(price)::text AS l,
              (array_agg(price ORDER BY id DESC))[1]::text AS c, sum(qty)::text AS v, count(*)::text AS n
         FROM trades WHERE symbol = $1 AND ts_ms >= (SELECT coalesce(max(ts_ms), 0) FROM trades WHERE symbol = $1) - $2 * $3
        GROUP BY 1 ORDER BY 1`,
      [symbol, intervalMs, limit],
    );
    return r.rows.map((x) => ({ t: Number(x.t), o: BigInt(x.o), h: BigInt(x.h), l: BigInt(x.l), c: BigInt(x.c), v: BigInt(x.v), n: Number(x.n) }));
  }

  // ---------------------------------------------------------------- post-commit feed

  onCommitted(items: CommitItem[], ex: Exchange): void {
    const touched = new Map<string, Map<string, { side: Side; price: bigint }>>();
    const newMarkets: Market[] = [];
    for (const it of items) {
      for (const t of it.result.touched) {
        let m = touched.get(t.symbol);
        if (!m) touched.set(t.symbol, (m = new Map()));
        m.set(`${t.side}:${t.price}`, { side: t.side, price: t.price });
      }
      for (const e of it.result.events) {
        if (e.type === "MarketCreated") newMarkets.push(e.market);
        if (e.type === "MarketStatusChanged") this.publish(`ticker.${e.symbol}`, () => ({ type: "status", status: e.status }));
      }
    }
    for (const m of newMarkets) void this.initSymbol(m);

    // book deltas (absolute quantities)
    for (const [symbol, levels] of touched) {
      const st = this.symbols.get(symbol);
      const m = ex.market(symbol);
      if (!st || !m) continue;
      const book = ex.book(symbol)!;
      const changes: Array<[Side, string, string]> = [];
      for (const { side, price } of levels.values()) {
        const qty = book.levelQty(side, price);
        const mirror = side === "buy" ? st.bids : st.asks;
        if (qty === 0n) mirror.delete(price);
        else mirror.set(price, qty);
        changes.push([side, fmtPrice(m, price), fmtQty(m, qty)]);
      }
      st.bookSeq++;
      const seq = st.bookSeq;
      this.publish(`book.${symbol}`, () => ({ type: "delta", seq, changes }));
    }

    // trades, candles, ticker
    const tickerSymbols = new Set(touched.keys());
    for (const it of items) {
      for (const e of it.result.events) {
        if (e.type !== "Trade") continue;
        const t = e.trade;
        const st = this.symbols.get(t.symbol);
        const m = ex.market(t.symbol);
        if (!st || !m) continue;
        st.tradeSeq++;
        st.last = t.price;
        const msg = tradeJson(m, t);
        st.recent.push(msg);
        if (st.recent.length > 50) st.recent.shift();
        const seq = st.tradeSeq;
        this.publish(`trades.${t.symbol}`, () => ({ type: "trade", ...msg, logSeq: msg.seq, seq }));
        for (const [iv, ms] of Object.entries(CANDLE_INTERVALS)) {
          const bucket = Math.floor(t.ts / ms) * ms;
          let c = st.candles.get(iv) ?? null;
          if (!c || c.t !== bucket) c = { t: bucket, o: t.price, h: t.price, l: t.price, c: t.price, v: 0n, n: 0 };
          c.h = c.h > t.price ? c.h : t.price;
          c.l = c.l < t.price ? c.l : t.price;
          c.c = t.price;
          c.v += t.qty;
          c.n++;
          st.candles.set(iv, c);
        }
        tickerSymbols.add(t.symbol);
      }
    }
    for (const symbol of tickerSymbols) {
      const st = this.symbols.get(symbol);
      const m = ex.market(symbol);
      if (!st || !m) continue;
      for (const iv of Object.keys(CANDLE_INTERVALS)) {
        const c = st.candles.get(iv);
        if (!c) continue;
        const seq = (st.candleSeq.get(iv) ?? 0) + 1;
        st.candleSeq.set(iv, seq);
        this.publish(`candles.${symbol}.${iv}`, () => ({ type: "candle", seq, candle: candleJson(m, c) }));
      }
      st.tickerSeq++;
      const seq = st.tickerSeq;
      this.publish(`ticker.${symbol}`, () => ({ type: "ticker", seq, ...this.ticker(symbol) }));
    }

    // private: orders and balances
    if (this.byAccount.size) {
      const orderIds = new Set<number>();
      const balances = new Set<string>();
      for (const it of items) {
        for (const id of it.result.changedOrders) orderIds.add(id);
        for (const k of it.result.changedBalances) balances.add(k);
      }
      for (const id of orderIds) {
        const o = ex.getOrder(id);
        if (!o || !this.byAccount.has(o.accountId)) continue;
        const msg = { ch: "orders", type: "order", order: orderJson(ex.market(o.symbol), o) };
        for (const c of this.byAccount.get(o.accountId)!) if (c.channels.has("orders")) this.send(c, msg);
      }
      const seen = new Set<string>();
      for (const key of balances) {
        const [kind, accountId, asset] = key.split(":");
        if (kind !== "acct" || !accountId || !asset || !this.byAccount.has(accountId) || seen.has(`${accountId}:${asset}`)) continue;
        seen.add(`${accountId}:${asset}`);
        const msg = {
          ch: "orders",
          type: "balance",
          asset,
          available: fmtAsset(asset, ex.ledger.available(accountId, asset)),
          reserved: fmtAsset(asset, ex.ledger.reserved(accountId, asset)),
        };
        for (const c of this.byAccount.get(accountId)!) if (c.channels.has("orders")) this.send(c, msg);
      }
    }
  }

  // ---------------------------------------------------------------- read model (committed)

  /** Committed book from the mirror, best first. */
  book(symbol: string, depth = 50): { seq: number; bids: Array<[string, string]>; asks: Array<[string, string]> } | null {
    const st = this.symbols.get(symbol);
    const m = this.getExchange().market(symbol);
    if (!st || !m) return null;
    const side = (map: Map<bigint, bigint>, desc: boolean) =>
      [...map.entries()]
        .sort((a, b) => (desc ? (a[0] < b[0] ? 1 : -1) : a[0] < b[0] ? -1 : 1))
        .slice(0, depth)
        .map(([p, q]) => [fmtPrice(m, p), fmtQty(m, q)] as [string, string]);
    return { seq: st.bookSeq, bids: side(st.bids, true), asks: side(st.asks, false) };
  }

  ticker(symbol: string) {
    const st = this.symbols.get(symbol);
    const m = this.getExchange().market(symbol);
    if (!st || !m) return null;
    let bb: bigint | null = null;
    let ba: bigint | null = null;
    for (const p of st.bids.keys()) if (bb === null || p > bb) bb = p;
    for (const p of st.asks.keys()) if (ba === null || p < ba) ba = p;
    return {
      symbol,
      bestBid: bb === null ? null : fmtPrice(m, bb),
      bestBidQty: bb === null ? null : fmtQty(m, st.bids.get(bb)!),
      bestAsk: ba === null ? null : fmtPrice(m, ba),
      bestAskQty: ba === null ? null : fmtQty(m, st.asks.get(ba)!),
      last: st.last === null ? null : fmtPrice(m, st.last),
      status: m.status,
    };
  }

  recentTrades(symbol: string) {
    return this.symbols.get(symbol)?.recent ?? null;
  }

  // ---------------------------------------------------------------- websocket plumbing

  attach(server: Server, path = "/v1/ws"): void {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
    server.on("upgrade", (req: IncomingMessage, socket, head) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname !== path) {
        socket.destroy();
        return;
      }
      this.wss!.handleUpgrade(req, socket, head, (ws) => this.onConnection(ws, req));
    });
    const heartbeat = setInterval(() => {
      for (const ws of this.wss?.clients ?? []) if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 30_000);
    heartbeat.unref();
  }

  close(): void {
    for (const ws of this.wss?.clients ?? []) ws.terminate();
    this.wss?.close();
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const client: Client = { ws, channels: new Set(), accountId: null, headers: { cookie: req.headers.cookie, origin: req.headers.origin, host: (req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host } };
    this.stats.connections++;
    this.send(client, { type: "hello", channels: ["book.<S>", "trades.<S>", "ticker.<S>", "candles.<S>.<1m|5m|1h>", "orders (auth)"], simulation: true });
    ws.on("message", (data) => {
      let msg: { op?: string; channel?: string; apiKey?: string; session?: boolean };
      try {
        msg = JSON.parse(data.toString());
      } catch {
        this.send(client, { type: "error", code: "BAD_MESSAGE" });
        return;
      }
      void this.handle(client, msg);
    });
    ws.on("close", () => this.drop(client));
    ws.on("error", () => this.drop(client));
  }

  private async handle(client: Client, msg: { op?: string; channel?: string; apiKey?: string; session?: boolean }): Promise<void> {
    if (msg.op === "auth") {
      const p = msg.session === true && this.sessionResolver ? await this.sessionResolver(client.headers) : this.keys.resolve(msg.apiKey);
      if (!p) return this.send(client, { type: "error", code: "UNAUTHORIZED" });
      client.accountId = p.accountId;
      let set = this.byAccount.get(p.accountId);
      if (!set) this.byAccount.set(p.accountId, (set = new Set()));
      set.add(client);
      return this.send(client, { type: "authenticated", accountId: p.accountId });
    }
    if (msg.op === "unsubscribe" && msg.channel) {
      client.channels.delete(msg.channel);
      this.subs.get(msg.channel)?.delete(client);
      return this.send(client, { type: "unsubscribed", ch: msg.channel });
    }
    if (msg.op !== "subscribe" || typeof msg.channel !== "string") return this.send(client, { type: "error", code: "BAD_MESSAGE" });
    const ch = msg.channel;
    if (client.channels.size >= this.maxChannels) return this.send(client, { type: "error", code: "TOO_MANY_CHANNELS" });

    if (ch === "orders") {
      if (!client.accountId) return this.send(client, { type: "error", code: "UNAUTHORIZED", ch });
      client.channels.add(ch);
      return this.send(client, { ch, type: "subscribed" });
    }
    const [kind, symbol, iv] = ch.split(".");
    const m = symbol ? this.getExchange().market(symbol) : undefined;
    if (!m || !this.symbols.has(symbol!)) return this.send(client, { type: "error", code: "UNKNOWN_CHANNEL", ch });

    // Subscribe first, then send the snapshot: both happen in this same synchronous turn, so no
    // committed delta can fall between them.
    if (kind === "book") {
      this.join(client, ch);
      return this.send(client, { ch, type: "snapshot", ...this.book(symbol!, 500)! });
    }
    if (kind === "trades") {
      this.join(client, ch);
      return this.send(client, { ch, type: "snapshot", seq: this.symbols.get(symbol!)!.tradeSeq, trades: this.recentTrades(symbol!) });
    }
    if (kind === "ticker") {
      this.join(client, ch);
      return this.send(client, { ch, type: "ticker", seq: this.symbols.get(symbol!)!.tickerSeq, ...this.ticker(symbol!) });
    }
    if (kind === "candles" && iv && CANDLE_INTERVALS[iv]) {
      const candles = await this.loadCandles(symbol!, CANDLE_INTERVALS[iv]!, 120);
      this.join(client, ch);
      return this.send(client, { ch, type: "snapshot", seq: this.symbols.get(symbol!)!.candleSeq.get(iv) ?? 0, candles: candles.map((c) => candleJson(m, c)) });
    }
    return this.send(client, { type: "error", code: "UNKNOWN_CHANNEL", ch });
  }

  private join(client: Client, ch: string): void {
    client.channels.add(ch);
    let set = this.subs.get(ch);
    if (!set) this.subs.set(ch, (set = new Set()));
    set.add(client);
  }

  private drop(client: Client): void {
    for (const ch of client.channels) this.subs.get(ch)?.delete(client);
    client.channels.clear();
    if (client.accountId) this.byAccount.get(client.accountId)?.delete(client);
  }

  /** Serialize once per message, then send to every subscriber. */
  private publish(ch: string, build: () => Record<string, unknown>): void {
    const set = this.subs.get(ch);
    if (!set || set.size === 0) return;
    const text = JSON.stringify({ ch, ...build() });
    for (const c of set) this.sendRaw(c, text);
  }

  private send(c: Client, msg: Record<string, unknown>): void {
    this.sendRaw(c, JSON.stringify(msg));
  }

  private sendRaw(c: Client, text: string): void {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    if (c.ws.bufferedAmount > this.maxBuffered) {
      // Bounded buffer: drop the slow consumer; it must reconnect and take a fresh snapshot.
      this.stats.slowConsumerDisconnects++;
      this.drop(c);
      c.ws.terminate();
      return;
    }
    this.stats.messages++;
    c.ws.send(text);
  }
}

export function candleJson(m: Market, c: Candle) {
  return { t: c.t, o: fmtPrice(m, c.o), h: fmtPrice(m, c.h), l: fmtPrice(m, c.l), c: fmtPrice(m, c.c), v: fmtQty(m, c.v), n: c.n };
}
