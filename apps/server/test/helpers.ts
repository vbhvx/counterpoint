import { WebSocket } from "ws";
import { resetDatabase } from "../src/db/migrate.js";
import { createPool, type Pool } from "../src/db/pool.js";
import { buildApp, type App, type AppOptions } from "../src/http/app.js";

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? ""; // never DATABASE_URL: tests wipe the database
if (!DATABASE_URL) throw new Error("set TEST_DATABASE_URL to a throwaway Postgres database (it is wiped)");

export async function freshPool(): Promise<Pool> {
  const pool = createPool(DATABASE_URL, 10);
  await resetDatabase(pool);
  return pool;
}

export async function startApp(pool: Pool, opts: Partial<AppOptions> = {}): Promise<App> {
  return buildApp({ pool, adminToken: "test-admin", rateLimitPerMinute: 100_000, accountsPerHourPerIp: 10_000, ...opts });
}

export async function newAccount(app: App, name = "tester"): Promise<{ accountId: string; apiKey: string; auth: { authorization: string } }> {
  const r = await app.fastify.inject({ method: "POST", url: "/v1/accounts", payload: { name } });
  if (r.statusCode !== 201) throw new Error(`account: ${r.statusCode} ${r.body}`);
  const body = r.json() as { accountId: string; apiKey: string };
  return { ...body, auth: { authorization: `Bearer ${body.apiKey}` } };
}

let cid = 0;
export function order(symbol: string, side: "buy" | "sell", price: string | null, quantity: string, extra: Record<string, unknown> = {}) {
  return {
    symbol,
    clientOrderId: `t-${process.pid}-${++cid}`,
    side,
    type: price === null ? "market" : "limit",
    ...(price === null ? {} : { price }),
    quantity,
    ...extra,
  };
}

/** WebSocket client that buffers messages and lets tests await specific ones. */
export class WsClient {
  messages: Array<Record<string, unknown>> = [];
  private waiters: Array<{ pred: (m: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }> = [];
  closed = false;
  closeCode: number | null = null;
  constructor(readonly ws: WebSocket) {
    ws.on("message", (d) => {
      const m = JSON.parse(d.toString()) as Record<string, unknown>;
      this.messages.push(m);
      this.waiters = this.waiters.filter((w) => (w.pred(m) ? (w.resolve(m), false) : true));
    });
    ws.on("close", (code) => {
      this.closed = true;
      this.closeCode = code;
    });
  }
  static async connect(url: string): Promise<WsClient> {
    const ws = new WebSocket(url);
    const c = new WsClient(ws);
    await new Promise<void>((res, rej) => {
      ws.once("open", () => res());
      ws.once("error", rej);
    });
    await c.next((m) => m.type === "hello");
    return c;
  }
  send(m: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(m));
  }
  next(pred: (m: Record<string, unknown>) => boolean, timeoutMs = 5000): Promise<Record<string, unknown>> {
    const hit = this.messages.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout waiting for ws message")), timeoutMs);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(t), resolve(m)) });
    });
  }
  close(): void {
    this.ws.close();
  }
}

export async function listen(app: App): Promise<string> {
  await app.fastify.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.fastify.server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  return `127.0.0.1:${addr.port}`;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
