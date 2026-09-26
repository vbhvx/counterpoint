/**
 * Module 41.8 Sentinel. Properties: shares sum to exactly 10,000 bps (SEN-1), max drawdown equals
 * a brute-force scan (SEN-2, SEN-3), alert thresholds are boundary-exact (SEN-4), determinism (SEN-5).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  PositionBook,
  concentration,
  drawdownBps,
  equityCurve,
  evaluateLimits,
  fillsFor,
  maxDrawdown,
  valueHoldings,
  type RiskMetrics,
} from "../src/index.js";
import { Harness, SIM, rng } from "./helpers.js";

describe("Sentinel: concentration and exposure", () => {
  it("values holdings at marks, lists assets with no market as unvalued, ignores zero balances", () => {
    const r = valueHoldings(
      [
        { asset: "SIM", qty: 2000n }, // 2.000 SIM
        { asset: "CRD", qty: 50_000n },
        { asset: "XYZ", qty: 5n },
        { asset: "ORB", qty: 0n },
      ],
      "CRD",
      (a) => (a === "SIM" ? { price: 10_000n, baseScale: 1000n } : undefined),
    );
    expect(r.holdings).toEqual([
      { asset: "CRD", value: 50_000n },
      { asset: "SIM", value: 20_000n },
    ]);
    expect(r.unvalued).toEqual(["XYZ"]);
  });

  it("computes shares, top position, exposure and HHI", () => {
    const c = concentration(
      [
        { asset: "CRD", value: 50n },
        { asset: "SIM", value: 30n },
        { asset: "ORB", value: 20n },
      ],
      "CRD",
    );
    expect(c.shares.map((s) => [s.asset, s.bps])).toEqual([["CRD", 5000], ["ORB", 2000], ["SIM", 3000]]);
    expect(c.topPositionAsset).toBe("SIM");
    expect(c.topPositionBps).toBe(3000);
    expect(c.exposureBps).toBe(5000);
    expect(c.hhiBps).toBe(3800); // (0.5^2 + 0.3^2 + 0.2^2) = 0.38
  });

  it("handles an empty or all-cash portfolio without dividing by zero", () => {
    expect(concentration([], "CRD")).toMatchObject({ total: 0n, hhiBps: 0, topPositionBps: 0, exposureBps: 0 });
    const cash = concentration([{ asset: "CRD", value: 100n }], "CRD");
    expect(cash.topPositionAsset).toBeNull();
    expect(cash.hhiBps).toBe(10_000);
  });

  it("SEN-1: shares always sum to exactly 10,000 bps and are deterministic", () => {
    fc.assert(
      fc.property(fc.array(fc.bigInt({ min: 1n, max: 10n ** 12n }), { minLength: 1, maxLength: 9 }), (vals) => {
        const holdings = vals.map((value, i) => ({ asset: `A${i}`, value }));
        const c = concentration(holdings, "A0");
        expect(c.shares.reduce((s, x) => s + x.bps, 0)).toBe(10_000);
        expect(JSON.stringify(concentration([...holdings].reverse(), "A0"), (_k, v) => (typeof v === "bigint" ? v.toString() : v))).toBe(
          JSON.stringify(c, (_k, v) => (typeof v === "bigint" ? v.toString() : v)),
        );
        for (const s of c.shares) {
          const exact = (s.value * 10_000n) / c.total;
          expect(BigInt(s.bps) - exact).toBeGreaterThanOrEqual(0n);
          expect(BigInt(s.bps) - exact).toBeLessThanOrEqual(1n);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe("Sentinel: drawdown", () => {
  const brute = (xs: bigint[]): bigint => {
    let best = 0n;
    for (let i = 0; i < xs.length; i++) for (let j = i; j < xs.length; j++) if (xs[i]! - xs[j]! > best) best = xs[i]! - xs[j]!;
    return best;
  };

  it("a worked example", () => {
    const d = maxDrawdown([0n, 10n, 4n, 12n, 3n, 8n]);
    expect(d.max).toBe(9n); // 12 -> 3
    expect([d.peakIndex, d.troughIndex]).toEqual([3, 4]);
    expect(drawdownBps(d, 88n)).toBe(900); // peak equity 88 + 12 = 100, fall 9 -> 9.00%
  });

  it("SEN-2 equals brute force, is never negative, peak is not after trough; SEN-3 rising curves have none", () => {
    fc.assert(
      fc.property(fc.array(fc.bigInt({ min: -1000n, max: 1000n }), { maxLength: 80 }), (xs) => {
        const d = maxDrawdown(xs);
        expect(d.max).toBe(brute(xs));
        expect(d.max).toBeGreaterThanOrEqual(0n);
        expect(d.peakIndex).toBeLessThanOrEqual(d.troughIndex);
        if (xs.length > 0 && d.max > 0n) expect(xs[d.peakIndex]! - xs[d.troughIndex]!).toBe(d.max);
        const rising = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        expect(maxDrawdown(rising).max).toBe(0n);
      }),
      { numRuns: 400 },
    );
  });

  it("drawdown in bps is 0 when the peak equity is not positive", () => {
    expect(drawdownBps({ max: 5n, peakIndex: 0, troughIndex: 1, peakValue: 0n }, 0n)).toBe(0);
  });
});

describe("Sentinel: equity curve from a real exchange run", () => {
  function session(seed: number) {
    const r = rng(seed);
    const h = new Harness();
    h.market(SIM);
    const names = ["a", "b", "c"];
    for (const n of names) h.account(n, { CRD: 5_000_000n, SIM: 100_000n });
    for (let i = 0; i < 200; i++) {
      const who = names[Math.floor(r() * names.length)]!;
      const px = BigInt(900 + Math.floor(r() * 30)) * 100n;
      try {
        h.limit(who, r() < 0.5 ? "buy" : "sell", px, BigInt(1 + Math.floor(r() * 20)) * 10n, { tif: r() < 0.3 ? "IOC" : "GTC" });
      } catch {
        /* rejected */
      }
    }
    return h;
  }
  const scaleOf = (s: string) => (s === SIM.symbol ? SIM.baseScale : undefined);

  it("final curve point equals realized + unrealized (at the last trade) from Basis, and is deterministic", () => {
    const h = session(7);
    expect(h.trades.length).toBeGreaterThan(5);
    const last = h.trades[h.trades.length - 1]!.price;
    for (const n of ["a", "b", "c"]) {
      const curve = equityCurve(h.trades, n, scaleOf);
      expect(curve.length).toBeGreaterThan(0);
      const b = new PositionBook(scaleOf);
      b.applyAll(fillsFor(h.trades, n));
      const p = b.position(SIM.symbol, last);
      expect(curve[curve.length - 1]!.pnl).toBe(p.realizedPnl + (p.unrealizedPnl ?? 0n));
      expect(equityCurve(h.trades, n, scaleOf)).toEqual(curve);
    }
  });

  it("an account with no fills has an empty curve", () => {
    const h = session(7);
    expect(equityCurve(h.trades, "nobody", scaleOf)).toEqual([]);
  });
});

