import { describe, expect, it } from "vitest";
import { canTransition, type OrderState } from "../src/index.js";
import { Harness } from "./helpers.js";

// Prices: quote minor units per 1 SIM (tick 100 = 1.00 CRD). Qty: SIM minor units (1000 = 1 SIM).
const P = (crd: number) => BigInt(crd * 100);
const Q = (sim: number) => BigInt(Math.round(sim * 1000));

function setup() {
  const h = new Harness();
  h.market();
  h.account("alice", { CRD: P(1_000_000), SIM: Q(1000) });
  h.account("bob", { CRD: P(1_000_000), SIM: Q(1000) });
  h.account("carol", { CRD: P(1_000_000), SIM: Q(1000) });
  return h;
}

describe("orders and reservations (module 53)", () => {
  it("reserves quote on a resting buy and releases it on cancel", () => {
    const h = setup();
    const o = h.limit("alice", "buy", P(100), Q(2));
    expect(o.state).toBe("NEW");
    expect(h.ex.ledger.reserved("alice", "CRD")).toBe(P(200));
    expect(h.ex.ledger.available("alice", "CRD")).toBe(P(1_000_000) - P(200));
    const r = h.run({ type: "CancelOrder", accountId: "alice", orderId: o.id });
    expect(r.outcome).toMatchObject({ kind: "cancel", order: { state: "CANCELED", cancelReason: "USER" } });
    expect(h.ex.ledger.reserved("alice", "CRD")).toBe(0n);
    expect(h.ex.ledger.available("alice", "CRD")).toBe(P(1_000_000));
  });

  it("rejects bad tick, bad lot, zero qty, missing price, and insufficient funds with stable codes", () => {
    const h = setup();
    expect(h.limit("alice", "buy", 150n, Q(1)).rejectReason).toBe("INVALID_TICK");
    expect(h.limit("alice", "buy", P(1), 15n).rejectReason).toBe("INVALID_LOT");
    expect(h.limit("alice", "buy", P(1), 0n).rejectReason).toBe("INVALID_QUANTITY");
    expect(h.limit("alice", "buy", 0n, Q(1)).rejectReason).toBe("INVALID_PRICE");
    expect(h.limit("alice", "buy", P(10_000), Q(1000)).rejectReason).toBe("INSUFFICIENT_FUNDS");
    expect(h.limit("alice", "sell", P(1), Q(1001)).rejectReason).toBe("INSUFFICIENT_FUNDS");
    expect(h.limit("nobody", "sell", P(1), Q(1)).rejectReason).toBe("ACCOUNT_NOT_FOUND");
    expect(h.limit("alice", "sell", P(1), Q(1), { symbol: "NOPE" }).rejectReason).toBe("MARKET_NOT_FOUND");
    const r = h.run({ type: "PlaceOrder", accountId: "alice", symbol: "SIM-CRD", clientOrderId: "mkt-gtc", side: "buy", orderType: "market", tif: "GTC", qty: Q(1) });
    expect(r.outcome).toMatchObject({ order: { state: "REJECTED", rejectReason: "INVALID_TIME_IN_FORCE" } });
  });

  it("enforces min notional", () => {
    const h = new Harness();
    h.market({ symbol: "MN-CRD", base: "MN", quote: "CRD", baseScale: 1n, tickSize: 1n, lotSize: 1n, minNotional: 100n });
    h.account("a", { CRD: 10_000n });
    expect(h.limit("a", "buy", 10n, 5n, { symbol: "MN-CRD" }).rejectReason).toBe("BELOW_MIN_NOTIONAL");
    expect(h.limit("a", "buy", 10n, 10n, { symbol: "MN-CRD" }).state).toBe("NEW");
  });

  it("halted markets reject new orders; closed markets cancel everything", () => {
    const h = setup();
    const resting = h.limit("alice", "buy", P(100), Q(1));
    h.run({ type: "SetMarketStatus", symbol: "SIM-CRD", status: "halted" });
    expect(h.limit("bob", "sell", P(100), Q(1)).rejectReason).toBe("MARKET_HALTED");
    expect(h.ex.getOrder(resting.id)!.state).toBe("NEW");
    h.run({ type: "SetMarketStatus", symbol: "SIM-CRD", status: "closed" });
    expect(h.ex.getOrder(resting.id)).toMatchObject({ state: "CANCELED", cancelReason: "MARKET_CLOSED" });
    expect(h.ex.ledger.reserved("alice", "CRD")).toBe(0n);
  });

  it("users can only cancel their own orders (not-owner looks like not-found)", () => {
    const h = setup();
    const o = h.limit("alice", "buy", P(100), Q(1));
    expect(h.run({ type: "CancelOrder", accountId: "bob", orderId: o.id }).outcome).toMatchObject({ kind: "rejected", reason: "ORDER_NOT_FOUND" });
    expect(h.ex.getOrder(o.id)!.state).toBe("NEW");
  });
});

