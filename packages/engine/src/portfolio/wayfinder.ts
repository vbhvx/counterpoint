/**
 * Module 41.9 Wayfinder: smart order router across simulated venues.
 *
 * Each venue has its own book (price levels with quantity) and a flat taker fee in basis points.
 * `route` splits an order across venues to minimise the fee-adjusted cost (buy) or maximise the
 * fee-adjusted proceeds (sell).
 *
 * Method: greedy by marginal effective price. A buy at price p on a venue with fee f costs
 * p*(10000+f) per unit (a sell receives p*(10000-f)). Prices are non-decreasing within a venue,
 * so total cost is convex and greedy is optimal. Comparisons are exact bigint products.
 * The optimised quantity is the SCALED cost: notional * (10000 +/- f). The fee actually charged
 * per venue is ceil(notional * f / 10000) on the venue total, so a charged amount differs from
 * its scaled value by less than one minor unit per venue.
 *
 * Deterministic: ties break by venue name, then level order. No clock, no randomness.
 */
import { MAX_AMOUNT, notional } from "../amount.js";
import type { Side } from "../types.js";
import type { Fill } from "./basis.js";

const BPS = 10_000n;

export interface BookLevel {
  price: bigint;
  qty: bigint;
}

export class Venue {
  readonly name: string;
  readonly feeBps: number;
  /** Ascending by price. */
  private _asks: BookLevel[];
  /** Descending by price. */
  private _bids: BookLevel[];

  constructor(name: string, feeBps: number, bids: readonly BookLevel[], asks: readonly BookLevel[]) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) throw new Error("bad venue name");
    if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps >= 10_000) throw new Error("fee must be an integer in [0, 10000) bps");
    this.name = name;
    this.feeBps = feeBps;
    this._asks = normalise(asks, 1);
    this._bids = normalise(bids, -1);
  }

  asks(): BookLevel[] {
    return this._asks.map((l) => ({ ...l }));
  }

  bids(): BookLevel[] {
    return this._bids.map((l) => ({ ...l }));
  }

  /** The side a taker of `side` trades against. */
  levels(side: Side): readonly BookLevel[] {
    return side === "buy" ? this._asks : this._bids;
  }

  liquidity(side: Side): bigint {
    return this.levels(side).reduce((s, l) => s + l.qty, 0n);
  }

  clone(): Venue {
    return new Venue(this.name, this.feeBps, this._bids, this._asks);
  }

  /** Canonical text of the book, used to detect a stale plan. */
  signature(): string {
    const f = (ls: BookLevel[]) => ls.map((l) => `${l.price}x${l.qty}`).join(",");
    return `${this.name}|${this.feeBps}|b:${f(this._bids)}|a:${f(this._asks)}`;
  }

  /** Remove `qty` at `price` from the side a taker of `side` hits. Throws if the liquidity is not there. */
  consume(side: Side, price: bigint, qty: bigint): void {
    const ls = side === "buy" ? this._asks : this._bids;
    const i = ls.findIndex((l) => l.price === price);
    const lvl = ls[i];
    if (!lvl || lvl.qty < qty) throw new Error(`venue ${this.name} cannot supply ${qty} at ${price}`);
    lvl.qty -= qty;
    if (lvl.qty === 0n) ls.splice(i, 1);
  }
}

function normalise(levels: readonly BookLevel[], dir: 1 | -1): BookLevel[] {
  const m = new Map<bigint, bigint>();
  for (const l of levels) {
    if (l.price <= 0n || l.price > MAX_AMOUNT || l.qty < 0n || l.qty > MAX_AMOUNT) throw new Error("bad book level");
    if (l.qty === 0n) continue;
    m.set(l.price, (m.get(l.price) ?? 0n) + l.qty);
  }
  return [...m].map(([price, qty]) => ({ price, qty })).sort((a, b) => (a.price === b.price ? 0 : a.price < b.price ? -dir : dir));
}

export interface Slice {
  venue: string;
  price: bigint;
  qty: bigint;
  /** Exact: notional(price, qty). */
  notional: bigint;
}

export interface VenueFill {
  venue: string;
  feeBps: number;
  qty: bigint;
  notional: bigint;
  /** ceil(notional * feeBps / 10000). */
  fee: bigint;
  /** sum of slice notional * (10000 +/- feeBps): the quantity the router optimises. */
  scaledCost: bigint;
}