describe("Sentinel: limit alerts", () => {
  const base: RiskMetrics = { topPositionBps: 0, topPositionAsset: null, exposureBps: 0, drawdownBps: 0, cash: 1_000_000n };
  const lim = { maxPositionBps: 5000, maxExposureBps: 8000, maxDrawdownBps: 1000, minCash: 1000n };

  it("SEN-4 upper limits: no alert below 80%, warn from 80% to the limit, breach strictly above", () => {
    const at = (bps: number) => evaluateLimits({ ...base, topPositionBps: bps, topPositionAsset: "SIM" }, lim).filter((a) => a.code === "POSITION_CONCENTRATION");
    expect(at(3999)).toEqual([]);
    expect(at(4000)).toMatchObject([{ level: "warn", subject: "SIM" }]);
    expect(at(5000)).toMatchObject([{ level: "warn" }]);
    expect(at(5001)).toMatchObject([{ level: "breach", value: 5001n, limit: 5000n }]);
  });

  it("cash floor is a lower limit", () => {
    const at = (cash: bigint) => evaluateLimits({ ...base, cash }, lim).filter((a) => a.code === "LOW_CASH");
    expect(at(1201n)).toEqual([]);
    expect(at(1200n)).toMatchObject([{ level: "warn" }]);
    expect(at(1000n)).toMatchObject([{ level: "warn" }]);
    expect(at(999n)).toMatchObject([{ level: "breach" }]);
  });

  it("a limit of 0 is breached by any positive value and never by 0; unset limits are ignored", () => {
    expect(evaluateLimits({ ...base, drawdownBps: 1 }, { maxDrawdownBps: 0 })).toMatchObject([{ code: "DRAWDOWN", level: "breach" }]);
    expect(evaluateLimits({ ...base, drawdownBps: 0 }, { maxDrawdownBps: 0 })).toEqual([]);
    expect(evaluateLimits({ ...base, topPositionBps: 10_000, exposureBps: 10_000, drawdownBps: 9_999 }, {})).toEqual([]);
  });

  it("SEN-5 alerts are pure and come in a fixed order", () => {
    const m: RiskMetrics = { topPositionBps: 9000, topPositionAsset: "SIM", exposureBps: 9500, drawdownBps: 2000, cash: 0n };
    const a = evaluateLimits(m, lim);
    expect(a.map((x) => x.code)).toEqual(["POSITION_CONCENTRATION", "EXPOSURE", "DRAWDOWN", "LOW_CASH"]);
    expect(evaluateLimits(m, lim)).toEqual(a);
  });
});
