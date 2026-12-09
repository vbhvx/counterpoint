/**
 * Concurrency and idempotency against the real HTTP stack and Postgres.
 *  - 50 parallel duplicates of one order -> exactly one order (INV-6)
 *  - overdraft race: many parallel orders that each need all the funds -> exactly one accepted (INV-2)
 *  - many accounts trading in parallel -> invariants and DB/engine agreement hold
 */
import { checkInvariants } from "@counterpoint/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { freshPool, newAccount, order, startApp } from "./helpers.js";

let pool: Pool;
let app: App;

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const post = (payload: object, headers: Record<string, string>) => app.fastify.inject({ method: "POST", url: "/v1/orders", payload, headers });

describe("concurrency (INV-2, INV-6)", () => {
  it("50 parallel submissions of the same clientOrderId create exactly one order", async () => {
    const a = await newAccount(app);
    const body = order("SIM-CRD", "buy", "90.00", "1.000", { clientOrderId: "dup-50" });
    const rs = await Promise.all(Array.from({ length: 50 }, () => post(body, a.auth)));
    const ids = new Set(rs.map((r) => r.json().order.id));
    expect(ids.size).toBe(1);
    expect(rs.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(rs.filter((r) => r.statusCode === 200 && r.json().idempotentReplay)).toHaveLength(49);
    const db = await pool.query("SELECT count(*)::int AS n FROM orders WHERE account_id = $1 AND client_order_id = 'dup-50'", [a.accountId]);
    expect(db.rows[0].n).toBe(1);
    const logged = await pool.query("SELECT count(*)::int AS n FROM commands WHERE type = 'PlaceOrder' AND payload->>'clientOrderId' = 'dup-50' AND account_id = $1", [a.accountId]);
    expect(logged.rows[0].n).toBe(1); // retries are answered without touching the log
    const bal = app.writer.exchange.balances(a.accountId).find((b) => b.asset === "CRD")!;
    expect(bal.reserved).toBe(9000n); // reserved once: 90.00 * 1
  });

  it("overdraft race: 40 parallel orders each needing all funds -> exactly one accepted, balance never negative", async () => {
    const a = await newAccount(app);
    // 100,000.00 CRD available; each order needs 100,000.00 CRD (1000.00 * 100.000)
    const rs = await Promise.all(Array.from({ length: 40 }, () => post(order("SIM-CRD", "buy", "1000.00", "100.000"), a.auth)));
    const ok = rs.filter((r) => r.statusCode === 201);
    const insufficient = rs.filter((r) => r.json().error?.code === "INSUFFICIENT_FUNDS");
    expect(ok).toHaveLength(1);
    expect(insufficient).toHaveLength(39);
    const db = await pool.query("SELECT available::text, reserved::text FROM balances WHERE account_id = $1 AND asset = 'CRD'", [a.accountId]);
    expect(db.rows[0]).toEqual({ available: "0", reserved: "10000000" });
  });

  it("parallel trading across 12 accounts keeps invariants, and projections equal the engine", async () => {
    const accts = await Promise.all(Array.from({ length: 12 }, (_, i) => newAccount(app, `p${i}`)));
    const reqs: Array<Promise<unknown>> = [];
    let k = 0;
    for (let round = 0; round < 25; round++) {
      for (const a of accts) {
        const side = (k++ % 2 === 0 ? "buy" : "sell") as "buy" | "sell";
        const price = (95 + ((k * 7) % 11)).toFixed(2);
        const kind = k % 9 === 0 ? null : price;
        reqs.push(post(order("SIM-CRD", side, kind, ((1 + (k % 5)) / 10).toFixed(3), k % 4 === 0 ? { timeInForce: "IOC" } : {}), a.auth));
      }
    }
    const rs = (await Promise.all(reqs)) as Array<{ statusCode: number }>;
    expect(rs.every((r) => [200, 201, 422].includes(r.statusCode))).toBe(true);
    const violations = await app.writer.atCommitted((ex) => checkInvariants(ex));
    expect(violations).toEqual([]);
    const trades = await pool.query("SELECT count(*)::int AS n FROM trades");
    expect(trades.rows[0].n).toBeGreaterThan(10);
    const rows = await pool.query<{ account_id: string; asset: string; available: string; reserved: string }>("SELECT account_id, asset, available::text, reserved::text FROM balances");
    for (const r of rows.rows) {
      expect(BigInt(r.available)).toBe(app.writer.exchange.ledger.available(r.account_id, r.asset));
      expect(BigInt(r.reserved)).toBe(app.writer.exchange.ledger.reserved(r.account_id, r.asset));
    }
    const unbalanced = await pool.query("SELECT count(*)::int AS n FROM (SELECT tx_id, asset FROM ledger_entries GROUP BY 1, 2 HAVING sum(amount) <> 0) x");
    expect(unbalanced.rows[0].n).toBe(0);
    // seq is gap-free
    const gaps = await pool.query("SELECT count(*)::int AS n, max(seq)::int AS m FROM commands");
    expect(gaps.rows[0].n).toBe(gaps.rows[0].m);
  });
});
