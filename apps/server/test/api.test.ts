import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { App } from "../src/http/app.js";
import type { Pool } from "../src/db/pool.js";
import { freshPool, newAccount, order, startApp } from "./helpers.js";

let pool: Pool;
let app: App;
const S = "SIM-CRD";

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) => app.fastify.inject({ method: "POST", url, payload: payload as object, headers });
const get = (url: string, headers: Record<string, string> = {}) => app.fastify.inject({ method: "GET", url, headers });
const del = (url: string, headers: Record<string, string> = {}) => app.fastify.inject({ method: "DELETE", url, headers });

describe("HTTP API /v1", () => {
  it("lists the simulated markets and marks responses as simulation", async () => {
    const r = await get("/v1/markets");
    expect(r.statusCode).toBe(200);
    expect(r.headers["x-simulation"]).toBe("true");
    const symbols = (r.json().markets as Array<{ symbol: string }>).map((m) => m.symbol);
    expect(symbols).toEqual(["ORB-CRD", "SIM-CRD"]);
  });

  it("creates an account with simulated starting funds and a one-time API key", async () => {
    const a = await newAccount(app, "alice");
    expect(a.apiKey).toMatch(/^cpsim_/);
    const b = await get("/v1/balances", a.auth);
    expect(b.json().balances).toEqual([
      { asset: "CRD", available: "100000.00", reserved: "0.00" },
      { asset: "ORB", available: "5000.00", reserved: "0.00" },
      { asset: "SIM", available: "100.000", reserved: "0.000" },
    ]);
    // the key is stored only as a digest
    const row = await pool.query("SELECT api_key_hash FROM accounts WHERE id = $1", [a.accountId]);
    expect(row.rows[0].api_key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.rows[0].api_key_hash).not.toContain(a.apiKey);
  });

  it("requires auth for private routes", async () => {
    expect((await get("/v1/balances")).statusCode).toBe(401);
    expect((await get("/v1/balances", { authorization: "Bearer cpsim_nope" })).statusCode).toBe(401);
    expect((await post("/v1/orders", order(S, "buy", "1.00", "1.000"))).statusCode).toBe(401);
  });

  it("validates input: shape (400), tick and lot (422 with stable codes)", async () => {
    const a = await newAccount(app);
    const bad = await post("/v1/orders", { symbol: S, side: "buy" }, a.auth);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe("VALIDATION_FAILED");
    const extra = await post("/v1/orders", { ...order(S, "buy", "1.00", "1.000"), hack: 1 }, a.auth);
    expect(extra.statusCode).toBe(400);
    const tick = await post("/v1/orders", order(S, "buy", "100.05", "1.000"), a.auth);
    expect(tick.statusCode).toBe(422);
    expect(tick.json().error.code).toBe("INVALID_TICK");
    const fine = await post("/v1/orders", order(S, "buy", "100.001", "1.000"), a.auth);
    expect(fine.json().error.code).toBe("INVALID_TICK");
    const lot = await post("/v1/orders", order(S, "buy", "100.00", "1.050"), a.auth);
    expect(lot.json().error.code).toBe("INVALID_LOT");
    const funds = await post("/v1/orders", order(S, "buy", "100000.00", "50.000"), a.auth);
    expect(funds.json().error.code).toBe("INSUFFICIENT_FUNDS");
    const notional = await post("/v1/orders", order(S, "buy", "0.10", "0.100"), a.auth);
    expect(notional.json().error.code).toBe("BELOW_MIN_NOTIONAL");
    const unknown = await post("/v1/orders", order("NOPE-CRD", "buy", "1.00", "1.000"), a.auth);
    expect(unknown.statusCode).toBe(404);
    const mktPrice = await post("/v1/orders", { ...order(S, "buy", null, "1.000"), price: "1.00" }, a.auth);
    expect(mktPrice.json().error.code).toBe("INVALID_PRICE");
  });

  it("matches a limit order against the book, settles both sides, and posts a balanced ledger", async () => {
    const seller = await newAccount(app, "seller");
    const buyer = await newAccount(app, "buyer");
    const ask = await post("/v1/orders", order(S, "sell", "101.00", "2.000"), seller.auth);
    expect(ask.statusCode).toBe(201);
    expect(ask.json().order.state).toBe("NEW");
    const book = await get(`/v1/markets/${S}/book`);
    expect(book.json().asks).toContainEqual(["101.00", "2.000"]);

    const bid = await post("/v1/orders", order(S, "buy", "102.00", "0.500"), buyer.auth);
    expect(bid.json().order).toMatchObject({ state: "FILLED", filled: "0.500", remaining: "0.000" });

    const trades = await get(`/v1/markets/${S}/trades`);
    expect(trades.json().trades[0]).toMatchObject({ price: "101.00", quantity: "0.500", takerSide: "buy" });

    const bb = (await get("/v1/balances", buyer.auth)).json().balances;
    expect(bb).toContainEqual({ asset: "CRD", available: "99949.50", reserved: "0.00" }); // paid 50.50 at the maker price
    expect(bb).toContainEqual({ asset: "SIM", available: "100.500", reserved: "0.000" });
    const sb = (await get("/v1/balances", seller.auth)).json().balances;
    expect(sb).toContainEqual({ asset: "SIM", available: "98.000", reserved: "1.500" });
    expect(sb).toContainEqual({ asset: "CRD", available: "100050.50", reserved: "0.00" });

    const ledger = (await get("/v1/ledger?limit=10", buyer.auth)).json().transactions as Array<{ kind: string; balanced: boolean; entries: Array<{ account: string }> }>;
    const trade = ledger.find((t) => t.kind === "trade")!;
    expect(trade.balanced).toBe(true);
    expect(trade.entries.map((e) => e.account).sort()).toEqual(["counterparty", "counterparty", "you", "you", "you"]);
    expect(ledger.every((t) => t.balanced)).toBe(true);

    const fills = (await get("/v1/fills", buyer.auth)).json().fills;
    expect(fills[0]).toMatchObject({ side: "buy", liquidity: "taker", price: "101.00", quantity: "0.500" });
  });

  it("supports market orders and IOC", async () => {
    const mm = await newAccount(app, "mm");
    const t = await newAccount(app, "taker");
    await post("/v1/orders", order("ORB-CRD", "sell", "2.50", "10.00"), mm.auth);
    const m = await post("/v1/orders", order("ORB-CRD", "buy", null, "15.00"), t.auth);
    expect(m.json().order).toMatchObject({ type: "market", timeInForce: "IOC", state: "CANCELED", cancelReason: "NO_LIQUIDITY", filled: "10.00" });
    await post("/v1/orders", order("ORB-CRD", "buy", "2.40", "5.00"), mm.auth);
    const ioc = await post("/v1/orders", order("ORB-CRD", "sell", "2.30", "8.00", { timeInForce: "IOC" }), t.auth);
    expect(ioc.json().order).toMatchObject({ state: "CANCELED", cancelReason: "IOC_REMAINDER", filled: "5.00" });
    const none = await post("/v1/orders", order("ORB-CRD", "sell", null, "1.00"), t.auth);
    expect(none.json().error.code).toBe("NO_LIQUIDITY");
  });

  it("cancels own orders only; double cancel is ORDER_NOT_OPEN", async () => {
    const a = await newAccount(app);
    const b = await newAccount(app);
    const o = (await post("/v1/orders", order(S, "buy", "50.00", "1.000"), a.auth)).json().order;
    expect((await del(`/v1/orders/${o.id}`, b.auth)).statusCode).toBe(404);
    const c = await del(`/v1/orders/${o.id}`, a.auth);
    expect(c.statusCode).toBe(200);
    expect(c.json().order).toMatchObject({ state: "CANCELED", cancelReason: "USER" });
    const again = await del(`/v1/orders/${o.id}`, a.auth);
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe("ORDER_NOT_OPEN");
    expect((await get(`/v1/orders/${o.id}`, b.auth)).statusCode).toBe(404);
    const bal = (await get("/v1/balances", a.auth)).json().balances;
    expect(bal).toContainEqual({ asset: "CRD", available: "100000.00", reserved: "0.00" });
  });

  it("retries with the same clientOrderId return the original order (200), different params are 409", async () => {
    const a = await newAccount(app);
    const body = order(S, "buy", "60.00", "1.000");
    const first = await post("/v1/orders", body, a.auth);
    expect(first.statusCode).toBe(201);
    const retry = await post("/v1/orders", body, a.auth);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ idempotentReplay: true, order: { id: first.json().order.id } });
    const changed = await post("/v1/orders", { ...body, price: "61.00" }, a.auth);
    expect(changed.statusCode).toBe(409);
    expect(changed.json().error.code).toBe("DUPLICATE_ORDER");
    const open = (await get("/v1/orders?status=open", a.auth)).json().orders;
    expect(open).toHaveLength(1);
  });

  it("lists orders, cancels all in a market", async () => {
    const a = await newAccount(app);
    for (const p of ["40.00", "41.00", "42.00"]) await post("/v1/orders", order(S, "buy", p, "1.000"), a.auth);
    expect((await get(`/v1/orders?status=open&symbol=${S}`, a.auth)).json().orders).toHaveLength(3);
    expect((await del(`/v1/orders?symbol=${S}`, a.auth)).json()).toEqual({ canceled: 3 });
    expect((await get("/v1/orders?status=open", a.auth)).json().orders).toHaveLength(0);
    expect((await get("/v1/orders?status=closed", a.auth)).json().orders).toHaveLength(3);
  });

  it("faucet tops up simulated funds below a cap", async () => {
    const a = await newAccount(app);
    const r = await post("/v1/faucet", { asset: "CRD" }, a.auth);
    expect(r.statusCode).toBe(200);
    expect(r.json().balances).toContainEqual({ asset: "CRD", available: "150000.00", reserved: "0.00" });
    expect((await post("/v1/faucet", { asset: "GOLD" }, a.auth)).statusCode).toBe(400);
  });

  it("admin can halt a market (token required); halted markets reject orders", async () => {
    const a = await newAccount(app);
    expect((await post(`/v1/admin/markets/ORB-CRD/status`, { status: "halted" })).statusCode).toBe(401);
    expect((await post(`/v1/admin/markets/ORB-CRD/status`, { status: "halted" }, { "x-admin-token": "wrong" })).statusCode).toBe(401);
    expect((await post(`/v1/admin/markets/ORB-CRD/status`, { status: "halted" }, { "x-admin-token": "test-admin" })).statusCode).toBe(200);
    const r = await post("/v1/orders", order("ORB-CRD", "buy", "1.00", "1.00"), a.auth);
    expect(r.json().error.code).toBe("MARKET_HALTED");
    await post(`/v1/admin/markets/ORB-CRD/status`, { status: "open" }, { "x-admin-token": "test-admin" });
  });

  it("invariant endpoint reports a clean engine and a balanced DB ledger", async () => {
    const r = await get("/v1/admin/invariants", { "x-admin-token": "test-admin" });
    expect(r.json()).toMatchObject({ ok: true, engine: [], db: { unbalancedTransactions: 0 } });
  });

  it("projections agree with the engine (balances table == ledger)", async () => {
    const rows = await pool.query<{ account_id: string; asset: string; available: string; reserved: string }>("SELECT account_id, asset, available::text, reserved::text FROM balances");
    for (const r of rows.rows) {
      expect(BigInt(r.available)).toBe(app.writer.exchange.ledger.available(r.account_id, r.asset));
      expect(BigInt(r.reserved)).toBe(app.writer.exchange.ledger.reserved(r.account_id, r.asset));
    }
    const sums = await pool.query("SELECT asset, sum(amount)::text AS s FROM ledger_entries GROUP BY asset");
    for (const r of sums.rows) expect(r.s).toBe("0");
  });

  it("the log is append-only at the database level", async () => {
    await expect(pool.query("UPDATE commands SET type = 'x' WHERE seq = 1")).rejects.toThrow(/append-only/);
    await expect(pool.query("DELETE FROM ledger_entries")).rejects.toThrow(/append-only/);
  });
});

describe("single writer and rate limits", () => {
  it("refuses to start a second writer on the same log", async () => {
    await expect(startApp(pool)).rejects.toThrow(/another writer/);
  });

  it("returns 429 RATE_LIMITED past the per-key limit", async () => {
    await app.close(); // release the writer lock
    const limited = await startApp(pool, { rateLimitPerMinute: 5 });
    app = limited;
    try {
      const codes: number[] = [];
      for (let i = 0; i < 8; i++) codes.push((await limited.fastify.inject({ method: "GET", url: "/v1/markets" })).statusCode);
      expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
      const last = await limited.fastify.inject({ method: "GET", url: "/v1/markets" });
      expect(last.json().error.code).toBe("RATE_LIMITED");
    } finally {
      // afterAll closes `app`
    }
  });
});
