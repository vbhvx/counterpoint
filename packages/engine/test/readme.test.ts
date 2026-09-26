/** The README's quick start and the P3 settlement recipe, executed. */
import { describe, expect, it } from "vitest";
import { assertInvariants, Exchange, type Command } from "../src/index.js";

function setup() {
  const ex = new Exchange();
  let seq = 0;
  const run = (cmd: Command) => ex.apply({ seq: ++seq, ts: 1_700_000_000_000 + seq, cmd });
  run({ type: "CreateMarket", market: { symbol: "YES-RAIN", base: "YES-RAIN", quote: "PTS", baseScale: 1n, tickSize: 1n, lotSize: 1n, minNotional: 0n } });
  run({ type: "CreateAccount", accountId: "alice" });
  run({ type: "CreateAccount", accountId: "bob" });
  run({ type: "Deposit", accountId: "alice", asset: "PTS", amount: 1_000n });
  return { ex, run };
}

describe("README examples", () => {
  it("quick start", () => {
    const { ex, run } = setup();
    run({ type: "Transfer", kind: "mint", memo: "rain-2026", legs: [{ account: "sys:issuance", asset: "YES-RAIN", amount: -10n }, { account: "bob", asset: "YES-RAIN", amount: 10n }] });
    run({ type: "PlaceOrder", accountId: "bob", symbol: "YES-RAIN", clientOrderId: "b1", side: "sell", orderType: "limit", tif: "GTC", price: 62n, qty: 10n });
    const r = run({ type: "PlaceOrder", accountId: "alice", symbol: "YES-RAIN", clientOrderId: "a1", side: "buy", orderType: "limit", tif: "IOC", price: 65n, qty: 4n });
    expect(r.outcome).toMatchObject({ kind: "order", order: { state: "FILLED", filled: 4n }, duplicate: false });
    expect(r.events.map((e) => e.type).slice(0, 5)).toEqual(["LedgerPosted", "OrderAccepted", "Trade", "LedgerPosted", "OrderFilled"]);
    expect(ex.depth("YES-RAIN")).toEqual({ bids: [], asks: [[62n, 6n, 1]] });
    expect(ex.ledger.available("alice", "PTS")).toBe(1_000n - 4n * 62n); // price improvement released
    assertInvariants(ex);
    expect(ex.stateHash()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("P3 settlement recipe: mint complete sets, trade, close, redeem winners", () => {
    const { ex, run } = setup();
    run({ type: "CreateMarket", market: { symbol: "NO-RAIN", base: "NO-RAIN", quote: "PTS", baseScale: 1n, tickSize: 1n, lotSize: 1n, minNotional: 0n } });
    run({ type: "Deposit", accountId: "bob", asset: "PTS", amount: 1_000n });
    const mint = (who: string, n: bigint) =>
      run({ type: "Transfer", kind: "mint", legs: [
        { account: who, asset: "PTS", amount: -100n * n }, { account: "sys:escrow", asset: "PTS", amount: 100n * n },
        { account: "sys:issuance", asset: "YES-RAIN", amount: -n }, { account: who, asset: "YES-RAIN", amount: n },
        { account: "sys:issuance", asset: "NO-RAIN", amount: -n }, { account: who, asset: "NO-RAIN", amount: n },
      ] });
    expect(mint("bob", 5n).outcome.kind).toBe("ok");
    run({ type: "PlaceOrder", accountId: "bob", symbol: "YES-RAIN", clientOrderId: "s", side: "sell", orderType: "limit", tif: "GTC", price: 70n, qty: 5n });
    run({ type: "PlaceOrder", accountId: "alice", symbol: "YES-RAIN", clientOrderId: "b", side: "buy", orderType: "limit", tif: "GTC", price: 70n, qty: 3n });
    run({ type: "SetMarketStatus", symbol: "YES-RAIN", status: "closed" }); // cancels bob's remaining 2
    run({ type: "SetMarketStatus", symbol: "NO-RAIN", status: "closed" });
    // YES wins: redeem 100 PTS per share from escrow
    for (const [who, n] of [["alice", 3n], ["bob", 2n]] as const) {
      const r = run({ type: "Transfer", kind: "redeem", legs: [
        { account: who, asset: "YES-RAIN", amount: -n }, { account: "sys:issuance", asset: "YES-RAIN", amount: n },
        { account: "sys:escrow", asset: "PTS", amount: -100n * n }, { account: who, asset: "PTS", amount: 100n * n },
      ] });
      expect(r.outcome.kind).toBe("ok");
    }
    expect(ex.ledger.balance("sys:escrow:PTS")).toBe(0n);
    expect(ex.ledger.available("alice", "PTS")).toBe(1_000n - 210n + 300n);
    expect(ex.ledger.available("bob", "PTS")).toBe(1_000n - 500n + 210n + 200n);
    assertInvariants(ex);
  });
});
