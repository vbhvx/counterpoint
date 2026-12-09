import { useCallback, useEffect, useMemo, useState } from "react";
import { api, ApiError, useBook, useChannel, type Balance, type CandleMsg, type Market, type Order, type TradeMsg } from "../api";
import type { Session } from "../main";
import { SignInPanel } from "./Account";

export function TradePage({ session }: { session: Session }) {
  const [markets, setMarkets] = useState<Market[]>([]);
  const [symbol, setSymbol] = useState(() => new URLSearchParams(location.search).get("m") ?? "SIM-CRD");
  useEffect(() => {
    api<{ markets: Market[] }>("GET", "/v1/markets").then((r) => setMarkets(r.markets)).catch(() => setMarkets([]));
  }, []);
  const market = markets.find((m) => m.symbol === symbol);
  const book = useBook(symbol);
  const trades = useChannel<TradeMsg[]>(`trades.${symbol}`, (prev, m) => (m.type === "snapshot" ? [...(m.trades as TradeMsg[])].reverse() : m.type === "trade" ? [m as unknown as TradeMsg, ...prev].slice(0, 60) : prev), []);
  const ticker = useChannel<Record<string, unknown> | null>(`ticker.${symbol}`, (p, m) => (m.type === "ticker" ? m : p), null);
  const candles = useChannel<CandleMsg[]>(
    `candles.${symbol}.1m`,
    (prev, m) => {
      if (m.type === "snapshot") return m.candles as CandleMsg[];
      if (m.type !== "candle") return prev;
      const c = m.candle as CandleMsg;
      const last = prev[prev.length - 1];
      return last && last.t === c.t ? [...prev.slice(0, -1), c] : [...prev, c].slice(-120);
    },
    [],
  );
  const [prefill, setPrefill] = useState<{ price: string; side: "buy" | "sell" } | null>(null);

  return (
    <div className="trade">
      <section className="panel bar" aria-label="Market">
        <label className="sr" htmlFor="mkt">
          Market
        </label>
        <select id="mkt" value={symbol} onChange={(e) => setSymbol(e.target.value)}>
          {(markets.length ? markets : [{ symbol }]).map((m) => (
            <option key={m.symbol} value={m.symbol}>
              {m.symbol}
            </option>
          ))}
        </select>
        <Stat label="Last" value={(ticker?.last as string) ?? "–"} />
        <Stat label="Best bid" value={(ticker?.bestBid as string) ?? "–"} tone="buy" />
        <Stat label="Best ask" value={(ticker?.bestAsk as string) ?? "–"} tone="sell" />
        <Stat label="Spread" value={ticker?.bestBid && ticker?.bestAsk ? (Number(ticker.bestAsk) - Number(ticker.bestBid)).toFixed(market?.priceDecimals ?? 2) : "–"} />
        <Stat label="Status" value={market?.status ?? "–"} />
        <Stat label="Book seq" value={String(book.seq)} />
      </section>

      <section className="panel book" aria-label="Order book">
        <h2>Order book</h2>
        <OrderBook book={book} onPick={(price, side) => setPrefill({ price, side })} />
      </section>

      <section className="panel chart" aria-label="Price chart">
        <h2>Price · 1m candles</h2>
        <CandleChart candles={candles} />
        <h2>Depth</h2>
        <DepthChart bids={book.bids} asks={book.asks} />
      </section>

      <section className="panel trades" aria-label="Recent trades">
        <h2>Trades</h2>
        <table className="num">
          <thead>
            <tr>
              <th>Price</th>
              <th>Qty</th>
              <th>Time</th>
            </tr>
          </thead>
          <tbody>
            {trades.map((t) => (
              <tr key={t.id} className={t.takerSide}>
                <td>{t.price}</td>
                <td>{t.quantity}</td>
                <td>{new Date(t.ts).toLocaleTimeString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {trades.length === 0 && <p className="empty">No trades yet. Run the bots or place an order.</p>}
      </section>

      <section className="panel entry" aria-label="Order entry">
        <h2>Place order</h2>
        {session.key && market ? <OrderEntry market={market} prefill={prefill} /> : session.key ? <p className="empty">Loading market…</p> : <SignInPanel session={session} compact />}
      </section>

      <section className="panel mine" aria-label="Your orders and balances">
        {session.key ? <MyActivity symbol={symbol} /> : <p className="empty">Sign in with a simulated account to see orders and balances.</p>}
      </section>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="stat">
      <span>{label}</span>
      <b className={tone}>{value}</b>
    </div>
  );
}

function OrderBook({ book, onPick }: { book: { bids: Array<[string, string]>; asks: Array<[string, string]> }; onPick: (p: string, side: "buy" | "sell") => void }) {
  const rows = 14;
  const asks = book.asks.slice(0, rows).reverse();
  const bids = book.bids.slice(0, rows);
  const max = Math.max(1, ...[...asks, ...bids].map(([, q]) => Number(q)));
  const row = (side: "buy" | "sell") => ([p, q]: [string, string]) => (
    <tr key={side + p} className={side} onClick={() => onPick(p, side === "buy" ? "sell" : "buy")} title="Click to use this price">
      <td>{p}</td>
      <td>{q}</td>
      <td className="bar-cell" aria-hidden>
        <i style={{ width: `${(Number(q) / max) * 100}%` }} />
      </td>
    </tr>
  );
  return (
    <table className="num ob">
      <thead>
        <tr>
          <th>Price</th>
          <th>Qty</th>
          <th aria-hidden />
        </tr>
      </thead>
      <tbody>
        {asks.map(row("sell"))}
        <tr className="mid">
          <td colSpan={3}>{book.bids[0] && book.asks[0] ? `spread ${(Number(book.asks[0][0]) - Number(book.bids[0][0])).toFixed(2)}` : "book empty: run the bots"}</td>
        </tr>
        {bids.map(row("buy"))}
      </tbody>
    </table>
  );
}

function DepthChart({ bids, asks }: { bids: Array<[string, string]>; asks: Array<[string, string]> }) {
  const W = 480;
  const H = 150;
  const cum = (levels: Array<[string, string]>) => {
    let s = 0;
    return levels.slice(0, 40).map(([p, q]) => [Number(p), (s += Number(q))] as [number, number]);
  };
  const b = cum(bids);
  const a = cum(asks);
  if (!b.length && !a.length) return <p className="empty">No depth yet.</p>;
  const prices = [...b, ...a].map(([p]) => p);
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  const vmax = Math.max(1, ...[...b, ...a].map(([, v]) => v));
  const x = (p: number) => (hi === lo ? W / 2 : ((p - lo) / (hi - lo)) * W);
  const y = (v: number) => H - (v / vmax) * (H - 8);
  const path = (pts: Array<[number, number]>) => (pts.length ? `M${x(pts[0]![0])},${H} ` + pts.map(([p, v]) => `L${x(p)},${y(v)}`).join(" ") + ` L${x(pts[pts.length - 1]![0])},${H} Z` : "");
  return (
    <svg className="depth" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Cumulative depth: bids left, asks right">
      <path d={path(b)} className="buy" />
      <path d={path(a)} className="sell" />
      <text x={4} y={14}>{lo.toFixed(2)}</text>
      <text x={W - 4} y={14} textAnchor="end">
        {hi.toFixed(2)}
      </text>
    </svg>
  );
}

function CandleChart({ candles }: { candles: CandleMsg[] }) {
  const W = 480;
  const H = 170;
  const cs = candles.slice(-60);
  if (!cs.length) return <p className="empty">No candles yet: trades make candles.</p>;
  const hi = Math.max(...cs.map((c) => Number(c.h)));
  const lo = Math.min(...cs.map((c) => Number(c.l)));
  const y = (v: number) => (hi === lo ? H / 2 : 6 + ((hi - v) / (hi - lo)) * (H - 12));
  const step = W / Math.max(cs.length, 20);
  return (
    <svg className="candles" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Last ${cs.length} one-minute candles`}>
      {cs.map((c, i) => {
        const up = Number(c.c) >= Number(c.o);
        const cx = i * step + step / 2;
        return (
          <g key={c.t} className={up ? "buy" : "sell"}>
            <line x1={cx} x2={cx} y1={y(Number(c.h))} y2={y(Number(c.l))} />
            <rect x={cx - step * 0.32} width={step * 0.64} y={y(Math.max(Number(c.o), Number(c.c)))} height={Math.max(1.5, Math.abs(y(Number(c.o)) - y(Number(c.c))))} />
          </g>
        );
      })}
      <text x={W - 4} y={12} textAnchor="end">
        {hi.toFixed(2)}
      </text>
      <text x={W - 4} y={H - 3} textAnchor="end">
        {lo.toFixed(2)}
      </text>
    </svg>
  );
}

function OrderEntry({ market, prefill }: { market: Market; prefill: { price: string; side: "buy" | "sell" } | null }) {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [type, setType] = useState<"limit" | "market">("limit");
  const [tif, setTif] = useState<"GTC" | "IOC">("GTC");
  const [price, setPrice] = useState("");
  const [qty, setQty] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (prefill) {
      setPrice(prefill.price);
      setSide(prefill.side);
      setType("limit");
    }
  }, [prefill]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    // One id per click: a network retry reuses it, so the order is placed at most once.
    const clientOrderId = `web-${crypto.randomUUID()}`;
    try {
      const r = await api<{ order: Order }>("POST", "/v1/orders", {
        symbol: market.symbol,
        clientOrderId,
        side,
        type,
        ...(type === "limit" ? { price, timeInForce: tif } : {}),
        quantity: qty,
      });
      const o = r.order;
      setMsg({ ok: true, text: `${o.state}: ${o.side} ${o.quantity} @ ${o.price ?? "market"} · filled ${o.filled}${o.cancelReason ? ` · ${o.cancelReason}` : ""}` });
    } catch (err) {
      setMsg({ ok: false, text: err instanceof ApiError ? `${err.code}: ${err.message}` : "Network error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="entry-form" onSubmit={submit}>
      <div className="seg" role="group" aria-label="Side">
        <button type="button" className={side === "buy" ? "on buy" : ""} aria-pressed={side === "buy"} onClick={() => setSide("buy")}>
          Buy {market.base}
        </button>
        <button type="button" className={side === "sell" ? "on sell" : ""} aria-pressed={side === "sell"} onClick={() => setSide("sell")}>
          Sell {market.base}
        </button>
      </div>
      <div className="seg" role="group" aria-label="Order type">
        {(["limit", "market"] as const).map((t) => (
          <button type="button" key={t} className={type === t ? "on" : ""} aria-pressed={type === t} onClick={() => setType(t)}>
            {t}
          </button>
        ))}
      </div>
      {type === "limit" && (
        <>
          <label>
            Price ({market.quote}) <small>tick {market.tickSize}</small>
            <input inputMode="decimal" required value={price} onChange={(e) => setPrice(e.target.value)} placeholder={market.tickSize} />
          </label>
          <label>
            Time in force
            <select value={tif} onChange={(e) => setTif(e.target.value as "GTC" | "IOC")}>
              <option value="GTC">GTC · rest until filled or canceled</option>
              <option value="IOC">IOC · fill now, cancel the rest</option>
            </select>
          </label>
        </>
      )}
      <label>
        Quantity ({market.base}) <small>lot {market.lotSize}</small>
        <input inputMode="decimal" required value={qty} onChange={(e) => setQty(e.target.value)} placeholder={market.lotSize} />
      </label>
      {type === "limit" && price && qty && <p className="hint">Reserves {side === "buy" ? `${(Number(price) * Number(qty)).toFixed(market.priceDecimals)} ${market.quote}` : `${qty} ${market.base}`} until filled or canceled.</p>}
      <button className={`go ${side}`} disabled={busy}>
        {busy ? "Sending…" : `${side === "buy" ? "Buy" : "Sell"} ${market.base}`}
      </button>
      {msg && (
        <p className={msg.ok ? "ok" : "err"} role="status">
          {msg.text}
        </p>
      )}
    </form>
  );
}

function MyActivity({ symbol }: { symbol: string }) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [tab, setTab] = useState<"open" | "closed">("open");
  const load = useCallback(() => {
    api<{ orders: Order[] }>("GET", `/v1/orders?status=${tab}&limit=50`).then((r) => setOrders(r.orders)).catch(() => undefined);
    api<{ balances: Balance[] }>("GET", "/v1/balances").then((r) => setBalances(r.balances)).catch(() => undefined);
  }, [tab]);
  useEffect(load, [load]);
  // private channel: refresh on any update for this account (debounced)
  const tick = useChannel<number>("orders", (n) => n + 1, 0);
  useEffect(() => {
    const t = setTimeout(load, 150);
    return () => clearTimeout(t);
  }, [tick, load]);
  const cancel = async (id: string) => {
    await api("DELETE", `/v1/orders/${id}`).catch(() => undefined);
    load();
  };
  const cancelAll = async () => {
    await api("DELETE", `/v1/orders?symbol=${symbol}`).catch(() => undefined);
    load();
  };
  const sorted = useMemo(() => orders, [orders]);
  return (
    <div className="activity">
      <div>
        <h2>Balances</h2>
        <table className="num">
          <thead>
            <tr>
              <th>Asset</th>
              <th>Available</th>
              <th>Reserved</th>
            </tr>
          </thead>
          <tbody>
            {balances.map((b) => (
              <tr key={b.asset}>
                <td>{b.asset}</td>
                <td>{b.available}</td>
                <td>{b.reserved}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div>
        <div className="row">
          <h2>Orders</h2>
          <div className="seg small" role="group" aria-label="Order filter">
            {(["open", "closed"] as const).map((t) => (
              <button key={t} type="button" className={tab === t ? "on" : ""} aria-pressed={tab === t} onClick={() => setTab(t)}>
                {t}
              </button>
            ))}
          </div>
          {tab === "open" && orders.length > 0 && (
            <button type="button" className="link" onClick={cancelAll}>
              Cancel all in {symbol}
            </button>
          )}
        </div>
        <table className="num">
          <thead>
            <tr>
              <th>Market</th>
              <th>Side</th>
              <th>Price</th>
              <th>Qty</th>
              <th>Filled</th>
              <th>State</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {sorted.map((o) => (
              <tr key={o.id}>
                <td>{o.symbol}</td>
                <td className={o.side}>{o.side}</td>
                <td>{o.price ?? "mkt"}</td>
                <td>{o.quantity}</td>
                <td>{o.filled}</td>
                <td title={o.rejectReason ?? o.cancelReason ?? ""}>{o.state}</td>
                <td>
                  {(o.state === "NEW" || o.state === "PARTIAL") && (
                    <button type="button" className="link" onClick={() => cancel(o.id)}>
                      Cancel
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {orders.length === 0 && <p className="empty">No {tab} orders.</p>}
      </div>
    </div>
  );
}
