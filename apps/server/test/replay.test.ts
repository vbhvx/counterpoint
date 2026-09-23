/** Session replay over the Postgres log (FR-6, INV-7). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { freshPool, newAccount, order, startApp } from "./helpers.js";

let pool: Pool;
let app: App;

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool, { writer: { snapshotEvery: 40 } });
  const a = await newAccount(app, "r1");
  const b = await newAccount(app, "r2");
  for (let i = 0; i < 120; i++) {
    await app.fastify.inject({ method: "POST", url: "/v1/orders", headers: (i % 2 ? a : b).auth, payload: order("SIM-CRD", i % 2 ? "buy" : "sell", (99 + (i % 4)).toFixed(2), "0.500") });
  }
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

describe("replay API", () => {
  it("range lists the log and snapshots", async () => {
    const r = (await app.fastify.inject({ method: "GET", url: "/v1/replay/range" })).json();
    expect(r.minSeq).toBe(1);
    expect(r.maxSeq).toBe(app.writer.exchange.seq);
    expect(r.snapshots.length).toBeGreaterThan(0);
  });

  it("verify: live hash == full replay hash == snapshot+tail hash", async () => {
    const r = (await app.fastify.inject({ method: "POST", url: "/v1/replay/verify" })).json();
    expect(r.equal).toBe(true);
    expect(r.liveHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r.fullReplayHash).toBe(r.liveHash);
    expect(r.snapshotReplayHash).toBe(r.liveHash);
    expect(r.snapshotSeq).toBeGreaterThan(0);
    expect(r.invariantViolations).toBe(0);
  });

  it("frames step through a session and end at the live book", async () => {
    const max = app.writer.exchange.seq;
    const r = (await app.fastify.inject({ method: "GET", url: `/v1/replay/frames?symbol=SIM-CRD&fromSeq=1&toSeq=${max}&depth=50&maxFrames=2000` })).json();
    expect(r.frames.length).toBeGreaterThanOrEqual(120);
    expect(r.frames.some((f: { trades: unknown[] }) => f.trades.length > 0)).toBe(true);
    const last = r.frames[r.frames.length - 1];
    const book = (await app.fastify.inject({ method: "GET", url: "/v1/markets/SIM-CRD/book?depth=50" })).json();
    expect(last.bids).toEqual(book.bids);
    expect(last.asks).toEqual(book.asks);
    // replaying a middle window starts from the state at fromSeq-1
    const mid = (await app.fastify.inject({ method: "GET", url: `/v1/replay/frames?symbol=SIM-CRD&fromSeq=${max - 10}&toSeq=${max}&depth=50` })).json();
    expect(mid.frames[mid.frames.length - 1].bids).toEqual(book.bids);
  });

  it("rejects oversized ranges", async () => {
    const r = await app.fastify.inject({ method: "GET", url: "/v1/replay/frames?symbol=SIM-CRD&fromSeq=1&toSeq=999999" });
    expect(r.statusCode).toBe(400);
  });
});
