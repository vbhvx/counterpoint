/**
 * Module 41.7 Basis: positions, FIFO cost basis and realized/unrealized P&L.
 *
 * Pure and deterministic: integer `bigint` minor units only, no clock, no randomness. Every lot
 * cost is `notional(lotPrice, qty, baseScale)`, which the engine guarantees is an exact integer,
 * so there is no rounding anywhere in this file.
 *
 *  - Long-only (spot). A sell larger than the tracked lots is split: the matched part closes lots
 *    FIFO and produces P&L; the excess (inventory that arrived by deposit, with no known cost) is
 *    reported as `untrackedSold` and produces none.
 *  - Fees are tracked separately and never folded into lot cost.
 */
import { MAX_AMOUNT, notional } from "../amount.js";
import type { Side, Trade } from "../types.js";

export interface Fill {
  symbol: string;
  side: Side;
  /** Quote minor units per one whole base unit. */
  price: bigint;
  /** Base minor units. */
  qty: bigint;
  /** Optional fee in quote minor units. */
  fee?: bigint;
}

export interface Lot {
  price: bigint;
  qty: bigint;
}

export interface Position {
  symbol: string;
  openQty: bigint;
  /** Exact cost of the open lots, quote minor units. */
  costBasis: bigint;
  /** costBasis per whole base unit, rounded down; null when flat. */
  avgCost: bigint | null;
  realizedPnl: bigint;
  fees: bigint;
  bought: bigint;
  /** Sold quantity matched against lots. */
  sold: bigint;
  /** Sold quantity with no lot behind it (deposited inventory). Produces no P&L. */
  untrackedSold: bigint;
  buyNotional: bigint;
  sellNotional: bigint;
  /** Mark price used for the unrealized figures; null when none was supplied. */
  mark: bigint | null;
  marketValue: bigint | null;
  unrealizedPnl: bigint | null;
  lots: Lot[];
}

interface State {
  lots: Lot[];
  bought: bigint;
  sold: bigint;
  untrackedSold: bigint;
  buyNotional: bigint;
  sellNotional: bigint;
  realized: bigint;
  fees: bigint;
}

export type ScaleOf = (symbol: string) => bigint | undefined;

export class PositionBook {
  private readonly states = new Map<string, State>();

  /** `scaleOf` returns a market's `baseScale`. An unknown market is a programming error. */
  constructor(private readonly scaleOf: ScaleOf) {}

  apply(fill: Fill): void {
    const scale = this.scaleOf(fill.symbol);
    if (scale === undefined) throw new Error(`unknown market ${fill.symbol}`);
    if (fill.qty <= 0n || fill.qty > MAX_AMOUNT) throw new Error("fill quantity must be positive");
    if (fill.price <= 0n || fill.price > MAX_AMOUNT) throw new Error("fill price must be positive");
    const fee = fill.fee ?? 0n;
    if (fee < 0n || fee > MAX_AMOUNT) throw new Error("fee must be non-negative");
    const gross = notional(fill.price, fill.qty, scale); // throws on off-grid values: never rounds
    const s = this.state(fill.symbol);
    s.fees += fee;
    if (fill.side === "buy") {
      s.lots.push({ price: fill.price, qty: fill.qty });
      s.bought += fill.qty;
      s.buyNotional += gross;
      return;
    }
    s.sellNotional += gross;
    let left = fill.qty;
    while (left > 0n && s.lots.length > 0) {
      const lot = s.lots[0]!;
      const take = lot.qty < left ? lot.qty : left;
      s.realized += notional(fill.price, take, scale) - notional(lot.price, take, scale);
      s.sold += take;
      left -= take;
      if (take === lot.qty) s.lots.shift();
      else lot.qty -= take;
    }
    s.untrackedSold += left;
  }

  applyAll(fills: Iterable<Fill>): void {
    for (const f of fills) this.apply(f);
  }

  symbols(): string[] {
    return [...this.states.keys()].sort();
  }

  position(symbol: string, mark?: bigint | null): Position {
    const scale = this.scaleOf(symbol);
    if (scale === undefined) throw new Error(`unknown market ${symbol}`);
    const s = this.states.get(symbol) ?? emptyState();
    let openQty = 0n;
    let costBasis = 0n;
    for (const l of s.lots) {
      openQty += l.qty;
      costBasis += notional(l.price, l.qty, scale);
    }
    const m = mark ?? null;
    const marketValue = m === null ? null : notional(m, openQty, scale);
    return {
      symbol,
      openQty,
      costBasis,
      avgCost: openQty === 0n ? null : (costBasis * scale) / openQty,
      realizedPnl: s.realized,
      fees: s.fees,
      bought: s.bought,
      sold: s.sold,
      untrackedSold: s.untrackedSold,
      buyNotional: s.buyNotional,
      sellNotional: s.sellNotional,
      mark: m,
      marketValue,
      unrealizedPnl: marketValue === null ? null : marketValue - costBasis,
      lots: s.lots.map((l) => ({ ...l })),
    };
  }

  /** All positions sorted by symbol, marked with `marks` where given. */
  snapshot(marks: ReadonlyMap<string, bigint> = new Map()): Position[] {
    return this.symbols().map((sym) => this.position(sym, marks.get(sym)));
  }

  private state(symbol: string): State {
    let s = this.states.get(symbol);
    if (!s) this.states.set(symbol, (s = emptyState()));
    return s;
  }
}

function emptyState(): State {
  return { lots: [], bought: 0n, sold: 0n, untrackedSold: 0n, buyNotional: 0n, sellNotional: 0n, realized: 0n, fees: 0n };
}

/** The fills of one account from a trade list, in the order given (the engine never trades an account with itself). */
export function fillsFor(trades: Iterable<Trade>, accountId: string): Fill[] {
  const out: Fill[] = [];
  for (const t of trades) {
    if (t.buyAccountId === accountId) out.push({ symbol: t.symbol, side: "buy", price: t.price, qty: t.qty });
    else if (t.sellAccountId === accountId) out.push({ symbol: t.symbol, side: "sell", price: t.price, qty: t.qty });
  }
  return out;
}
