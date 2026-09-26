/**
 * Trestle (module 54): central limit order book with price-time priority.
 *
 * Each side keeps a sorted array of price levels (best first) and each level a FIFO
 * doubly linked list of resting orders, so insert-at-tail, pop-head and cancel are O(1)
 * within a level and a new level costs one binary search plus an array splice.
 */
import type { Side } from "./types.js";

/** Minimal shape the book needs from an order. */
export interface Restable {
  id: number;
  side: Side;
  price: bigint | null;
  remaining: bigint;
  /** intrusive list links, owned by the book */
  prev: Restable | null;
  next: Restable | null;
  level: Level | null;
}

export class Level {
  head: Restable | null = null;
  tail: Restable | null = null;
  /** Sum of remaining quantity of orders at this level. */
  total = 0n;
  count = 0;
  constructor(public readonly price: bigint) {}

  push(o: Restable): void {
    o.prev = this.tail;
    o.next = null;
    if (this.tail) this.tail.next = o;
    else this.head = o;
    this.tail = o;
    o.level = this;
    this.total += o.remaining;
    this.count++;
  }

  unlink(o: Restable): void {
    if (o.prev) o.prev.next = o.next;
    else this.head = o.next;
    if (o.next) o.next.prev = o.prev;
    else this.tail = o.prev;
    this.total -= o.remaining;
    this.count--;
    o.prev = o.next = null;
    o.level = null;
  }

  *orders(): Generator<Restable> {
    for (let o = this.head; o; o = o.next) yield o;
  }
}

export class BookSide {
  /** Levels ordered best-first: bids descending, asks ascending. */
  readonly levels: Level[] = [];
  private readonly byPrice = new Map<bigint, Level>();

  constructor(public readonly side: Side) {}

  /** true if `a` is a strictly better price than `b` for this side. */
  better(a: bigint, b: bigint): boolean {
    return this.side === "buy" ? a > b : a < b;
  }

  best(): Level | undefined {
    return this.levels[0];
  }

  level(price: bigint): Level | undefined {
    return this.byPrice.get(price);
  }

  add(o: Restable): void {
    const price = o.price!;
    let lvl = this.byPrice.get(price);
    if (!lvl) {
      lvl = new Level(price);
      this.byPrice.set(price, lvl);
      // binary search for insert position
      let lo = 0;
      let hi = this.levels.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (this.better(this.levels[mid]!.price, price)) lo = mid + 1;
        else hi = mid;
      }
      this.levels.splice(lo, 0, lvl);
    }
    lvl.push(o);
  }

  remove(o: Restable): void {
    const lvl = o.level;
    if (!lvl) return;
    lvl.unlink(o);
    if (lvl.count === 0) this.dropLevel(lvl);
  }

  /** Reduce an order's remaining quantity in place (after a fill), keeping level totals right. */
  reduce(o: Restable, by: bigint): void {
    o.remaining -= by;
    if (o.level) o.level.total -= by;
  }

  private dropLevel(lvl: Level): void {
    this.byPrice.delete(lvl.price);
    // the emptied level is almost always the best one
    if (this.levels[0] === lvl) {
      this.levels.shift();
      return;
    }
    const i = this.levels.indexOf(lvl);
    if (i >= 0) this.levels.splice(i, 1);
  }

  /** Top `n` levels as [price, total, orderCount]. */
  depth(n: number): Array<[bigint, bigint, number]> {
    const out: Array<[bigint, bigint, number]> = [];
    for (let i = 0; i < this.levels.length && i < n; i++) {
      const l = this.levels[i]!;
      out.push([l.price, l.total, l.count]);
    }
    return out;
  }
}

export class OrderBook {
  readonly bids = new BookSide("buy");
  readonly asks = new BookSide("sell");
  constructor(public readonly symbol: string) {}

  side(s: Side): BookSide {
    return s === "buy" ? this.bids : this.asks;
  }

  opposite(s: Side): BookSide {
    return s === "buy" ? this.asks : this.bids;
  }

  bestBid(): bigint | null {
    return this.bids.best()?.price ?? null;
  }

  bestAsk(): bigint | null {
    return this.asks.best()?.price ?? null;
  }

  levelQty(side: Side, price: bigint): bigint {
    return this.side(side).level(price)?.total ?? 0n;
  }
}
