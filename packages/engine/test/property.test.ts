/**
 * Property and randomised tests: random order streams are run through the engine and, in
 * parallel, through a deliberately naive reference matcher (linear scan + sort on every
 * order). The trade sequences must be identical (INV-3, INV-4), and the whole-state invariant
 * checker must pass after every single command (INV-1, INV-2, INV-4, INV-5, INV-8).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { assertInvariants, type ApplyResult, type MarketConfig } from "../src/index.js";
import { Harness, rng } from "./helpers.js";

const MKT: MarketConfig = { symbol: "PX-CRD", base: "PX", quote: "CRD", baseScale: 100n, tickSize: 5n, lotSize: 20n, minNotional: 0n };
const ACCOUNTS = ["a0", "a1", "a2", "a3"];

interface RefOrder {
  id: number;
  accountId: string;
  side: "buy" | "sell";
  type: "limit" | "market";
  tif: "GTC" | "IOC";
  price: bigint | null;
  remaining: bigint;
}

interface RefTrade {
  price: bigint;
  qty: bigint;
  buy: number;
  sell: number;
  maker: number;
}

/** O(n log n) per order on purpose: obviously-correct price-time priority. */
class ReferenceMatcher {
  resting: RefOrder[] = [];
  trades: RefTrade[] = [];

  place(o: RefOrder): void {
    while (o.remaining > 0n) {
      const candidates = this.resting
        .filter((r) => r.side !== o.side)
        .filter((r) => o.type === "market" || (o.side === "buy" ? r.price! <= o.price! : r.price! >= o.price!))
        .sort((x, y) => {
          if (x.price !== y.price) return o.side === "buy" ? (x.price! < y.price! ? -1 : 1) : x.price! > y.price! ? -1 : 1;
          return x.id - y.id; // arrival order
        });
      const best = candidates[0];
      if (!best) break;
      if (best.accountId === o.accountId) return; // self-trade prevention: taker remainder canceled
      const qty = o.remaining < best.remaining ? o.remaining : best.remaining;
      this.trades.push({ price: best.price!, qty, buy: o.side === "buy" ? o.id : best.id, sell: o.side === "sell" ? o.id : best.id, maker: best.id });
      o.remaining -= qty;
      best.remaining -= qty;
      if (best.remaining === 0n) this.resting = this.resting.filter((r) => r !== best);
    }
    if (o.remaining > 0n && o.type === "limit" && o.tif === "GTC") this.resting.push(o);
  }

  cancel(id: number): void {
    this.resting = this.resting.filter((r) => r.id !== id);
  }
}

type Op =
  | { k: "limit"; acct: number; side: "buy" | "sell"; tick: number; lots: number; ioc: boolean }
  | { k: "market"; acct: number; side: "buy" | "sell"; lots: number }
  | { k: "cancel"; acct: number; pick: number }
  | { k: "deposit"; acct: number; quote: boolean; amount: number };

function runStream(ops: Op[], check: "every" | "end" = "every"): { h: Harness; ref: ReferenceMatcher } {
  const h = new Harness();
  h.checkEvery = check === "every";
  h.market(MKT);
  for (const a of ACCOUNTS) h.account(a, { CRD: 200_000n, PX: 20_000n });
  const ref = new ReferenceMatcher();
  let n = 0;
  const mirror = (r: ApplyResult) => {
    for (const e of r.events) {
      if (e.type === "OrderAccepted") {
        const o = e.order;
        ref.place({ id: o.id, accountId: o.accountId, side: o.side, type: o.type, tif: o.tif, price: o.price, remaining: o.qty });
      } else if (e.type === "OrderCanceled" && e.reason === "USER") {
        ref.cancel(e.orderId);
      }
    }
  };
  for (const op of ops) {
    const acct = ACCOUNTS[op.acct % ACCOUNTS.length]!;
    let r: ApplyResult;
    if (op.k === "limit") {
      r = h.run({ type: "PlaceOrder", accountId: acct, symbol: MKT.symbol, clientOrderId: `o${n++}`, side: op.side, orderType: "limit", tif: op.ioc ? "IOC" : "GTC", price: BigInt(80 + op.tick) * 5n, qty: BigInt(op.lots) * 20n });
    } else if (op.k === "market") {
      r = h.run({ type: "PlaceOrder", accountId: acct, symbol: MKT.symbol, clientOrderId: `o${n++}`, side: op.side, orderType: "market", tif: "IOC", qty: BigInt(op.lots) * 20n });
    } else if (op.k === "cancel") {
      const open = h.ex.openOrders({ accountId: acct });
      const target = open[op.pick % Math.max(open.length, 1)];
      r = h.run({ type: "CancelOrder", accountId: acct, orderId: target?.id ?? 999_999 });
    } else {
      r = h.run({ type: "Deposit", accountId: acct, asset: op.quote ? "CRD" : "PX", amount: BigInt(op.amount) });
    }
    mirror(r);
  }
  if (check === "end") assertInvariants(h.ex);
  return { h, ref };
}

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ k: fc.constant("limit" as const), acct: fc.nat(3), side: fc.constantFrom("buy" as const, "sell" as const), tick: fc.integer({ min: 0, max: 12 }), lots: fc.integer({ min: 1, max: 15 }), ioc: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("market" as const), acct: fc.nat(3), side: fc.constantFrom("buy" as const, "sell" as const), lots: fc.integer({ min: 1, max: 30 }) }) },
  { weight: 2, arbitrary: fc.record({ k: fc.constant("cancel" as const), acct: fc.nat(3), pick: fc.nat(20) }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant("deposit" as const), acct: fc.nat(3), quote: fc.boolean(), amount: fc.integer({ min: 1, max: 50_000 }) }) },
);

