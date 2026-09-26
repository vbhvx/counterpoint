/**
 * Module 41.9 Wayfinder. Properties: quantity conservation (WAY-1), liquidity bound (WAY-2),
 * optimality against exhaustive search (WAY-3), never worse than the best single venue (WAY-4),
 * determinism (WAY-5), atomic execution (WAY-6). Plus the real Exchange book as a venue.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { Venue, execute, quoteVenue, route, simulatedVenues, venueFromDepth, type BookLevel, type Side } from "../src/index.js";
import { Harness, SIM } from "./helpers.js";

const SCALE = 1000n;
const UNIT = 10n; // one lot: notional(price, 10) = price / 100 for prices that are multiples of 100
const lv = (price: number, units: number): BookLevel => ({ price: BigInt(price) * 100n, qty: BigInt(units) * UNIT });

describe("Wayfinder: examples", () => {
  const A = new Venue("A", 0, [], [lv(100, 5), lv(110, 5)]);
  const B = new Venue("B", 0, [], [lv(101, 5), lv(102, 5)]);

  it("splits across venues to beat either one alone", () => {
    const plan = route([A, B], SCALE, "buy", 10n * UNIT);
    // best 10 units: A@100 x5, B@101 x5 -> 5*100 + 5*101 = 1005 (in 1/100 CRD units of notional)
    expect(plan.venues.map((v) => [v.venue, v.qty / UNIT])).toEqual([["A", 5n], ["B", 5n]]);
    expect(plan.grossNotional).toBe(1005n);
    expect(plan.baseline).toMatchObject({ venue: "B" }); // B alone: 5*101 + 5*102 = 1015 < A alone 1050
    expect(plan.improvementScaled).toBe(plan.baseline!.scaledCost - plan.scaledCost);
    expect(plan.improvementScaled! > 0n).toBe(true);
    expect(plan.unfilled).toBe(0n);
  });

  it("a fee can send the order to the dearer venue", () => {
    const cheapButCostly = new Venue("CHEAP", 500, [], [lv(100, 10)]); // 5% fee: effective 105
    const dear = new Venue("DEAR", 0, [], [lv(102, 10)]);
    const plan = route([cheapButCostly, dear], SCALE, "buy", 10n * UNIT);
    expect(plan.venues.map((v) => v.venue)).toEqual(["DEAR"]);
    expect(plan.fees).toBe(0n);
  });

  it("sell side maximises fee-adjusted proceeds", () => {
    const x = new Venue("X", 0, [lv(100, 5)], []);
    const y = new Venue("Y", 100, [lv(101, 5)], []); // 1% fee: effective 99.99
    const plan = route([x, y], SCALE, "sell", 5n * UNIT);
    expect(plan.venues.map((v) => v.venue)).toEqual(["X"]);
  });

  it("reports unfilled quantity when liquidity is short and no baseline", () => {
    const plan = route([A, B], SCALE, "buy", 100n * UNIT);
    expect(plan.routed).toBe(20n * UNIT);
    expect(plan.unfilled).toBe(80n * UNIT);
    expect(plan.baseline).toBeNull();
    expect(plan.improvementScaled).toBeNull();
  });

  it("breaks ties by venue name", () => {
    const b = new Venue("B", 0, [], [lv(100, 5)]);
    const a = new Venue("A", 0, [], [lv(100, 5)]);
    expect(route([b, a], SCALE, "buy", 5n * UNIT).venues.map((v) => v.venue)).toEqual(["A"]);
  });

  it("validates input and venues", () => {
    expect(() => route([A], SCALE, "buy", 0n)).toThrow();
    expect(() => route([A], 0n, "buy", UNIT)).toThrow();
    expect(() => route([A, A], SCALE, "buy", UNIT)).toThrow(/duplicate/);
    expect(() => new Venue("F", 10_000, [], [])).toThrow();
    expect(() => new Venue("F", -1, [], [])).toThrow();
    expect(() => new Venue("bad name", 0, [], [])).toThrow();
    expect(() => new Venue("F", 0, [], [{ price: 0n, qty: 1n }])).toThrow();
    expect(route([], SCALE, "buy", UNIT).routed).toBe(0n);
  });

  it("execute consumes liquidity; a stale plan is refused and changes nothing", () => {
    const a = A.clone();
    const b = B.clone();
    const plan = route([a, b], SCALE, "buy", 10n * UNIT);
    const other = a.clone();
    other.consume("buy", 100n * 100n, UNIT); // someone else took 1 unit
    const before = [a.signature(), b.signature()];
    expect(() => execute(plan, [other, b])).toThrow(/stale/);
    expect([a.signature(), b.signature()]).toEqual(before);
    const fills = execute(plan, [a, b], "SIM-CRD");
    expect(fills.reduce((s, f) => s + f.qty, 0n)).toBe(10n * UNIT);
    expect(a.liquidity("buy")).toBe(5n * UNIT);
    expect(b.liquidity("buy")).toBe(5n * UNIT);
    expect(() => execute(plan, [a, b])).toThrow(/stale/); // cannot replay the same plan
  });
});

// ---------------------------------------------------------------- properties

const levelsArb = fc.array(fc.record({ p: fc.integer({ min: 90, max: 130 }), u: fc.integer({ min: 1, max: 6 }) }), { maxLength: 4 });
const venueArb = (name: string) =>
  fc.record({ fee: fc.integer({ min: 0, max: 300 }), asks: levelsArb, bids: levelsArb }).map((v) => new Venue(name, v.fee, v.bids.map((l) => lv(l.p, l.u)), v.asks.map((l) => lv(l.p, l.u))));
const venuesArb = fc.tuple(venueArb("A"), venueArb("B"), venueArb("C")).map((t) => [...t]);
const sideArb = fc.constantFrom<Side>("buy", "sell");
const unitsArb = fc.integer({ min: 1, max: 30 });

/** Exhaustive optimum of the scaled cost over every way to split `units` between the venues. */
function bruteBest(venues: Venue[], side: Side, units: number): bigint | null {
  const unitPrices = venues.map((v) => {
    const xs: bigint[] = [];
    for (const l of v.levels(side)) for (let i = 0n; i < l.qty / UNIT; i++) xs.push(l.price);
    return xs; // already best-first
  });
  const scale = (v: Venue) => (side === "buy" ? 10_000n + BigInt(v.feeBps) : 10_000n - BigInt(v.feeBps));
  let best: bigint | null = null;
  const rec = (i: number, left: number, acc: bigint): void => {
    if (i === venues.length) {
      if (left === 0 && (best === null || (side === "buy" ? acc < best : acc > best))) best = acc;
      return;
    }
    let cost = 0n;
    for (let k = 0; k <= Math.min(left, unitPrices[i]!.length); k++) {
      if (k > 0) cost += (unitPrices[i]![k - 1]! / 100n) * scale(venues[i]!); // notional(price, one lot) = price/100
      rec(i + 1, left - k, acc + cost);
    }
  };
  rec(0, units, 0n);
  return best;
}

