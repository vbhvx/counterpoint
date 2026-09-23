/** HTTP surface of Basis (41.7), Sentinel (41.8) and Wayfinder (41.9). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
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

describe("portfolio: positions and risk", () => {
  let bob: Awaited<ReturnType<typeof newAccount>>;
  let nobody: Awaited<ReturnType<typeof newAccount>>;

  beforeAll(async () => {
    const alice = await newAccount(app, "alice");
    bob = await newAccount(app, "bob");
    const carol = await newAccount(app, "carol");
    nobody = await newAccount(app, "nobody");
    // bob buys 2.000 SIM @ 10.00 from alice, then sells 1.000 @ 12.00 to carol
    expect((await post("/v1/orders", order(S, "sell", "10.00", "2.000"), alice.auth)).statusCode).toBe(201);
    expect((await post("/v1/orders", order(S, "buy", "10.00", "2.000"), bob.auth)).statusCode).toBe(201);
    expect((await post("/v1/orders", order(S, "buy", "12.00", "1.000"), carol.auth)).statusCode).toBe(201);
    expect((await post("/v1/orders", order(S, "sell", "12.00", "1.000"), bob.auth)).statusCode).toBe(201);
  });

  it("requires auth", async () => {
    expect((await get("/v1/portfolio/positions")).statusCode).toBe(401);
    expect((await get("/v1/portfolio/risk")).statusCode).toBe(401);
  });

  it("computes FIFO cost basis and P&L from the account's own fills", async () => {
    const r = await get("/v1/portfolio/positions", bob.auth);
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.simulation).toBe(true);
    expect(body.method).toBe("FIFO");
    const p = body.positions.find((x: { symbol: string }) => x.symbol === S);
    expect(p).toMatchObject({
      openQuantity: "1.000",
      costBasis: "10.00",
      averageCost: "10.00",
      mark: "12.00",
      marketValue: "12.00",
      realizedPnl: "2.00",
      unrealizedPnl: "2.00",
      untrackedSoldQuantity: "0.000",
    });
    expect(p.lots).toEqual([{ price: "10.00", quantity: "1.000" }]);
    expect(body.totals).toMatchObject({ realizedPnl: "2.00", unrealizedPnl: "2.00" });
  });

  it("scopes positions to the caller", async () => {
    const r = await get("/v1/portfolio/positions", nobody.auth);
    expect(r.json().positions).toEqual([]);
    expect(r.json().totals.realizedPnl).toBe("0.00");
  });

  it("reports concentration, drawdown and alerts, and honours limit overrides", async () => {
    const r = await get("/v1/portfolio/risk", bob.auth);
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.simulation).toBe(true);
    const shares = (body.holdings as Array<{ shareBps: number }>).reduce((s, h) => s + h.shareBps, 0);
    expect(shares).toBe(10_000);
    expect(body.drawdown.max).toBe("0.00"); // only gains so far
    expect(body.drawdown.points).toBeGreaterThan(0);
    expect(body.alerts).toBeInstanceOf(Array);
    const strict = await get("/v1/portfolio/risk?maxPositionBps=0&maxExposureBps=0", bob.auth);
    const codes = (strict.json().alerts as Array<{ code: string; level: string }>).filter((a) => a.level === "breach").map((a) => a.code);
    expect(codes).toContain("EXPOSURE");
    expect(strict.json().limits.maxPositionBps).toBe(0);
  });

  it("an account with no trades has an empty drawdown curve", async () => {
    const r = await get("/v1/portfolio/risk", nobody.auth);
    expect(r.json().drawdown).toMatchObject({ points: 0, max: "0.00", bps: 0 });
  });

  it("validates limit overrides", async () => {
    expect((await get("/v1/portfolio/risk?maxPositionBps=99999", bob.auth)).statusCode).toBe(400);
    expect((await get("/v1/portfolio/risk?bogus=1", bob.auth)).statusCode).toBe(400);
    expect((await get("/v1/portfolio/risk?minCash=1.234", bob.auth)).statusCode).toBe(400);
  });
});

describe("route quote", () => {
  beforeAll(async () => {
    const mm = await newAccount(app, "mm");
    await post("/v1/orders", order(S, "sell", "20.00", "1.000"), mm.auth);
    await post("/v1/orders", order(S, "sell", "20.50", "1.000"), mm.auth);
    await post("/v1/orders", order(S, "buy", "19.00", "1.000"), mm.auth);
  });

  it("is public, conserves quantity and never costs more than the Counterpoint book alone", async () => {
    for (const side of ["buy", "sell"]) {
      const r = await get(`/v1/route/quote?symbol=${S}&side=${side}&quantity=5.000`);
      expect(r.statusCode).toBe(200);
      const b = r.json();
      expect(b.simulation).toBe(true);
      const sum = b.slices.reduce((s: number, x: { quantity: string }) => s + Math.round(Number(x.quantity) * 1000), 0);
      expect(sum + Math.round(Number(b.unfilled) * 1000)).toBe(5000);
      expect(Math.round(Number(b.routed) * 1000)).toBe(sum);
      expect(b.venuesConsidered.map((v: { venue: string }) => v.venue)).toContain("COUNTERPOINT");
      if (b.improvement !== null) expect(Number(b.improvement)).toBeGreaterThanOrEqual(0);
    }
  });

  it("validates input", async () => {
    expect((await get(`/v1/route/quote?symbol=${S}&side=buy`)).statusCode).toBe(400);
    expect((await get(`/v1/route/quote?symbol=NOPE&side=buy&quantity=1.000`)).statusCode).toBe(404);
    expect((await get(`/v1/route/quote?symbol=${S}&side=buy&quantity=0.050`)).statusCode).toBe(422);
    expect((await get(`/v1/route/quote?symbol=${S}&side=buy&quantity=1.0001`)).statusCode).toBe(422);
    expect((await get(`/v1/route/quote?symbol=${S}&side=buy&quantity=1.000&x=1`)).statusCode).toBe(400);
  });
});
