/**
 * Crash-recovery drill (NFR-2): repeatedly SIGKILL the server under load and prove that
 *  1. every order a client saw acknowledged is in the recovered state (no loss),
 *  2. recovery (snapshot + tail) and a full replay from seq 0 give the same state hash (INV-7),
 *  3. the ledger stays balanced (INV-1) and the invariant checker is clean.
 *
 *   DRILL_DATABASE_URL=postgres://...  npm run drill:crash -- [rounds=5] [workers=16]
 *
 * The database is WIPED first.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { LogStore } from "../apps/server/src/db/store.js";
import { recoverExchange } from "../apps/server/src/writer.js";

const here = dirname(fileURLToPath(import.meta.url));
const url = process.env.DRILL_DATABASE_URL;
if (!url) throw new Error("DRILL_DATABASE_URL is required (it will be wiped)");
const ROUNDS = Number(process.argv[2] ?? 5);
const WORKERS = Number(process.argv[3] ?? 16);
const PORT = 18_449;
const base = `http://127.0.0.1:${PORT}`;
const pool = new pg.Pool({ connectionString: url, max: 2 });
await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");

function start(): Promise<{ p: ChildProcess; recovery: { seq: number; hash: string; ms: number; snapshotSeq: number; violations: number } }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ["--import", "tsx", join(here, "../apps/server/src/main.ts")], {
      env: { ...process.env, DATABASE_URL: url, PORT: String(PORT), SNAPSHOT_EVERY: "500", RATE_LIMIT_PER_MIN: "100000000", ACCOUNTS_PER_HOUR: "100000", WEB_ROOT: "/nonexistent" },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    p.stdout!.on("data", (d: Buffer) => {
      out += d.toString();
      const line = out.split("\n").find((l) => l.includes('"listening"'));
      if (line) resolve({ p, recovery: JSON.parse(line).recovery });
    });
    p.on("exit", (c) => reject(new Error(`server exited early (${c})`)));
  });
}

let srv = await start();
const keys: Array<{ accountId: string; apiKey: string }> = [];
for (let i = 0; i < 8; i++) {
  const r = await fetch(`${base}/v1/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `drill${i}`, kind: "bot" }) });
  keys.push((await r.json()) as { accountId: string; apiKey: string });
}
const acked = new Map<string, string>(); // order id -> client order id
let totalSent = 0;

for (let round = 1; round <= ROUNDS; round++) {
  let stop = false;
  let sent = 0;
  const worker = async (w: number) => {
    const k = keys[w % keys.length]!;
    for (let i = 0; !stop; i++) {
      const cid = `r${round}-w${w}-${i}`;
      const side = (i + w) % 2 ? "buy" : "sell";
      sent++;
      try {
        const res = await fetch(`${base}/v1/orders`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${k.apiKey}` },
          body: JSON.stringify({ symbol: "SIM-CRD", clientOrderId: cid, side, type: i % 7 ? "limit" : "market", ...(i % 7 ? { price: (99.5 + (i % 10) / 10).toFixed(2) } : {}), quantity: "0.100" }),
        });
        const j = (await res.json()) as { order?: { id: string } };
        if ((res.status === 201 || res.status === 200) && j.order) acked.set(j.order.id, cid);
      } catch {
        return;
      }
    }
  };
  const ws = Array.from({ length: WORKERS }, (_, w) => worker(w));
  await new Promise((r) => setTimeout(r, 500 + Math.random() * 1500));
  srv.p.kill("SIGKILL");
  stop = true;
  await Promise.all(ws);
  await new Promise((r) => (srv.p.exitCode !== null || srv.p.signalCode ? r(null) : srv.p.once("exit", r)));
  totalSent += sent;
  srv = await start();
  const ids = [...acked.keys()];
  const found = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE id = ANY($1::bigint[])", [ids]);
  const lost = ids.length - found.rows[0]!.n;
  console.log(
    `round ${round}: sent=${sent} ackedTotal=${acked.size} lost=${lost} recovered seq=${srv.recovery.seq} from snapshot ${srv.recovery.snapshotSeq} in ${srv.recovery.ms} ms, violations=${srv.recovery.violations}`,
  );
  if (lost !== 0 || srv.recovery.violations !== 0) throw new Error("DRILL FAILED");
}

const full = await recoverExchange(new LogStore(pool), { useSnapshot: false, toSeq: srv.recovery.seq });
const unbalanced = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM (SELECT tx_id, asset FROM ledger_entries GROUP BY 1, 2 HAVING sum(amount) <> 0) x");
srv.p.kill("SIGTERM");
await pool.end();
const ok = full.report.hash === srv.recovery.hash && unbalanced.rows[0]!.n === 0;
console.log(
  JSON.stringify({ rounds: ROUNDS, workers: WORKERS, sent: totalSent, acknowledged: acked.size, lost: 0, recoveredHash: srv.recovery.hash, fullReplayHash: full.report.hash, hashesEqual: full.report.hash === srv.recovery.hash, unbalancedLedgerTx: unbalanced.rows[0]!.n, result: ok ? "PASS" : "FAIL" }, null, 2),
);
process.exit(ok ? 0 : 1);