describe("INV-5: order state machine", () => {
  const states: OrderState[] = ["NEW", "PARTIAL", "FILLED", "CANCELED", "REJECTED"];
  it("only allows NEW/PARTIAL -> PARTIAL/FILLED/CANCELED; terminal states never change", () => {
    const allowed = new Set(["NEW>PARTIAL", "NEW>FILLED", "NEW>CANCELED", "PARTIAL>PARTIAL", "PARTIAL>FILLED", "PARTIAL>CANCELED"]);
    for (const a of states) for (const b of states) expect(canTransition(a, b)).toBe(allowed.has(`${a}>${b}`));
  });

  it("filled and canceled orders cannot be canceled again", () => {
    const h = setup();
    const a = h.limit("alice", "sell", P(100), Q(1));
    h.limit("bob", "buy", P(100), Q(1));
    expect(h.ex.getOrder(a.id)!.state).toBe("FILLED");
    expect(h.run({ type: "CancelOrder", accountId: "alice", orderId: a.id }).outcome).toMatchObject({ reason: "ORDER_NOT_OPEN" });
    const b = h.limit("alice", "sell", P(100), Q(1));
    h.run({ type: "CancelOrder", accountId: "alice", orderId: b.id });
    expect(h.run({ type: "CancelOrder", accountId: "alice", orderId: b.id }).outcome).toMatchObject({ reason: "ORDER_NOT_OPEN" });
  });
});

describe("INV-6: client order id idempotency", () => {
  it("a retry with the same clientOrderId returns the original order and changes nothing", () => {
    const h = setup();
    const first = h.limit("alice", "buy", P(100), Q(1), { cid: "abc" });
    const balancesBefore = h.ex.balances("alice");
    const retry = h.run({ type: "PlaceOrder", accountId: "alice", symbol: "SIM-CRD", clientOrderId: "abc", side: "buy", orderType: "limit", tif: "GTC", price: P(100), qty: Q(1) });
    expect(retry.outcome).toMatchObject({ kind: "order", duplicate: true, order: { id: first.id } });
    expect(retry.events).toHaveLength(0);
    expect(h.ex.balances("alice")).toEqual(balancesBefore);
    expect(h.ex.openOrders({ accountId: "alice" })).toHaveLength(1);
  });

  it("reusing a clientOrderId with different parameters is DUPLICATE_ORDER", () => {
    const h = setup();
    h.limit("alice", "buy", P(100), Q(1), { cid: "abc" });
    const r = h.run({ type: "PlaceOrder", accountId: "alice", symbol: "SIM-CRD", clientOrderId: "abc", side: "buy", orderType: "limit", tif: "GTC", price: P(101), qty: Q(1) });
    expect(r.outcome).toMatchObject({ kind: "rejected", reason: "DUPLICATE_ORDER" });
  });

  it("a rejected order's id is also idempotent", () => {
    const h = setup();
    const o = h.limit("alice", "buy", 150n, Q(1), { cid: "bad" });
    const again = h.limit("alice", "buy", 150n, Q(1), { cid: "bad" });
    expect(again.id).toBe(o.id);
    expect(again.state).toBe("REJECTED");
  });

  it("the same clientOrderId on different accounts is two orders", () => {
    const h = setup();
    const a = h.limit("alice", "buy", P(100), Q(1), { cid: "same" });
    const b = h.limit("bob", "buy", P(100), Q(1), { cid: "same" });
    expect(a.id).not.toBe(b.id);
  });
});

