/**
 * Module 41.8 Sentinel: portfolio risk.
 *
 * Exposure and concentration from holdings valued in the quote asset, maximum drawdown from an
 * equity curve built from trade history, and simple limit alerts. Pure, deterministic, integer
 * math (shares in basis points use largest-remainder allocation so they always sum to 10,000).
 */
import { notional } from "../amount.js";
import type { Trade } from "../types.js";
import { PositionBook, type ScaleOf } from "./basis.js";

export const BPS = 10_000n;

// ------------------------------------------------------------------ valuation and concentration

export interface Balance {
  asset: string;
  /** Available plus reserved, minor units. */
  qty: bigint;
}

export interface Holding {
  asset: string;
  /** Value in quote minor units. */
  value: bigint;
}

/** Price and scale of `<asset>` against the quote asset, or undefined if there is no market. */
export type PriceOf = (asset: string) => { price: bigint; baseScale: bigint } | undefined;

export function valueHoldings(balances: readonly Balance[], quoteAsset: string, priceOf: PriceOf): { holdings: Holding[]; unvalued: string[] } {
  const holdings: Holding[] = [];
  const unvalued: string[] = [];
  for (const b of [...balances].sort((x, y) => cmp(x.asset, y.asset))) {
    if (b.qty <= 0n) continue;
    if (b.asset === quoteAsset) {
      holdings.push({ asset: b.asset, value: b.qty });
      continue;
    }
    const p = priceOf(b.asset);
    if (!p) unvalued.push(b.asset);
    else holdings.push({ asset: b.asset, value: notional(p.price, b.qty, p.baseScale) });
  }
  return { holdings, unvalued };
}

export interface Share {
  asset: string;
  value: bigint;
  bps: number;
}

export interface Concentration {
  total: bigint;
  shares: Share[];
  /** Herfindahl index in bps: sum of squared shares / 10,000 (10,000 = one holding). */
  hhiBps: number;
  /** Share of the largest non-quote holding; 0 when the portfolio is all cash. */
  topPositionBps: number;
  topPositionAsset: string | null;
  /** Share of everything that is not the quote asset. */
  exposureBps: number;
}

export function concentration(holdings: readonly Holding[], quoteAsset: string): Concentration {
  const live = holdings.filter((h) => h.value > 0n).sort((a, b) => cmp(a.asset, b.asset));
  const total = live.reduce((s, h) => s + h.value, 0n);
  if (total === 0n) return { total: 0n, shares: [], hhiBps: 0, topPositionBps: 0, topPositionAsset: null, exposureBps: 0 };
  // Largest remainder: floors first, then hand the missing basis points to the biggest remainders.
  const rows = live.map((h) => ({ asset: h.asset, value: h.value, bps: (h.value * BPS) / total, rem: (h.value * BPS) % total }));
  let missing = Number(BPS - rows.reduce((s, r) => s + r.bps, 0n));
  for (const r of [...rows].sort((a, b) => (a.rem === b.rem ? cmp(a.asset, b.asset) : a.rem > b.rem ? -1 : 1))) {
    if (missing === 0) break;
    r.bps += 1n;
    missing--;
  }
  const shares: Share[] = rows.map((r) => ({ asset: r.asset, value: r.value, bps: Number(r.bps) }));
  const hhiBps = Number(shares.reduce((s, x) => s + BigInt(x.bps) * BigInt(x.bps), 0n) / BPS);
  const positions = shares.filter((s) => s.asset !== quoteAsset);
  let top: Share | null = null;
  for (const s of positions) if (!top || s.bps > top.bps) top = s;
  return {
    total,
    shares,
    hhiBps,
    topPositionBps: top?.bps ?? 0,
    topPositionAsset: top?.asset ?? null,
    exposureBps: positions.reduce((s, x) => s + x.bps, 0),
  };
}

// ------------------------------------------------------------------ drawdown

export interface CurvePoint {
  seq: number;
  ts: number;
  /** Trade P&L so far (realized + unrealized at last traded prices - fees), quote minor units. */
  pnl: bigint;
}

/**
 * The account's trade P&L curve. `tape` is every trade of the markets of interest in log order;
 * the account's own fills move its positions, every trade moves the last-price mark of its market.
 * The curve starts at the account's first fill. Deposits are not flows in it (see docs, limits).
 */