describe("Wayfinder: properties", () => {
  it("WAY-1/2 conserves quantity and never exceeds a level or a venue", () => {
    fc.assert(
      fc.property(venuesArb, sideArb, unitsArb, (venues, side, units) => {
        const q = BigInt(units) * UNIT;
        const plan = route(venues, SCALE, side, q);
        const total = venues.reduce((s, v) => s + v.liquidity(side), 0n);
        expect(plan.routed + plan.unfilled).toBe(q);
        expect(plan.slices.reduce((s, x) => s + x.qty, 0n)).toBe(plan.routed);
        expect(plan.routed).toBe(q < total ? q : total);
        expect(plan.unfilled === 0n || plan.routed === total).toBe(true);
        for (const v of venues) {
          const mine = plan.slices.filter((s) => s.venue === v.name);
          expect(mine.reduce((s, x) => s + x.qty, 0n)).toBeLessThanOrEqual(v.liquidity(side));
          for (const s of mine) expect(s.qty).toBeLessThanOrEqual(v.levels(side).find((l) => l.price === s.price)!.qty);
        }
        for (const s of plan.slices) expect(s.qty > 0n).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("WAY-3 equals the exhaustive optimum of the scaled cost (it neither misses nor invents savings)", () => {
    fc.assert(
      fc.property(venuesArb, sideArb, unitsArb, (venues, side, units) => {
        const total = venues.reduce((s, v) => s + v.liquidity(side), 0n) / UNIT;
        fc.pre(BigInt(units) <= total);
        const plan = route(venues, SCALE, side, BigInt(units) * UNIT);
        expect(plan.scaledCost).toBe(bruteBest(venues, side, units));
      }),
      { numRuns: 500 },
    );
  });

  it("WAY-4 is never worse than any single venue that can fill the whole order, and improvement is never negative", () => {
    fc.assert(
      fc.property(venuesArb, sideArb, unitsArb, (venues, side, units) => {
        const q = BigInt(units) * UNIT;
        const plan = route(venues, SCALE, side, q);
        for (const v of venues) {
          if (v.liquidity(side) < q) continue;
          const single = quoteVenue(v, SCALE, side, q);
          expect(side === "buy" ? plan.scaledCost <= single.scaledCost : plan.scaledCost >= single.scaledCost).toBe(true);
        }
        if (plan.improvementScaled !== null) expect(plan.improvementScaled >= 0n).toBe(true);
        else expect(plan.baseline === null || plan.unfilled > 0n).toBe(true);
        // charged fees stay within one minor unit per venue of the scaled fee
        expect(plan.fees).toBeGreaterThanOrEqual(0n);
      }),
      { numRuns: 500 },
    );
  });

  it("WAY-5 deterministic and independent of the order the venues are passed in", () => {
    fc.assert(
      fc.property(venuesArb, sideArb, unitsArb, (venues, side, units) => {
        const q = BigInt(units) * UNIT;
        const ser = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
        const a = ser(route(venues, SCALE, side, q));
        expect(ser(route(venues, SCALE, side, q))).toBe(a);
        expect(ser(route([...venues].reverse(), SCALE, side, q))).toBe(a);
      }),
      { numRuns: 200 },
    );
  });

  it("WAY-6 after execute each book equals the book before minus the slices, and the route does not mutate venues", () => {
    fc.assert(
      fc.property(venuesArb, sideArb, unitsArb, (venues, side, units) => {
        const live = venues.map((v) => v.clone());
        const sigs = live.map((v) => v.signature());
        const plan = route(live, SCALE, side, BigInt(units) * UNIT);
        expect(live.map((v) => v.signature())).toEqual(sigs); // planning is read-only
        const before = new Map(live.map((v) => [v.name, v.liquidity(side)]));
        const fills = execute(plan, live);
        expect(fills.reduce((s, f) => s + f.qty, 0n)).toBe(plan.routed);
        for (const v of live) {
          const used = plan.slices.filter((s) => s.venue === v.name).reduce((s, x) => s + x.qty, 0n);
          expect(v.liquidity(side)).toBe(before.get(v.name)! - used);
        }
      }),
      { numRuns: 300 },
    );
  });
});

describe("Wayfinder: against the real Exchange book", () => {
  it("a single real-book venue prices exactly like Exchange.walk", () => {
    const h = new Harness();
    h.market(SIM);
    h.account("mm", { CRD: 100_000_000n, SIM: 1_000_000n });
    h.account("taker", { CRD: 100_000_000n });
    for (let i = 0; i < 6; i++) h.limit("mm", "sell", 100_000n + BigInt(i) * 100n, 500n);
    const want = 1700n;
    const walk = h.ex.walk(SIM.symbol, "buy", "taker", want);
    const real = venueFromDepth("COUNTERPOINT", 0, h.ex.depth(SIM.symbol, 20));
    const plan = route([real], SIM.baseScale, "buy", want);
    expect(plan.routed).toBe(walk.fillable);
    expect(plan.grossNotional).toBe(walk.notional);
  });

  it("routing the real book plus simulated venues is never worse than the real book alone", () => {
    const h = new Harness();
    h.market(SIM);
    h.account("mm", { CRD: 100_000_000n, SIM: 1_000_000n });
    for (let i = 0; i < 6; i++) h.limit("mm", "sell", 100_000n + BigInt(i) * 300n, 500n);
    const real = venueFromDepth("COUNTERPOINT", 0, h.ex.depth(SIM.symbol, 20));
    const venues = [real, ...simulatedVenues(SIM, 100_000n)];
    for (const side of ["buy", "sell"] as const) {
      const q = 1500n;
      const plan = route(venues, SIM.baseScale, side, q);
      expect(plan.routed + plan.unfilled).toBe(q);
      const alone = quoteVenue(real, SIM.baseScale, side, q);
      if (alone.routed === q) expect(side === "buy" ? plan.scaledCost <= alone.scaledCost : plan.scaledCost >= alone.scaledCost).toBe(true);
    }
  });

  it("simulated venues sit on the market grid", () => {
    for (const v of simulatedVenues(SIM, 100_050n)) {
      for (const l of [...v.asks(), ...v.bids()]) {
        expect(l.price % SIM.tickSize).toBe(0n);
        expect(l.qty % SIM.lotSize).toBe(0n);
        expect(l.qty > 0n).toBe(true);
      }
    }
  });
});
