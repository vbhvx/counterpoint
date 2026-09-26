/**
 * Whole-state invariant checker. Cheap enough to run after every command in tests, and run by
 * the server after recovery and on demand (`GET /v1/admin/invariants`).
 *
 * Per-command invariants (INV-3 priority, INV-4 fill size, INV-5 transitions) are also enforced
 * inline by the engine; this checker verifies their consequences on the resulting state.
 */
import { parseKey, type Exchange } from "./exchange.js";
import { ISSUANCE } from "./ledger.js";

export interface Violation {
  invariant: string;
  message: string;
}

export function checkInvariants(ex: Exchange): Violation[] {
  const v: Violation[] = [];
  const bad = (invariant: string, message: string): void => {
    v.push({ invariant, message });
  };

  // INV-1: every asset's balances sum to zero (equivalently: sum of all entries is zero).
  const perAsset = new Map<string, bigint>();
  const userHoldings = new Map<string, bigint>();
  const reservedByKey = new Map<string, bigint>();
  for (const [key, value] of ex.ledger.entries()) {
    const k = parseKey(key);
    perAsset.set(k.asset, (perAsset.get(k.asset) ?? 0n) + value);
    if (k.accountId !== null) {
      // INV-2: user balances never below zero, in either bucket.
      if (value < 0n) bad("INV-2", `${key} is ${value}`);
      userHoldings.set(k.asset, (userHoldings.get(k.asset) ?? 0n) + value);
      if (k.bucket === "reserved") reservedByKey.set(key, value);
    } else if (!key.startsWith(`sys:${ISSUANCE}:`) && value < 0n) {
      bad("INV-2", `${key} is ${value}`);
    }
  }
  for (const [asset, sum] of perAsset) if (sum !== 0n) bad("INV-1", `${asset} sums to ${sum}`);
  for (const [asset, total] of ex.ledger.totals()) if (total !== 0n) bad("INV-1", `${asset} postings total ${total}`);

  // INV-8: user holdings (available + reserved + non-issuance system accounts) equal what was issued.
  for (const [asset] of perAsset) {
    const issued = -ex.ledger.balance(`sys:${ISSUANCE}:${asset}`);
    let held = userHoldings.get(asset) ?? 0n;
    for (const [key, value] of ex.ledger.entries()) {
      const k = parseKey(key);
      if (k.accountId === null && k.asset === asset && !key.startsWith(`sys:${ISSUANCE}:`)) held += value;
    }
    if (held !== issued) bad("INV-8", `${asset}: held ${held} != issued ${issued}`);
  }

  // Reservations: reserved bucket equals the sum of open orders' reservations (INV-2 for locked funds).
  const expectedReserved = new Map<string, bigint>();
  const markets = new Map(ex.markets().map((m) => [m.symbol, m]));
  for (const o of ex.openOrders()) {
    const m = markets.get(o.symbol)!;
    const key = `acct:${o.accountId}:${o.side === "buy" ? m.quote : m.base}:reserved`;
    expectedReserved.set(key, (expectedReserved.get(key) ?? 0n) + o.reserved);
  }
  for (const key of new Set([...expectedReserved.keys(), ...reservedByKey.keys()])) {
    const want = expectedReserved.get(key) ?? 0n;
    const got = reservedByKey.get(key) ?? 0n;
    if (want !== got) bad("INV-2", `${key}: ledger reserved ${got} != open-order reservations ${want}`);
  }

  // INV-4 / INV-5: order quantities and states are consistent.
  const resting = new Set<number>();
  for (const m of markets.values()) {
    const book = ex.book(m.symbol)!;
    for (const side of [book.bids, book.asks]) {
      let prev: bigint | null = null;
      for (const lvl of side.levels) {
        // INV-3 (structure): levels strictly ordered best-first.
        if (prev !== null && !side.better(prev, lvl.price)) bad("INV-3", `${m.symbol} ${side.side} levels out of order`);
        prev = lvl.price;
        let total = 0n;
        let lastId = 0;
        for (const o of lvl.orders()) {
          resting.add(o.id);
          total += o.remaining;
          // FIFO within a level means ids (arrival order) increase.
          if (o.id <= lastId) bad("INV-3", `${m.symbol} level ${lvl.price} not in arrival order`);
          lastId = o.id;
        }
        if (total !== lvl.total) bad("INV-4", `${m.symbol} level ${lvl.price} total mismatch`);
      }
    }
    const bb = book.bestBid();
    const ba = book.bestAsk();
    if (bb !== null && ba !== null && bb >= ba) bad("INV-3", `${m.symbol} book crossed: ${bb} >= ${ba}`);
  }
  for (const o of ex.allOrders()) {
    if (o.state === "REJECTED") {
      if (o.filled !== 0n || o.reserved !== 0n) bad("INV-5", `rejected order ${o.id} has fills or reservation`);
      continue;
    }
    if (o.remaining < 0n || o.remaining > o.qty) bad("INV-4", `order ${o.id} remaining ${o.remaining} outside 0..${o.qty}`);
    if (o.filled + o.remaining !== o.qty) bad("INV-4", `order ${o.id} filled+remaining != qty`);
    if (o.state === "FILLED" && o.remaining !== 0n) bad("INV-5", `filled order ${o.id} has remaining`);
    if ((o.state === "FILLED" || o.state === "CANCELED") && (resting.has(o.id) || o.reserved !== 0n)) {
      bad("INV-5", `terminal order ${o.id} still resting or reserved`);
    }
    if (o.state === "NEW" && o.filled !== 0n) bad("INV-5", `NEW order ${o.id} has fills`);
    if (o.state === "PARTIAL" && (o.filled === 0n || o.remaining === 0n)) bad("INV-5", `PARTIAL order ${o.id} inconsistent`);
    if ((o.state === "NEW" || o.state === "PARTIAL") && !resting.has(o.id)) bad("INV-5", `open order ${o.id} not in book`);
  }
  return v;
}

export function assertInvariants(ex: Exchange): void {
  const v = checkInvariants(ex);
  if (v.length) throw new Error(`invariants violated:\n${v.map((x) => `${x.invariant}: ${x.message}`).join("\n")}`);
}
