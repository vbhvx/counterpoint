/**
 * Market data over WebSocket (FR-5): snapshot + delta with gap-free sequence numbers, trades,
 * ticker, candles, the private orders channel, and slow-consumer handling.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { freshPool, listen, newAccount, order, sleep, startApp, WsClient } from "./helpers.js";

let pool: Pool;
let app: App;
let host: string;

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool, { hub: { maxBufferedBytes: 64 * 1024 } });
  host = await listen(app);
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const post = (payload: object, headers: Record<string, string>) => app.fastify.inject({ method: "POST", url: "/v1/orders", payload, headers });

describe("WebSocket market data", () => {
  it("book: snapshot then gap-free deltas that rebuild exactly the REST book", async () => {
    const mm = await newAccount(app, "mm");
    const t = await newAccount(app, "t");
    await post(order("SIM-CRD", "buy", "99.00", "1.000"), mm.auth);
    const c = await WsClient.connect(`ws://${host}/v1/ws`);
    c.send({ op: "subscribe", channel: "book.SIM-CRD" });
    const snap = (await c.next((m) => m.type === "snapshot" && m.ch === "book.SIM-CRD")) as { seq: number; bids: string[][]; asks: string[][] };
    expect(snap.bids).toEqual([["99.00", "1.000"]]);

    const book = { buy: new Map(snap.bids.map(([p, q]) => [p!, q!])), sell: new Map(snap.asks.map(([p, q]) => [p!, q!])) };
    for (let i = 0; i < 30; i++) {
      const side = i % 3 === 0 ? "sell" : "buy";
      await post(order("SIM-CRD", side, (95 + (i % 9)).toFixed(2), "0.300"), i % 2 ? mm.auth : t.auth);
    }
    const restBook = (await app.fastify.inject({ method: "GET", url: "/v1/markets/SIM-CRD/book?depth=500" })).json() as { seq: number; bids: string[][]; asks: string[][] };
    await c.next((m) => m.ch === "book.SIM-CRD" && m.type === "delta" && m.seq === restBook.seq);
    let expected = snap.seq + 1;
    for (const m of c.messages.filter((x) => x.ch === "book.SIM-CRD" && x.type === "delta")) {
      expect(m.seq).toBe(expected++); // no gaps, no duplicates
      for (const [side, p, q] of m.changes as Array<["buy" | "sell", string, string]>) {
        if (/^0\.0+$/.test(q)) book[side].delete(p);
        else book[side].set(p, q);
      }
    }
    const sorted = (mp: Map<string, string>, desc: boolean) => [...mp.entries()].sort((a, b) => (desc ? Number(b[0]) - Number(a[0]) : Number(a[0]) - Number(b[0])));
    expect(sorted(book.buy, true)).toEqual(restBook.bids);
    expect(sorted(book.sell, false)).toEqual(restBook.asks);
    c.close();
  });

  it("trades, ticker and candles stream after a match", async () => {
    const a = await newAccount(app);
    const b = await newAccount(app);
    const c = await WsClient.connect(`ws://${host}/v1/ws`);
    for (const ch of ["trades.ORB-CRD", "ticker.ORB-CRD", "candles.ORB-CRD.1m"]) c.send({ op: "subscribe", channel: ch });
    await c.next((m) => m.ch === "candles.ORB-CRD.1m" && m.type === "snapshot");
    await post(order("ORB-CRD", "sell", "3.10", "4.00"), a.auth);
    await post(order("ORB-CRD", "buy", "3.10", "1.00"), b.auth);
    const tr = await c.next((m) => m.ch === "trades.ORB-CRD" && m.type === "trade");
    expect(tr).toMatchObject({ price: "3.10", quantity: "1.00", takerSide: "buy", seq: 1 });
    const tk = await c.next((m) => m.ch === "ticker.ORB-CRD" && m.type === "ticker" && m.last === "3.10");
    expect(tk).toMatchObject({ bestAsk: "3.10", bestAskQty: "3.00", last: "3.10" });
    const cd = await c.next((m) => m.ch === "candles.ORB-CRD.1m" && m.type === "candle");
    expect(cd.candle).toMatchObject({ o: "3.10", h: "3.10", l: "3.10", c: "3.10", v: "1.00", n: 1 });
    c.close();
  });

  it("private orders channel requires auth and only carries the caller's orders and balances", async () => {
    const a = await newAccount(app);
    const b = await newAccount(app);
    const c = await WsClient.connect(`ws://${host}/v1/ws`);
    c.send({ op: "subscribe", channel: "orders" });
    expect(await c.next((m) => m.type === "error")).toMatchObject({ code: "UNAUTHORIZED" });
    c.send({ op: "auth", apiKey: a.apiKey });
    await c.next((m) => m.type === "authenticated");
    c.send({ op: "subscribe", channel: "orders" });
    await c.next((m) => m.type === "subscribed");
    await post(order("SIM-CRD", "buy", "20.00", "1.000"), b.auth); // someone else's
    const mine = (await post(order("SIM-CRD", "buy", "21.00", "1.000"), a.auth)).json().order;
    const upd = await c.next((m) => m.type === "order");
    expect((upd.order as { id: string }).id).toBe(mine.id);
    const bal = await c.next((m) => m.type === "balance" && m.asset === "CRD");
    expect(bal).toMatchObject({ reserved: "21.00" });
    await sleep(50);
    expect(c.messages.filter((m) => m.type === "order")).toHaveLength(1);
    c.close();
  });

  it("rejects unknown channels and malformed messages", async () => {
    const c = await WsClient.connect(`ws://${host}/v1/ws`);
    c.send({ op: "subscribe", channel: "book.NOPE" });
    expect(await c.next((m) => m.type === "error")).toMatchObject({ code: "UNKNOWN_CHANNEL" });
    c.ws.send("not json");
    expect(await c.next((m) => m.code === "BAD_MESSAGE")).toBeTruthy();
    c.close();
  });

  it("a slow consumer is disconnected (bounded buffer) while fast consumers keep streaming", async () => {
    const mm = await newAccount(app, "flood");
    const slow = await WsClient.connect(`ws://${host}/v1/ws`);
    const fast = await WsClient.connect(`ws://${host}/v1/ws`);
    slow.send({ op: "subscribe", channel: "book.SIM-CRD" });
    fast.send({ op: "subscribe", channel: "book.SIM-CRD" });
    await slow.next((m) => m.type === "snapshot");
    await fast.next((m) => m.type === "snapshot");
    // Stop reading on the slow client's socket so the server-side buffer fills up.
    (slow.ws as unknown as { _socket: { pause(): void } })._socket.pause();
    const before = app.hub.stats.slowConsumerDisconnects;
    // ~400 resting levels make each book snapshot ~10 KB
    await Promise.all(Array.from({ length: 400 }, (_, i) => post(order("SIM-CRD", "buy", (1 + i / 10).toFixed(2), "0.100"), mm.auth)));
    // Ask for snapshots faster than the paused client reads: kernel buffers fill first, then the
    // server-side buffer grows past the bound and the hub drops the client.
    for (let round = 0; round < 200 && app.hub.stats.slowConsumerDisconnects === before; round++) {
      for (let k = 0; k < 200; k++) slow.ws.send(JSON.stringify({ op: "subscribe", channel: "book.SIM-CRD" }));
      await sleep(10);
    }
    expect(app.hub.stats.slowConsumerDisconnects).toBeGreaterThan(before);
    // the fast client is unaffected and still receives deltas
    const n = fast.messages.length;
    await post(order("SIM-CRD", "buy", "0.50", "3.000"), mm.auth); // notional 1.50 >= min 1.00
    await fast.next((m) => m.type === "delta" && fast.messages.indexOf(m) >= n);
    expect(fast.closed).toBe(false);
    fast.close();
    slow.ws.terminate();
  });
});
