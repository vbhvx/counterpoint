/**
 * Module 41.7 Basis. Worked examples for FIFO and partial closes, plus properties:
 * quantity conservation (BAS-1), P&L conservation (BAS-2, also against the real ledger),
 * FIFO against a naive reference (BAS-3) and determinism (BAS-5).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { PositionBook, fillsFor, notional, type Fill } from "../src/index.js";
import { Harness, SIM, rng } from "./helpers.js";

const SCALE = 1000n;
const book = () => new PositionBook((s) => (s === "SIM-CRD" ? SCALE : undefined));
const f = (side: "buy" | "sell", price: bigint, qty: bigint, fee?: bigint): Fill => ({ symbol: "SIM-CRD", side, price, qty, ...(fee === undefined ? {} : { fee }) });

describe("Basis: examples", () => {
  it("FIFO: a sell closes the oldest lot first and splits the next", () => {
    const b = book();
    b.apply(f("buy", 1000n, 2000n)); // 2.000 SIM @ 10.00 = 20.00
    b.apply(f("buy", 2000n, 1000n)); // 1.000 SIM @ 20.00 = 20.00
    b.apply(f("sell", 3000n, 2500n)); // 2.500 SIM @ 30.00 closes lot1 (2.000) and 0.500 of lot2
    const p = b.position("SIM-CRD", 2500n);
    // proceeds 75.00; cost 20.00 + 10.00 = 30.00 -> realized 45.00 (4500 minor units)
    expect(p.realizedPnl).toBe(4500n);
    expect(p.openQty).toBe(500n);
    expect(p.lots).toEqual([{ price: 2000n, qty: 500n }]);
    expect(p.costBasis).toBe(1000n);
    expect(p.avgCost).toBe(2000n);
    expect(p.marketValue).toBe(1250n);
    expect(p.unrealizedPnl).toBe(250n);
  });

  it("reports a sell with no lots behind it as untracked and books no P&L for it", () => {
    const b = book();
    b.apply(f("buy", 1000n, 1000n));
    b.apply(f("sell", 1500n, 3000n)); // only 1.000 tracked
    const p = b.position("SIM-CRD", 1500n);
    expect(p.sold).toBe(1000n);
    expect(p.untrackedSold).toBe(2000n);
    expect(p.realizedPnl).toBe(500n);
    expect(p.openQty).toBe(0n);
    expect(p.avgCost).toBeNull();
  });

  it("gives no unrealized figure without a mark instead of guessing", () => {
    const b = book();
    b.apply(f("buy", 1000n, 1000n));
    const p = b.position("SIM-CRD");
    expect(p.mark).toBeNull();
    expect(p.unrealizedPnl).toBeNull();
    expect(p.marketValue).toBeNull();
  });

  it("tracks fees separately from lot cost", () => {
    const b = book();
    b.apply(f("buy", 1000n, 1000n, 7n));
    b.apply(f("sell", 1000n, 1000n, 3n));
    const p = b.position("SIM-CRD");
    expect(p.fees).toBe(10n);
    expect(p.realizedPnl).toBe(0n);
  });

  it("rejects bad input and unknown markets", () => {
    const b = book();
    expect(() => b.apply(f("buy", 0n, 1000n))).toThrow();
    expect(() => b.apply(f("buy", 1000n, 0n))).toThrow();
    expect(() => b.apply(f("buy", 1000n, 1000n, -1n))).toThrow();
    expect(() => b.apply({ ...f("buy", 1000n, 1000n), symbol: "NOPE" })).toThrow(/unknown market/);
    expect(() => b.apply(f("buy", 1n, 1n))).toThrow(); // 1*1 % 1000 != 0: would need rounding
  });
});

/** On-grid fill generator: price multiple of 100, qty multiple of 10 (SIM market: tick 100, lot 10, scale 1000). */
const fillArb = fc.record({
  side: fc.constantFrom<"buy" | "sell">("buy", "sell"),
  price: fc.integer({ min: 1, max: 400 }).map((n) => BigInt(n) * 100n),
  qty: fc.integer({ min: 1, max: 300 }).map((n) => BigInt(n) * 10n),
  fee: fc.integer({ min: 0, max: 50 }).map(BigInt),
});
const fillsArb = fc.array(fillArb, { minLength: 0, maxLength: 60 }).map((xs) => xs.map((x): Fill => ({ symbol: "SIM-CRD", ...x })));

