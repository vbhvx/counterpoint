import { useEffect, useState } from "react";
import { api, ApiError, type Market } from "../api";

interface Plan {
  symbol: string;
  side: "buy" | "sell";
  requested: string;
  routed: string;
  unfilled: string;
  slices: Array<{ venue: string; price: string; quantity: string; notional: string }>;
  venues: Array<{ venue: string; feeBps: number; quantity: string; notional: string; fee: string }>;
  grossNotional: string;
  fees: string;
  netNotional: string;
  averagePrice: string | null;
  netAveragePrice: string | null;
  bestSingleVenue: { venue: string; netNotional: string } | null;
  improvement: string | null;
  venuesConsidered: Array<{ venue: string; feeBps: number; simulated: boolean }>;
}

export function RoutePage() {
  const [markets, setMarkets] = useState<Market[]>([]);
  const [symbol, setSymbol] = useState("SIM-CRD");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [quantity, setQuantity] = useState("5.000");
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<{ markets: Market[] }>("GET", "/v1/markets").then((r) => setMarkets(r.markets)).catch(() => setMarkets([]));
  }, []);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      setPlan(await api<Plan>("GET", `/v1/route/quote?${new URLSearchParams({ symbol, side, quantity })}`));
    } catch (e) {
      setPlan(null);
      setError(e instanceof ApiError ? e.message : "request failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="page">
      <h1>Smart order router</h1>
      <p className="hint">
        Splits an order across venues, each with its own book and fee, for the best fee-adjusted price. COUNTERPOINT is the live book; ARCADE and BRIGHTON are{" "}
        <strong>simulated</strong> venues generated around its price. This is a plan only: nothing is placed.
      </p>
      <form className="replay-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <label>Market
          <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
            {(markets.length ? markets : [{ symbol }]).map((m) => <option key={m.symbol}>{m.symbol}</option>)}
          </select>
        </label>
        <label>Side
          <select value={side} onChange={(e) => setSide(e.target.value as "buy" | "sell")}>
            <option value="buy">Buy</option>
            <option value="sell">Sell</option>
          </select>
        </label>
        <label>Quantity<input inputMode="decimal" value={quantity} onChange={(e) => setQuantity(e.target.value)} /></label>
        <button type="submit" className={`go ${side}`} disabled={busy}>{busy ? "Routing…" : "Find best route"}</button>
      </form>
      {error && <p className="err" role="alert">{error}</p>}
      {!plan && !error && <p className="empty">Choose a market and a quantity (a multiple of the lot size) to see a plan.</p>}
      {plan && (
        <section className="panel" aria-live="polite" style={{ marginTop: 12 }}>
          <h2>Plan: {plan.side} {plan.routed} of {plan.requested}</h2>
          {Number(plan.unfilled) > 0 && <p className="err">Only {plan.routed} is available across all venues; {plan.unfilled} cannot be filled.</p>}
          <div className="scroll-x">
            <table className="num">
              <thead><tr><th>Venue</th><th>Fee</th><th>Quantity</th><th>Notional</th><th>Fee paid</th></tr></thead>
              <tbody>
                {plan.venues.map((v) => (
                  <tr key={v.venue}>
                    <td>{v.venue}{v.venue !== "COUNTERPOINT" ? " (simulated)" : ""}</td><td>{(v.feeBps / 100).toFixed(2)}%</td><td>{v.quantity}</td><td>{v.notional}</td><td>{v.fee}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <dl className="kv">
            <dt>Average price</dt><dd>{plan.averagePrice ?? "–"}</dd>
            <dt>Average price after fees</dt><dd>{plan.netAveragePrice ?? "–"}</dd>
            <dt>Total {plan.side === "buy" ? "cost" : "proceeds"} after fees</dt><dd>{plan.netNotional}</dd>
            <dt>Best single venue</dt><dd>{plan.bestSingleVenue ? `${plan.bestSingleVenue.venue}, ${plan.bestSingleVenue.netNotional}` : "none can fill the whole order"}</dd>
            <dt>Saved by splitting</dt><dd className={plan.improvement && Number(plan.improvement) > 0 ? "buy" : ""}>{plan.improvement ?? "–"}</dd>
          </dl>
          <details>
            <summary>Slices ({plan.slices.length})</summary>
            <table className="num">
              <thead><tr><th>Venue</th><th>Price</th><th>Quantity</th><th>Notional</th></tr></thead>
              <tbody>{plan.slices.map((s, i) => <tr key={i}><td>{s.venue}</td><td>{s.price}</td><td>{s.quantity}</td><td>{s.notional}</td></tr>)}</tbody>
            </table>
          </details>
        </section>
      )}
    </div>
  );
}