export interface RoutePlan {
  side: Side;
  baseScale: bigint;
  requested: bigint;
  routed: bigint;
  unfilled: bigint;
  slices: Slice[];
  venues: VenueFill[];
  /** Sum of slice notionals (before fees). */
  grossNotional: bigint;
  fees: bigint;
  /** Buy: gross + fees paid. Sell: gross - fees received. */
  netNotional: bigint;
  /** Sum of venue scaledCost. */
  scaledCost: bigint;
  /** Gross and net price per whole base unit, rounded down; null when nothing routed. */
  avgPrice: bigint | null;
  netPrice: bigint | null;
  /** Best venue that could fill the whole quantity alone, with its scaled cost; null if none could. */
  baseline: { venue: string; scaledCost: bigint; netNotional: bigint } | null;
  /** Gain over the baseline in scaled units (always >= 0). Divide by 10000 for quote units. Null without a baseline. */
  improvementScaled: bigint | null;
  /** Book signatures of the venues used; `execute` refuses a plan whose books moved. */
  signatures: Record<string, string>;
}

function unitScale(side: Side, feeBps: number): bigint {
  return side === "buy" ? BPS + BigInt(feeBps) : BPS - BigInt(feeBps);
}

/** Is a (price a, scale sa) strictly better than (price b, scale sb) for this side? */
function better(side: Side, pa: bigint, sa: bigint, pb: bigint, sb: bigint): boolean {
  return side === "buy" ? pa * sa < pb * sb : pa * sa > pb * sb;
}

function assertInput(baseScale: bigint, qty: bigint): void {
  if (baseScale <= 0n) throw new Error("baseScale must be positive");
  if (qty <= 0n || qty > MAX_AMOUNT) throw new Error("quantity must be positive");
}

/** Route `qty` across `venues`. Never mutates the venues. */
export function route(venues: readonly Venue[], baseScale: bigint, side: Side, qty: bigint): RoutePlan {
  assertInput(baseScale, qty);
  const sorted = [...venues].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (let i = 1; i < sorted.length; i++) if (sorted[i]!.name === sorted[i - 1]!.name) throw new Error("duplicate venue name");
  const cursors = sorted.map(() => ({ i: 0, used: 0n }));
  const taken = new Map<string, bigint>(); // venue|price -> qty
  let left = qty;
  while (left > 0n) {
    let bestV = -1;
    for (let v = 0; v < sorted.length; v++) {
      const lvl = sorted[v]!.levels(side)[cursors[v]!.i];
      if (!lvl) continue;
      if (bestV === -1) {
        bestV = v;
        continue;
      }
      const cur = sorted[bestV]!.levels(side)[cursors[bestV]!.i]!;
      if (better(side, lvl.price, unitScale(side, sorted[v]!.feeBps), cur.price, unitScale(side, sorted[bestV]!.feeBps))) bestV = v;
    }
    if (bestV === -1) break; // out of liquidity
    const venue = sorted[bestV]!;
    const c = cursors[bestV]!;
    const lvl = venue.levels(side)[c.i]!;
    const avail = lvl.qty - c.used;
    const take = avail < left ? avail : left;
    const key = `${bestV}|${lvl.price}`;
    taken.set(key, (taken.get(key) ?? 0n) + take);
    left -= take;
    c.used += take;
    if (c.used === lvl.qty) {
      c.i++;
      c.used = 0n;
    }
  }
  return buildPlan(sorted, baseScale, side, qty, taken);
}

/** What a single venue alone would do (possibly a partial fill). */
export function quoteVenue(venue: Venue, baseScale: bigint, side: Side, qty: bigint): RoutePlan {
  return route([venue], baseScale, side, qty);
}

