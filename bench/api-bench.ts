/**
 * End-to-end benchmark: HTTP POST /v1/orders -> validation -> auth -> single writer ->
 * Postgres group commit -> response. Latency is measured at the client, so it includes the
 * durable COMMIT (an order is only acknowledged once it is in the log).
 *
 *   BENCH_DATABASE_URL=postgres://...  npm run bench:api -- [concurrency=64] [seconds=20]
 *
 * The database named in BENCH_DATABASE_URL is WIPED. The server runs as a separate process.
 */
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));
const url = process.env.BENCH_DATABASE_URL;
if (!url) throw new Error("BENCH_DATABASE_URL is required (it will be wiped)");
const C = Number(process.argv[2] ?? 64);
const SECONDS = Number(process.argv[3] ?? 20);
const PORT = 18_949;

const pool = new pg.Pool({ connectionString: url, max: 1 });
await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
await pool.end();

const server = spawn(process.execPath, ["--import", "tsx", join(here, "../apps/server/src/main.ts")], {
  env: { ...process.env, DATABASE_URL: url, PORT: String(PORT), RATE_LIMIT_PER_MIN: "100000000", ACCOUNTS_PER_HOUR: "100000", WEB_ROOT: "/nonexistent", SNAPSHOT_EVERY: "20000" },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise<void>((res) => server.stdout!.on("data", (d: Buffer) => d.toString().includes('"listening"') && res()));
const base = `http://127.0.0.1:${PORT}`;

const accounts = await Promise.all(
  Array.from({ length: Math.max(C, 2) }, async (_, i) => {
    const r = await fetch(`${base}/v1/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `bench${i}`, kind: "bot" }) });
    return ((await r.json()) as { apiKey: string }).apiKey;
  }),
);

const lat: number[] = [];
let ok = 0;
let rejected = 0;
let errors = 0;
let trades = 0;
let cancels = 0;
const end = performance.now() + SECONDS * 1000;
let n = 0;
async function worker(w: number) {
  const key = accounts[w % accounts.length]!;
  const resting: string[] = [];
  while (performance.now() < end) {
    const i = n++;
    const side = i % 2 ? "buy" : "sell";
    // buys 99.90-100.20 and sells 99.80-100.10: most orders cross and trade, some rest
    const price = (side === "buy" ? 99.9 + (i % 4) / 10 : 99.8 + (i % 4) / 10).toFixed(2);
    const body = JSON.stringify({ symbol: "SIM-CRD", clientOrderId: `b-${w}-${i}`, side, type: "limit", price, quantity: "0.100" });
    const s = performance.now();
    try {
      const r = await fetch(`${base}/v1/orders`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body });
      const j = (await r.json()) as { order?: { filled: string } };
      lat.push(performance.now() - s);
      if (r.status === 201) {
        ok++;
        if (j.order && j.order.filled !== "0.000") trades++;
        const o = j.order as { id: string; state: string } | undefined;
        if (o && (o.state === "NEW" || o.state === "PARTIAL")) {
          resting.push(o.id);
          if (resting.length > 20) {
            // keep each worker's resting orders bounded: cancel the oldest (also timed)
            const id = resting.shift()!;
            const c0 = performance.now();
            const cr = await fetch(`${base}/v1/orders/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${key}` } });
            await cr.arrayBuffer();
            lat.push(performance.now() - c0);
            cancels++;
          }
        }
      } else if (r.status === 422) rejected++;
      else errors++;
    } catch {
      errors++;
    }
  }
}
const t0 = performance.now();
await Promise.all(Array.from({ length: C }, (_, w) => worker(w)));
const secs = (performance.now() - t0) / 1000;
const stats = (await (await fetch(`${base}/v1/stats`)).json()) as { writer: { batches: number; commands: number }; seq: number };
const verify = (await (await fetch(`${base}/v1/replay/verify`, { method: "POST" })).json()) as { equal: boolean; fullReplayMs: number; seq: number };
server.kill("SIGTERM");

lat.sort((a, b) => a - b);
const q = (p: number) => +lat[Math.min(lat.length - 1, Math.floor(p * lat.length))]!.toFixed(2);
console.log(
  JSON.stringify(
    {
      concurrency: C,
      seconds: +secs.toFixed(1),
      requests: lat.length,
      accepted: ok,
      rejected,
      errors,
      ordersThatTradedOnArrival: trades,
      cancels,
      throughputRequestsPerSec: Math.round(lat.length / secs),
      latencyMs: { p50: q(0.5), p90: q(0.9), p99: q(0.99), max: q(1) },
      avgCommandsPerCommit: +(stats.writer.commands / stats.writer.batches).toFixed(1),
      logSeq: stats.seq,
      replayVerify: { equal: verify.equal, fullReplayMs: verify.fullReplayMs },
    },
    null,
    2,
  ),
);
