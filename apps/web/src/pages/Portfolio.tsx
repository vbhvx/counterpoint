import { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import type { Session } from "../main";
import { SignInPanel } from "./Account";

interface PositionRow {
  symbol: string;
  openQuantity: string;
  averageCost: string | null;
  costBasis: string | null;
  mark: string | null;
  marketValue: string | null;
  realizedPnl: string | null;
  unrealizedPnl: string | null;
  untrackedSoldQuantity: string;
  lots: Array<{ price: string; quantity: string }>;
}
interface Positions {
  positions: PositionRow[];
  totals: { realizedPnl: string; unrealizedPnl: string | null };
  fills: number;
  truncated: boolean;
  notes: string[];
}
interface Risk {
  quoteAsset: string;
  totalValue: string;
  holdings: Array<{ asset: string; value: string; shareBps: number }>;
  unvalued: string[];
  hhiBps: number;
  exposureBps: number;
  drawdown: { max: string; bps: number; currentPnl: string; peakPnl: string; points: number; truncated: boolean; curve: string[] };
  limits: { maxPositionBps: number; maxExposureBps: number; maxDrawdownBps: number; minCash: string };
  alerts: Array<{ code: string; level: "warn" | "breach"; subject: string; value: string; limit: string; unit: string }>;
  notes: string[];
}

const pct = (bps: number) => `${(bps / 100).toFixed(2)}%`;
const signed = (v: string | null) => (v === null ? "–" : v);
const cls = (v: string | null) => (v === null || Number(v) === 0 ? "" : v.startsWith("-") ? "sell" : "buy");

const ALERT_TEXT: Record<string, string> = {
  POSITION_CONCENTRATION: "Position concentration",
  EXPOSURE: "Exposure to non-cash assets",
  DRAWDOWN: "Drawdown",
  LOW_CASH: "Cash floor",
};

export function PortfolioPage({ session }: { session: Session }) {
  const [pos, setPos] = useState<Positions | null>(null);
  const [risk, setRisk] = useState<Risk | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [limits, setLimits] = useState({ maxPositionBps: "6000", maxExposureBps: "8000", maxDrawdownBps: "1500", minCash: "0" });

  const loadPositions = () =>
    api<Positions>("GET", "/v1/portfolio/positions").then(setPos).catch((e: unknown) => setError(e instanceof ApiError ? e.message : "could not load positions"));
  const loadRisk = () => {
    const q = new URLSearchParams(limits).toString();
    return api<Risk>("GET", `/v1/portfolio/risk?${q}`)
      .then((r) => {
        setRisk(r);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof ApiError ? e.message : "could not load risk"));
  };
  useEffect(() => {
    if (!session.key) return;
    void loadPositions();
    void loadRisk();
  }, [session.key]);

  if (!session.key) return <div className="page narrow"><SignInPanel session={session} /></div>;
  return (
    <div className="page">
      <h1>Portfolio</h1>
      <p className="hint">
        Positions use FIFO cost basis from your own fills. Risk is computed from your balances and trade history. Simulated funds only.
      </p>
      {error && <p className="err" role="alert">{error}</p>}

      <section className="panel" aria-labelledby="pos-h">
        <div className="row">
          <h2 id="pos-h">Positions</h2>
          <button type="button" className="go" onClick={() => void loadPositions()}>Refresh</button>
        </div>
        {!pos && !error && <p className="empty">Loading…</p>}
        {pos && pos.positions.length === 0 && <p className="empty">No fills yet. Place an order on the Trade screen and it will appear here.</p>}
        {pos && pos.positions.length > 0 && (
          <div className="scroll-x">
            <table className="num">
              <thead>
                <tr><th>Market</th><th>Open qty</th><th>Avg cost</th><th>Cost basis</th><th>Mark</th><th>Value</th><th>Realized</th><th>Unrealized</th></tr>
              </thead>
              <tbody>
                {pos.positions.map((p) => (
                  <tr key={p.symbol} title={p.lots.map((l) => `${l.quantity} @ ${l.price}`).join("\n")}>
                    <td>{p.symbol}</td>
                    <td>{p.openQuantity}</td>
                    <td>{signed(p.averageCost)}</td>
                    <td>{signed(p.costBasis)}</td>
                    <td>{signed(p.mark)}</td>
                    <td>{signed(p.marketValue)}</td>
                    <td className={cls(p.realizedPnl)}>{signed(p.realizedPnl)}</td>
                    <td className={cls(p.unrealizedPnl)}>{signed(p.unrealizedPnl)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <td colSpan={6}>Total (CRD)</td>
                  <td className={cls(pos.totals.realizedPnl)}>{pos.totals.realizedPnl}</td>
                  <td className={cls(pos.totals.unrealizedPnl)}>{signed(pos.totals.unrealizedPnl)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
        {pos?.positions.some((p) => Number(p.untrackedSoldQuantity) > 0) && (
          <p className="empty">Some sells came from deposited inventory with no cost basis; those units are excluded from P&amp;L.</p>
        )}
        {pos?.truncated && <p className="empty">History was cut at the first 20,000 fills.</p>}
      </section>

      <section className="panel" aria-labelledby="risk-h" style={{ marginTop: 12 }}>
        <div className="row">
          <h2 id="risk-h">Risk</h2>
          <button type="button" className="go" onClick={() => void loadRisk()}>Recalculate</button>
        </div>
        <form className="replay-form" onSubmit={(e) => { e.preventDefault(); void loadRisk(); }}>
          <label>Max position %<input inputMode="numeric" value={limits.maxPositionBps} onChange={(e) => setLimits({ ...limits, maxPositionBps: e.target.value })} aria-label="Max position in basis points" /></label>
          <label>Max exposure %<input inputMode="numeric" value={limits.maxExposureBps} onChange={(e) => setLimits({ ...limits, maxExposureBps: e.target.value })} aria-label="Max exposure in basis points" /></label>
          <label>Max drawdown %<input inputMode="numeric" value={limits.maxDrawdownBps} onChange={(e) => setLimits({ ...limits, maxDrawdownBps: e.target.value })} aria-label="Max drawdown in basis points" /></label>
          <label>Min cash (CRD)<input inputMode="decimal" value={limits.minCash} onChange={(e) => setLimits({ ...limits, minCash: e.target.value })} aria-label="Minimum cash" /></label>
        </form>
        <p className="empty">Limits are in basis points (100 = 1%).</p>
        {!risk && !error && <p className="empty">Loading…</p>}
        {risk && (
          <>
            {risk.alerts.length === 0 ? <p className="ok">No limit alerts.</p> : (
              <ul className="alerts">
                {risk.alerts.map((a, i) => (
                  <li key={i} className={a.level === "breach" ? "err" : "warn"}>
                    <strong>{a.level === "breach" ? "Breach" : "Warning"}</strong>: {ALERT_TEXT[a.code] ?? a.code} ({a.subject}) is {a.value} {a.unit} against a limit of {a.limit} {a.unit}.
                  </li>
                ))}
              </ul>
            )}
            <div className="replay-grid">
              <div>
                <h3>Concentration</h3>
                <p className="empty">Total {risk.totalValue} {risk.quoteAsset} · HHI {risk.hhiBps} · exposure {pct(risk.exposureBps)}</p>
                {risk.holdings.length === 0 && <p className="empty">No holdings.</p>}
                {risk.holdings.map((h) => (
                  <div key={h.asset} className="share">
                    <span>{h.asset}</span>
                    <span className="track" role="img" aria-label={`${h.asset} ${pct(h.shareBps)}`}><span className="fill" style={{ width: `${h.shareBps / 100}%` }} /></span>
                    <span>{pct(h.shareBps)}</span>
                  </div>
                ))}
                {risk.unvalued.length > 0 && <p className="empty">No price for {risk.unvalued.join(", ")}; excluded.</p>}
              </div>
              <div>
                <h3>Max drawdown</h3>
                <p className="empty">{risk.drawdown.max} {risk.quoteAsset} ({pct(risk.drawdown.bps)}) · P&amp;L now {risk.drawdown.currentPnl}</p>
                <Spark points={risk.drawdown.curve} />
                {risk.drawdown.points === 0 && <p className="empty">No fills yet.</p>}
                {risk.drawdown.truncated && <p className="empty">Tape cut at 20,000 trades.</p>}
              </div>
            </div>
            <p className="empty">{risk.notes.join(" ")}</p>
          </>
        )}
      </section>
    </div>
  );
}

function Spark({ points }: { points: string[] }) {
  if (points.length < 2) return null;
  const ys = points.map(Number);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const span = hi - lo || 1;
  const d = ys.map((y, i) => `${i === 0 ? "M" : "L"}${((i / (ys.length - 1)) * 300).toFixed(1)},${(58 - ((y - lo) / span) * 52).toFixed(1)}`).join(" ");
  return (
    <svg viewBox="0 0 300 64" className="spark" role="img" aria-label={`Trade P&L from ${lo.toFixed(2)} to ${hi.toFixed(2)}`}>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}