function buildPlan(sorted: Venue[], baseScale: bigint, side: Side, requested: bigint, taken: Map<string, bigint>): RoutePlan {
  const slices: Slice[] = [];
  const venues: VenueFill[] = [];
  const signatures: Record<string, string> = {};
  sorted.forEach((v, idx) => {
    const mine = v.levels(side).filter((l) => taken.has(`${idx}|${l.price}`));
    if (mine.length === 0) return;
    let qty = 0n;
    let gross = 0n;
    let scaled = 0n;
    const unit = unitScale(side, v.feeBps);
    for (const l of mine) {
      const q = taken.get(`${idx}|${l.price}`)!;
      const n = notional(l.price, q, baseScale);
      slices.push({ venue: v.name, price: l.price, qty: q, notional: n });
      qty += q;
      gross += n;
      scaled += n * unit;
    }
    venues.push({ venue: v.name, feeBps: v.feeBps, qty, notional: gross, fee: (gross * BigInt(v.feeBps) + BPS - 1n) / BPS, scaledCost: scaled });
    signatures[v.name] = v.signature();
  });
  const routed = venues.reduce((s, v) => s + v.qty, 0n);
  const grossNotional = venues.reduce((s, v) => s + v.notional, 0n);
  const fees = venues.reduce((s, v) => s + v.fee, 0n);
  const netNotional = side === "buy" ? grossNotional + fees : grossNotional - fees;
  const scaledCost = venues.reduce((s, v) => s + v.scaledCost, 0n);

  // Baseline: best single venue able to fill everything. Computed directly, not via route(), to stay independent.
  let baseline: RoutePlan["baseline"] = null;
  for (const v of sorted) {
    if (v.liquidity(side) < requested) continue;
    let left = requested;
    let gross = 0n;
    for (const l of v.levels(side)) {
      if (left === 0n) break;
      const q = l.qty < left ? l.qty : left;
      gross += notional(l.price, q, baseScale);
      left -= q;
    }
    const scaled = gross * unitScale(side, v.feeBps);
    const fee = (gross * BigInt(v.feeBps) + BPS - 1n) / BPS;
    const net = side === "buy" ? gross + fee : gross - fee;
    const isBetter = baseline === null || (side === "buy" ? scaled < baseline.scaledCost : scaled > baseline.scaledCost);
    if (isBetter) baseline = { venue: v.name, scaledCost: scaled, netNotional: net };
  }
  const improvementScaled = baseline === null || routed !== requested ? null : side === "buy" ? baseline.scaledCost - scaledCost : scaledCost - baseline.scaledCost;

  return {
    side,
    baseScale,
    requested,
    routed,
    unfilled: requested - routed,
    slices,
    venues,
    grossNotional,
    fees,
    netNotional,
    scaledCost,
    avgPrice: routed === 0n ? null : (grossNotional * baseScale) / routed,
    netPrice: routed === 0n ? null : (netNotional * baseScale) / routed,
    baseline,
    improvementScaled,
    signatures,
  };
}

/**
 * Consume the plan's liquidity from the venues. All-or-nothing: if any venue used by the plan
 * has changed since planning, nothing is touched and an error is thrown.
 */
export function execute(plan: RoutePlan, venues: readonly Venue[], symbol = ""): Fill[] {
  const byName = new Map(venues.map((v) => [v.name, v]));
  for (const [name, sig] of Object.entries(plan.signatures)) {
    const v = byName.get(name);
    if (!v || v.signature() !== sig) throw new Error(`stale plan: venue ${name} changed`);
  }
  for (const s of plan.slices) byName.get(s.venue)!.consume(plan.side, s.price, s.qty);
  return planFills(plan, symbol);
}

/** The plan as Basis fills for `symbol`. Each venue's fee is attached to its first slice. */
export function planFills(plan: RoutePlan, symbol: string): Fill[] {
  const feeLeft = new Map(plan.venues.map((v) => [v.venue, v.fee]));
  return plan.slices.map((s) => {
    const fee = feeLeft.get(s.venue) ?? 0n;
    feeLeft.set(s.venue, 0n);
    return { symbol, side: plan.side, price: s.price, qty: s.qty, fee };
  });
}

// ------------------------------------------------------------------ building venues

/** Wrap the depth of a real book (`Exchange.depth`) as a venue. */
export function venueFromDepth(name: string, feeBps: number, depth: { bids: Array<[bigint, bigint, number]>; asks: Array<[bigint, bigint, number]> }): Venue {
  return new Venue(
    name,
    feeBps,
    depth.bids.map(([price, qty]) => ({ price, qty })),
    depth.asks.map(([price, qty]) => ({ price, qty })),
  );
}

export interface GridMarket {
  baseScale: bigint;
  tickSize: bigint;
  lotSize: bigint;
}

/**
 * Two deterministic, clearly simulated venues around a reference price `mid` (multiple of a tick
 * is enforced by rounding down). ARCADE is deep with a 15 bps fee; BRIGHTON is thin with a 5 bps
 * fee and a wider spread. Every price is on the tick grid and every quantity a lot multiple.
 */
export function simulatedVenues(m: GridMarket, mid: bigint): Venue[] {
  const base = (mid / m.tickSize) * m.tickSize;
  const spec = [
    { name: "ARCADE", fee: 15, offset: 1n, lots: 40n, dec: 4n, step: 1n },
    { name: "BRIGHTON", fee: 5, offset: 2n, lots: 12n, dec: 1n, step: 2n },
  ];
  return spec.map((s) => {
    const asks: BookLevel[] = [];
    const bids: BookLevel[] = [];
    for (let i = 0n; i < 8n; i++) {
      const dist = (s.offset + i * s.step) * m.tickSize;
      const qty = m.lotSize * (s.lots - i * s.dec);
      asks.push({ price: base + dist, qty });
      if (base - dist > 0n) bids.push({ price: base - dist, qty });
    }
    return new Venue(s.name, s.fee, bids, asks);
  });
}