describe("matching (module 55)", () => {
  it("INV-3: better price fills first, then earlier arrival at the same price", () => {
    const h = setup();
    const s1 = h.limit("alice", "sell", P(101), Q(1)); // worse price, first
    const s2 = h.limit("bob", "sell", P(100), Q(1)); // best price, earlier
    const s3 = h.limit("carol", "sell", P(100), Q(1)); // best price, later
    h.limit("alice", "buy", P(101), Q(2.5), { tif: "IOC" });
    const fills = h.trades.map((t) => [t.sellOrderId, t.price, t.qty]);
    expect(fills).toEqual([
      [s2.id, P(100), Q(1)],
      [s3.id, P(100), Q(1)],
    ]);
    // alice's own s1 stopped the sweep (self-trade prevention: cancel newest)
    expect(h.ex.getOrder(s1.id)!.state).toBe("NEW");
  });

  it("partial fill leaves the maker resting with the remainder (INV-4)", () => {
    const h = setup();
    const maker = h.limit("alice", "sell", P(100), Q(5));
    const taker = h.limit("bob", "buy", P(100), Q(2));
    expect(h.trades).toHaveLength(1);
    expect(h.trades[0]!.qty).toBe(Q(2));
    expect(h.ex.getOrder(maker.id)).toMatchObject({ state: "PARTIAL", remaining: Q(3), filled: Q(2) });
    expect(h.ex.getOrder(taker.id)).toMatchObject({ state: "FILLED", remaining: 0n });
    expect(h.ex.depth("SIM-CRD").asks).toEqual([[P(100), Q(3), 1]]);
  });

  it("trades at the maker's price and refunds the buyer's price improvement", () => {
    const h = setup();
    h.limit("alice", "sell", P(90), Q(1));
    const before = h.ex.ledger.available("bob", "CRD");
    h.limit("bob", "buy", P(100), Q(1));
    expect(h.trades[0]!.price).toBe(P(90));
    expect(h.ex.ledger.available("bob", "CRD")).toBe(before - P(90));
    expect(h.ex.ledger.reserved("bob", "CRD")).toBe(0n);
    expect(h.ex.ledger.available("alice", "CRD")).toBe(P(1_000_000) + P(90));
    expect(h.ex.ledger.available("bob", "SIM")).toBe(Q(1001));
  });

  it("GTC remainder rests; IOC remainder is canceled", () => {
    const h = setup();
    h.limit("alice", "sell", P(100), Q(1));
    const gtc = h.limit("bob", "buy", P(100), Q(3));
    expect(h.ex.getOrder(gtc.id)).toMatchObject({ state: "PARTIAL", remaining: Q(2) });
    h.limit("alice", "sell", P(105), Q(1));
    const ioc = h.limit("carol", "sell", P(99), Q(5), { tif: "IOC" });
    expect(h.ex.getOrder(ioc.id)).toMatchObject({ state: "CANCELED", cancelReason: "IOC_REMAINDER", filled: Q(2) });
  });

  it("market buy walks the book, reserves the exact cost, and cancels the unfilled remainder", () => {
    const h = setup();
    h.limit("alice", "sell", P(100), Q(1));
    h.limit("bob", "sell", P(102), Q(1));
    const m = h.marketOrder("carol", "buy", Q(3));
    expect(h.trades.map((t) => t.price)).toEqual([P(100), P(102)]);
    expect(h.ex.getOrder(m.id)).toMatchObject({ state: "CANCELED", cancelReason: "NO_LIQUIDITY", filled: Q(2), reserved: 0n });
    expect(h.ex.ledger.available("carol", "CRD")).toBe(P(1_000_000) - P(202));
  });

  it("market order with an empty book is rejected NO_LIQUIDITY", () => {
    const h = setup();
    expect(h.marketOrder("alice", "buy", Q(1)).rejectReason).toBe("NO_LIQUIDITY");
  });

  it("market buy beyond available funds is rejected", () => {
    const h = setup();
    h.account("poor", { CRD: P(50) });
    h.limit("alice", "sell", P(100), Q(1));
    expect(h.marketOrder("poor", "buy", Q(1)).rejectReason).toBe("INSUFFICIENT_FUNDS");
  });

  it("self-trade prevention cancels the newest (taker) order", () => {
    const h = setup();
    const own = h.limit("alice", "sell", P(100), Q(1));
    const t = h.limit("alice", "buy", P(100), Q(1));
    expect(h.trades).toHaveLength(0);
    expect(h.ex.getOrder(t.id)).toMatchObject({ state: "CANCELED", cancelReason: "SELF_TRADE_PREVENTION" });
    expect(h.ex.getOrder(own.id)!.state).toBe("NEW");
  });

  it("CancelAll cancels one account's orders in a market", () => {
    const h = setup();
    h.limit("alice", "buy", P(90), Q(1));
    h.limit("alice", "sell", P(110), Q(1));
    h.limit("bob", "buy", P(91), Q(1));
    h.run({ type: "CancelAll", symbol: "SIM-CRD", accountId: "alice" });
    expect(h.ex.openOrders({ accountId: "alice" })).toHaveLength(0);
    expect(h.ex.openOrders({ accountId: "bob" })).toHaveLength(1);
  });

  it("refuses to apply commands out of order", () => {
    const h = setup();
    expect(() => h.ex.apply({ seq: h.ex.seq + 2, ts: 0, cmd: { type: "CreateAccount", accountId: "z" } })).toThrow(/in order/);
  });
});