export function equityCurve(tape: Iterable<Trade>, accountId: string, scaleOf: ScaleOf): CurvePoint[] {
  const book = new PositionBook(scaleOf);
  const marks = new Map<string, bigint>();
  const out: CurvePoint[] = [];
  let started = false;
  for (const t of tape) {
    marks.set(t.symbol, t.price);
    const mine = t.buyAccountId === accountId || t.sellAccountId === accountId;
    if (mine) {
      book.apply({ symbol: t.symbol, side: t.buyAccountId === accountId ? "buy" : "sell", price: t.price, qty: t.qty });
      started = true;
    }
    if (!started) continue;
    if (!mine && book.position(t.symbol).openQty === 0n) continue; // price move of a market we do not hold
    let pnl = 0n;
    for (const p of book.snapshot(marks)) pnl += p.realizedPnl + (p.unrealizedPnl ?? 0n) - p.fees;
    out.push({ seq: t.seq, ts: t.ts, pnl });
  }
  return out;
}

export interface Drawdown {
  /** Largest peak-to-trough fall, in the series' own units (never negative). */
  max: bigint;
  peakIndex: number;
  troughIndex: number;
  peakValue: bigint;
}

/** O(n) running-peak scan. `max` is 0 and both indices 0 for an empty or non-decreasing series. */
export function maxDrawdown(series: readonly bigint[]): Drawdown {
  let peakI = 0;
  let best: Drawdown = { max: 0n, peakIndex: 0, troughIndex: 0, peakValue: series[0] ?? 0n };
  for (let i = 1; i < series.length; i++) {
    if (series[i]! > series[peakI]!) peakI = i;
    const dd = series[peakI]! - series[i]!;
    if (dd > best.max) best = { max: dd, peakIndex: peakI, troughIndex: i, peakValue: series[peakI]! };
  }
  return best;
}

/** Drawdown as basis points of the peak equity (`startEquity + peak pnl`). 0 when the peak is not positive. */
export function drawdownBps(dd: Drawdown, startEquity: bigint): number {
  const peakEquity = startEquity + dd.peakValue;
  return peakEquity > 0n ? Number((dd.max * BPS) / peakEquity) : 0;
}

// ------------------------------------------------------------------ limits and alerts

export interface RiskLimits {
  /** Largest allowed share of one non-quote holding, bps. */
  maxPositionBps?: number;
  /** Largest allowed share of all non-quote holdings, bps. */
  maxExposureBps?: number;
  /** Largest allowed drawdown, bps of peak equity. */
  maxDrawdownBps?: number;
  /** Smallest allowed quote-asset cash, minor units. */
  minCash?: bigint;
}

export const DEFAULT_LIMITS: Required<RiskLimits> = { maxPositionBps: 6000, maxExposureBps: 8000, maxDrawdownBps: 1500, minCash: 0n };

export interface RiskMetrics {
  topPositionBps: number;
  topPositionAsset: string | null;
  exposureBps: number;
  drawdownBps: number;
  cash: bigint;
}

export type AlertCode = "POSITION_CONCENTRATION" | "EXPOSURE" | "DRAWDOWN" | "LOW_CASH";

export interface Alert {
  code: AlertCode;
  level: "warn" | "breach";
  subject: string;
  value: bigint;
  limit: bigint;
}

/**
 * Upper limits: breach iff value > limit; warn iff value >= 80% of the limit.
 * The cash floor is a lower limit: breach iff cash < minCash; warn iff cash <= 120% of it.
 * Alerts come out in a fixed order so results are comparable and testable.
 */
export function evaluateLimits(m: RiskMetrics, limits: RiskLimits = DEFAULT_LIMITS): Alert[] {
  const out: Alert[] = [];
  const upper = (code: AlertCode, subject: string, value: number, limit: number | undefined) => {
    if (limit === undefined) return;
    const v = BigInt(value);
    const l = BigInt(limit);
    if (v > l) out.push({ code, level: "breach", subject, value: v, limit: l });
    else if (v > 0n && v * 100n >= l * 80n) out.push({ code, level: "warn", subject, value: v, limit: l });
  };
  upper("POSITION_CONCENTRATION", m.topPositionAsset ?? "-", m.topPositionBps, limits.maxPositionBps);
  upper("EXPOSURE", "portfolio", m.exposureBps, limits.maxExposureBps);
  upper("DRAWDOWN", "portfolio", m.drawdownBps, limits.maxDrawdownBps);
  if (limits.minCash !== undefined) {
    if (m.cash < limits.minCash) out.push({ code: "LOW_CASH", level: "breach", subject: "cash", value: m.cash, limit: limits.minCash });
    else if (limits.minCash > 0n && m.cash * 100n <= limits.minCash * 120n) out.push({ code: "LOW_CASH", level: "warn", subject: "cash", value: m.cash, limit: limits.minCash });
  }
  return out;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
