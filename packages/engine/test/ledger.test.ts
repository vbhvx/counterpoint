import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { InvariantViolation, Ledger, systemKey, userKey } from "../src/index.js";
import { systemPosting, userPosting } from "../src/ledger.js";
import { Harness } from "./helpers.js";

describe("ledger (module 49)", () => {
  it("posts a balanced transaction and tracks balances", () => {
    const l = new Ledger();
    const tx = l.post("deposit", "x", 1, 0, [systemPosting("issuance", "CRD", -500n), userPosting("a", "CRD", "available", 500n)]);
    expect(tx.id).toBe(1);
    expect(l.balance(userKey("a", "CRD", "available"))).toBe(500n);
    expect(l.balance(systemKey("issuance", "CRD"))).toBe(-500n);
  });

  it("INV-1: rejects a transaction that does not sum to zero, without changing anything", () => {
    const l = new Ledger();
    expect(() => l.post("bad", "x", 1, 0, [systemPosting("issuance", "CRD", -500n), userPosting("a", "CRD", "available", 499n)])).toThrow(
      InvariantViolation,
    );
    expect(l.entries()).toEqual([]);
    expect(l.transactionCount).toBe(0);
  });

  it("INV-1: balances per asset, not across assets", () => {
    const l = new Ledger();
    expect(() => l.post("bad", "x", 1, 0, [systemPosting("issuance", "CRD", -5n), userPosting("a", "SIM", "available", 5n)])).toThrow(/INV-1/);
  });

  it("INV-2: rejects a transaction that would take a user account below zero", () => {
    const l = new Ledger();
    l.post("deposit", "x", 1, 0, [systemPosting("issuance", "CRD", -10n), userPosting("a", "CRD", "available", 10n)]);
    expect(() =>
      l.post("reserve", "o", 2, 0, [userPosting("a", "CRD", "available", -11n), userPosting("a", "CRD", "reserved", 11n)]),
    ).toThrow(/INV-2/);
    expect(l.available("a", "CRD")).toBe(10n);
  });

  it("INV-2: only sys:issuance may go negative", () => {
    const l = new Ledger();
    expect(() => l.post("t", "x", 1, 0, [systemPosting("fees", "CRD", -1n), userPosting("a", "CRD", "available", 1n)])).toThrow(/INV-2/);
  });

  it("property: random valid transfers keep every asset summing to zero (INV-1, INV-8)", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            kind: fc.constantFrom("deposit", "move"),
            from: fc.integer({ min: 0, max: 4 }),
            to: fc.integer({ min: 0, max: 4 }),
            asset: fc.constantFrom("CRD", "SIM"),
            amount: fc.bigInt({ min: 1n, max: 10n ** 12n }),
          }),
          { maxLength: 200 },
        ),
        (ops) => {
          const h = new Harness();
          for (let i = 0; i < 5; i++) h.account(`u${i}`);
          let issued = { CRD: 0n, SIM: 0n } as Record<string, bigint>;
          for (const op of ops) {
            if (op.kind === "deposit") {
              h.run({ type: "Deposit", accountId: `u${op.to}`, asset: op.asset, amount: op.amount });
              issued[op.asset]! += op.amount;
            } else {
              // may be rejected for insufficient funds; must never break invariants either way
              h.run({
                type: "Transfer",
                kind: "move",
                legs: [
                  { account: `u${op.from}`, asset: op.asset, amount: -op.amount },
                  { account: `u${op.to}`, asset: op.asset, amount: op.amount },
                ],
              });
            }
          }
          for (const asset of ["CRD", "SIM"]) {
            let held = 0n;
            for (let i = 0; i < 5; i++) held += h.ex.ledger.available(`u${i}`, asset);
            expect(held).toBe(issued[asset]);
          }
          issued = { CRD: 0n, SIM: 0n };
        },
      ),
      { numRuns: 200 },
    );
  });

  it("Transfer rejects unbalanced legs and overdrafts as business errors", () => {
    const h = new Harness();
    h.account("a", { CRD: 100n });
    h.account("b");
    const r1 = h.run({ type: "Transfer", kind: "move", legs: [{ account: "a", asset: "CRD", amount: -10n }, { account: "b", asset: "CRD", amount: 9n }] });
    expect(r1.outcome).toMatchObject({ kind: "rejected", reason: "INVALID_TRANSFER" });
    const r2 = h.run({ type: "Transfer", kind: "move", legs: [{ account: "a", asset: "CRD", amount: -101n }, { account: "b", asset: "CRD", amount: 101n }] });
    expect(r2.outcome).toMatchObject({ kind: "rejected", reason: "INSUFFICIENT_FUNDS" });
    const r3 = h.run({ type: "Transfer", kind: "escrow", legs: [{ account: "a", asset: "CRD", amount: -40n }, { account: "sys:escrow", asset: "CRD", amount: 40n }] });
    expect(r3.outcome.kind).toBe("ok");
    expect(h.ex.ledger.balance("sys:escrow:CRD")).toBe(40n);
  });
});