/** Naive FIFO reference: expand to single lot-units (10 minor units each) and match one at a time. */
function referenceRealized(fills: Fill[]): { realized: bigint; open: bigint } {
  const units: bigint[] = [];
  let realized = 0n;
  for (const x of fills) {
    for (let i = 0n; i < x.qty / 10n; i++) {
      if (x.side === "buy") units.push(x.price);
      else {
        const cost = units.shift();
        if (cost !== undefined) realized += notional(x.price, 10n, SCALE) - notional(cost, 10n, SCALE);
      }
    }
  }
  return { realized, open: BigInt(units.length) * 10n };
}

describe("Basis: properties", () => {
  it("BAS-1 quantity conservation: bought - sold(matched) = open, sold + untracked = total sold", () => {
    fc.assert(
      fc.property(fillsArb, (fills) => {
        const b = book();
        b.applyAll(fills);
        const p = b.position("SIM-CRD");
        const buys = fills.filter((x) => x.side === "buy").reduce((s, x) => s + x.qty, 0n);
        const sells = fills.filter((x) => x.side === "sell").reduce((s, x) => s + x.qty, 0n);
        expect(p.bought).toBe(buys);
        expect(p.bought - p.sold).toBe(p.openQty);
        expect(p.sold + p.untrackedSold).toBe(sells);
        expect(p.lots.reduce((s, l) => s + l.qty, 0n)).toBe(p.openQty);
      }),
      { numRuns: 300 },
    );
  });

  it("BAS-2 P&L conservation: realized + unrealized = sells - buys + marketValue (no untracked)", () => {
    fc.assert(
      fc.property(fillsArb, fc.integer({ min: 1, max: 400 }), (fills, m) => {
        // keep only fills that never sell more than is held, so nothing is untracked
        const ok: Fill[] = [];
        let held = 0n;
        for (const x of fills) {
          if (x.side === "sell" && x.qty > held) continue;
          held += x.side === "buy" ? x.qty : -x.qty;
          ok.push(x);
        }
        const b = book();
        b.applyAll(ok);
        const p = b.position("SIM-CRD", BigInt(m) * 100n);
        expect(p.untrackedSold).toBe(0n);
        expect(p.realizedPnl + p.unrealizedPnl!).toBe(p.sellNotional - p.buyNotional + p.marketValue!);
      }),
      { numRuns: 300 },
    );
  });

  it("BAS-3 FIFO matches a naive unit-by-unit reference", () => {
    fc.assert(
      fc.property(fillsArb, (fills) => {
        const b = book();
        b.applyAll(fills);
        const p = b.position("SIM-CRD");
        const ref = referenceRealized(fills);
        expect(p.realizedPnl).toBe(ref.realized);
        expect(p.openQty).toBe(ref.open);
      }),
      { numRuns: 300 },
    );
  });

  it("BAS-5 deterministic: same fills, same result; incremental equals batch", () => {
    fc.assert(
      fc.property(fillsArb, (fills) => {
        const a = book();
        a.applyAll(fills);
        const c = book();
        for (const x of fills) c.apply(x);
        const marks = new Map([["SIM-CRD", 1234n * 100n]]);
        const ser = (bk: PositionBook) => JSON.stringify(bk.snapshot(marks), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
        expect(ser(a)).toBe(ser(c));
      }),
      { numRuns: 200 },
    );
  });
});

describe("Basis: against the real exchange ledger", () => {
  it("net trade cash flow equals the quote balance change; positions equal base balance change", () => {
    for (const seed of [1, 2, 3]) {
      const r = rng(seed);
      const h = new Harness();
      h.market(SIM);
      const names = ["a", "b", "c"];
      for (const n of names) h.account(n, { CRD: 5_000_000n, SIM: 100_000n });
      const start = 5_000_000n;
      for (let i = 0; i < 150; i++) {
        const who = names[Math.floor(r() * names.length)]!;
        const side = r() < 0.5 ? "buy" : "sell";
        const px = BigInt(900 + Math.floor(r() * 20)) * 100n;
        const qty = BigInt(1 + Math.floor(r() * 20)) * 10n;
        try {
          h.limit(who, side, px, qty, { tif: r() < 0.3 ? "IOC" : "GTC" });
        } catch {
          /* rejected orders are fine */
        }
      }
      expect(h.trades.length).toBeGreaterThan(0);
      for (const n of names) {
        const b = book();
        b.applyAll(fillsFor(h.trades, n));
        const p = b.position("SIM-CRD", 0n);
        const crd = h.ex.ledger.available(n, "CRD") + h.ex.ledger.reserved(n, "CRD");
        const sim = h.ex.ledger.available(n, "SIM") + h.ex.ledger.reserved(n, "SIM");
        expect(crd - start).toBe(p.sellNotional - p.buyNotional);
        expect(sim - 100_000n).toBe(p.bought - p.sold - p.untrackedSold);
      }
    }
  });
});