function tradesOf(h: Harness): RefTrade[] {
  return h.trades.map((t) => ({ price: t.price, qty: t.qty, buy: t.buyOrderId, sell: t.sellOrderId, maker: t.makerOrderId }));
}

describe("matching properties (fast-check)", () => {
  it("engine trades equal the naive reference matcher's trades (INV-3, INV-4); invariants hold after every command", () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 120 }), (ops) => {
        const { h, ref } = runStream(ops);
        expect(tradesOf(h)).toEqual(ref.trades);
      }),
      { numRuns: 300 },
    );
  });

  it("every trade quantity is <= both orders' remaining at the time (INV-4)", () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 120 }), (ops) => {
        const { h } = runStream(ops);
        for (const r of h.results) {
          for (const e of r.events) {
            if (e.type !== "Trade") continue;
            expect(e.trade.qty > 0n).toBe(true);
            expect(e.makerRemaining >= 0n && e.takerRemaining >= 0n).toBe(true);
          }
        }
        for (const o of h.ex.allOrders()) if (o.state !== "REJECTED") expect(o.filled + o.remaining).toBe(o.qty);
      }),
      { numRuns: 200 },
    );
  });

  it("conservation: trading never changes the total of any asset across accounts (INV-8)", () => {
    fc.assert(
      fc.property(fc.array(opArb.filter((o) => o.k !== "deposit"), { minLength: 1, maxLength: 150 }), (ops) => {
        const { h } = runStream(ops);
        for (const asset of ["CRD", "PX"]) {
          let total = 0n;
          for (const a of ACCOUNTS) total += h.ex.ledger.available(a, asset) + h.ex.ledger.reserved(a, asset);
          expect(total).toBe(asset === "CRD" ? 800_000n : 80_000n);
        }
      }),
      { numRuns: 200 },
    );
  });
});

describe("randomised long streams (seeded)", () => {
  for (const seed of [1, 7, 42, 2024, 99_991]) {
    it(`seed ${seed}: 20,000 commands match the reference and keep invariants`, () => {
      const r = rng(seed);
      const ops: Op[] = [];
      for (let i = 0; i < 20_000; i++) {
        const x = r();
        const acct = Math.floor(r() * 4);
        if (x < 0.6) ops.push({ k: "limit", acct, side: r() < 0.5 ? "buy" : "sell", tick: Math.floor(r() * 13), lots: 1 + Math.floor(r() * 15), ioc: r() < 0.2 });
        else if (x < 0.75) ops.push({ k: "market", acct, side: r() < 0.5 ? "buy" : "sell", lots: 1 + Math.floor(r() * 30) });
        else if (x < 0.97) ops.push({ k: "cancel", acct, pick: Math.floor(r() * 50) });
        else ops.push({ k: "deposit", acct, quote: r() < 0.5, amount: 1 + Math.floor(r() * 50_000) });
      }
      const { h, ref } = runStream(ops, "end");
      expect(tradesOf(h)).toEqual(ref.trades);
      expect(h.trades.length).toBeGreaterThan(100);
    });
  }
});
