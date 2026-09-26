import { describe, expect, it } from "vitest";
import { decodeCommand, Exchange, replay, toJSONValue, verifyDeterminism, type CommandEnvelope } from "../src/index.js";
import { Harness, rng } from "./helpers.js";

function randomSession(seed: number, n: number): Harness {
  const h = new Harness();
  h.checkEvery = false;
  h.market();
  const accts = ["a", "b", "c", "d", "e"];
  for (const a of accts) h.account(a, { CRD: 50_000_000n, SIM: 500_000n });
  const r = rng(seed);
  for (let i = 0; i < n; i++) {
    const acct = accts[Math.floor(r() * accts.length)]!;
    const x = r();
    if (x < 0.65) {
      h.run({ type: "PlaceOrder", accountId: acct, symbol: "SIM-CRD", clientOrderId: `k${i}`, side: r() < 0.5 ? "buy" : "sell", orderType: "limit", tif: r() < 0.15 ? "IOC" : "GTC", price: BigInt(9_500 + Math.floor(r() * 10) * 100), qty: BigInt(1 + Math.floor(r() * 50)) * 10n });
    } else if (x < 0.75) {
      h.run({ type: "PlaceOrder", accountId: acct, symbol: "SIM-CRD", clientOrderId: `k${i}`, side: r() < 0.5 ? "buy" : "sell", orderType: "market", tif: "IOC", qty: BigInt(1 + Math.floor(r() * 50)) * 10n });
    } else if (x < 0.8) {
      // retries of an earlier client order id: must be no-ops
      const j = Math.floor(r() * (i + 1));
      const prev = h.ex.getOrderByClientId(acct, `k${j}`);
      if (prev) h.run({ type: "PlaceOrder", accountId: acct, symbol: prev.symbol, clientOrderId: prev.clientOrderId, side: prev.side, orderType: prev.type, tif: prev.tif, price: prev.price, qty: prev.qty });
    } else {
      const open = h.ex.openOrders({ accountId: acct });
      const t = open[Math.floor(r() * open.length)];
      if (t) h.run({ type: "CancelOrder", accountId: acct, orderId: t.id });
    }
  }
  return h;
}

describe("replay and state hash (INV-7)", () => {
  it("replaying the log twice gives the same hash as the live engine", () => {
    const h = randomSession(11, 4000);
    const { first, second, equal } = verifyDeterminism(h.log);
    expect(equal).toBe(true);
    expect(first).toBe(second);
    expect(first).toBe(h.ex.stateHash());
  });

  it("replay emits byte-identical events", () => {
    const h = randomSession(12, 1500);
    const replayed: unknown[] = [];
    replay(h.log, { onApply: (r) => replayed.push(...r.events) });
    const live = h.results.flatMap((r) => r.events);
    expect(toJSONValue(replayed)).toEqual(toJSONValue(live));
  });

  it("snapshot + tail replay equals full replay at every snapshot point", () => {
    const h = randomSession(13, 3000);
    const full = h.ex.stateHash();
    for (const cut of [1, 100, 1234, 2999, h.log.length]) {
      const prefix = replay(h.log, { toSeq: cut });
      const snap = JSON.parse(JSON.stringify(prefix.snapshot())); // through JSON, like the DB
      expect(Exchange.restore(snap).stateHash()).toBe(prefix.stateHash());
      const resumed = replay(h.log, { from: snap });
      expect(resumed.stateHash()).toBe(full);
    }
  });

  it("commands survive the JSON codec unchanged (what the Postgres log stores)", () => {
    const h = randomSession(14, 800);
    const decoded: CommandEnvelope[] = h.log.map((e) => ({ seq: e.seq, ts: e.ts, cmd: decodeCommand(toJSONValue(e.cmd)) }));
    expect(replay(decoded).stateHash()).toBe(h.ex.stateHash());
  });

  it("any single changed command changes the hash", () => {
    const h = randomSession(15, 500);
    const tampered = h.log.map((e) => ({ ...e }));
    const idx = tampered.findIndex((e, i) => i > 50 && e.cmd.type === "PlaceOrder" && e.cmd.orderType === "limit");
    const env = tampered[idx]!;
    if (env.cmd.type !== "PlaceOrder") throw new Error("unreachable");
    tampered[idx] = { ...env, cmd: { ...env.cmd, qty: env.cmd.qty + 10n } };
    expect(replay(tampered).stateHash()).not.toBe(h.ex.stateHash());
  });

  it("timestamps come from the log, never the clock", () => {
    const h = randomSession(16, 200);
    const shifted = h.log.map((e) => ({ ...e, ts: e.ts + 1 }));
    expect(replay(shifted).stateHash()).not.toBe(h.ex.stateHash());
    expect(replay(h.log).stateHash()).toBe(h.ex.stateHash());
  });
});
