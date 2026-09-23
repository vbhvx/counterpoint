/**
 * Crash recovery (NFR-2, INV-7).
 *  1. Restart: state after reopening the log == state before (hash), via snapshot + tail.
 *  2. Commit failure mid-batch: the engine is rebuilt from the log, unacked commands are rejected,
 *     and nothing acknowledged is lost.
 *  3. kill -9 drill: a real server process is SIGKILLed under load and restarted; every order the
 *     client saw acknowledged is present, and full replay reproduces the recovered hash.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkInvariants } from "@counterpoint/engine";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { recoverExchange } from "../src/writer.js";
import { DATABASE_URL, freshPool, newAccount, order, sleep, startApp } from "./helpers.js";

const here = dirname(fileURLToPath(import.meta.url));
let pool: Pool;

beforeAll(async () => {
  pool = await freshPool();
});
afterAll(async () => {
  await pool.end();
});

async function load(app: App, n: number): Promise<void> {
  const a = await newAccount(app, "x");
  const b = await newAccount(app, "y");
  const reqs = [];
  for (let i = 0; i < n; i++) {
    const who = i % 2 ? a : b;
    reqs.push(
      app.fastify.inject({ method: "POST", url: "/v1/orders", headers: who.auth, payload: order("SIM-CRD", i % 2 ? "buy" : "sell", (98 + (i % 5)).toFixed(2), "0.200") }),
    );
  }
  await Promise.all(reqs);
}

describe("recovery", () => {
  it("restart restores the identical state from snapshot + tail replay", async () => {
    let app = await startApp(pool, { writer: { snapshotEvery: 50 } });
    await load(app, 300);
    const before = await app.writer.atCommitted((ex) => ({ seq: ex.seq, hash: ex.stateHash() }));
    await app.close();

    app = await startApp(pool, { writer: { snapshotEvery: 50 } });
    expect(app.writer.lastRecovery.snapshotSeq).toBeGreaterThan(0);
    expect(app.writer.lastRecovery.snapshotVerified).toBe(true);
    expect(app.writer.exchange.seq).toBe(before.seq);
    expect(app.writer.exchange.stateHash()).toBe(before.hash);
    const full = await recoverExchange(app.store, { useSnapshot: false });
    expect(full.report.hash).toBe(before.hash);
    expect(full.report.violations).toBe(0);
    await app.close();
  });

  it("a corrupted snapshot is detected by hash and ignored (full replay instead)", async () => {
    await pool.query("UPDATE snapshots SET state = jsonb_set(state, '{nextOrderId}', '999999') WHERE seq = (SELECT max(seq) FROM snapshots)");
    const r = await recoverExchange(new (await import("../src/db/store.js")).LogStore(pool));
    expect(r.report.snapshotVerified).toBe(false);
    expect(r.report.snapshotSeq).toBe(0);
    const good = await recoverExchange(new (await import("../src/db/store.js")).LogStore(pool), { useSnapshot: false });
    expect(r.report.hash).toBe(good.report.hash);
  });

  it("a commit that fails mid-transaction rolls back entirely, rebuilds from the log, and loses nothing acknowledged", async () => {
    const app = await startApp(pool);
    const acct = await newAccount(app, "faulty");
    const place = (i: number) =>
      app.fastify.inject({ method: "POST", url: "/v1/orders", headers: acct.auth, payload: order("SIM-CRD", "buy", "10.00", "1.000", { clientOrderId: `f-${i}` }) });
    const ok1 = await Promise.all([0, 1, 2].map(place));
    expect(ok1.every((r) => r.statusCode === 201)).toBe(true);

    // Fault: events are inserted LAST in the commit transaction, after commands, orders, ledger
    // and balances. Make that final insert fail, so the transaction dies half-written.
    await pool.query("ALTER TABLE events ADD CONSTRAINT injected_fault CHECK (type <> 'OrderAccepted') NOT VALID");
    const failed = await Promise.all([3, 4, 5, 6, 7].map(place));
    expect(failed.every((r) => r.statusCode === 500)).toBe(true);
    await pool.query("ALTER TABLE events DROP CONSTRAINT injected_fault");
    expect(app.writer.metrics.commitFailures).toBeGreaterThan(0);

    // nothing from the failed transactions is visible anywhere
    const cmds = await pool.query("SELECT count(*)::int AS n FROM commands WHERE type = 'PlaceOrder' AND account_id = $1", [acct.accountId]);
    expect(cmds.rows[0].n).toBe(3);
    const ords = await pool.query("SELECT count(*)::int AS n FROM orders WHERE account_id = $1", [acct.accountId]);
    expect(ords.rows[0].n).toBe(3);
    // the in-memory engine was rebuilt from the log, so it agrees with a fresh full replay
    const fromLog = await recoverExchange(app.store, { useSnapshot: false });
    expect(await app.writer.atCommitted((ex) => ex.stateHash())).toBe(fromLog.report.hash);
    expect(app.writer.exchange.getOrderByClientId(acct.accountId, "f-3")).toBeUndefined();
    expect(app.writer.exchange.ledger.reserved(acct.accountId, "CRD")).toBe(3000n);

    // the client retries the failed ones with the same ids: each accepted exactly once
    const retried = await Promise.all([3, 4, 5, 6, 7].map(place));
    expect(retried.every((r) => r.statusCode === 201)).toBe(true);
    expect((await Promise.all([3, 4].map(place))).every((r) => r.statusCode === 200)).toBe(true);
    expect(checkInvariants(app.writer.exchange)).toEqual([]);
    await app.close();
  });
});

describe("kill -9 drill (separate process)", () => {
  const serverEntry = join(here, "../src/main.ts");
  let child: ChildProcess | null = null;
  const port = 18_000 + Math.floor(Math.random() * 2000);

  function startServer(): Promise<ChildProcess> {
    return new Promise((resolve, reject) => {
      const p = spawn(process.execPath, ["--import", "tsx", serverEntry], {
        env: { ...process.env, DATABASE_URL, PORT: String(port), SNAPSHOT_EVERY: "200", RATE_LIMIT_PER_MIN: "1000000", ACCOUNTS_PER_HOUR: "1000", WEB_ROOT: "/nonexistent" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      const onData = (d: Buffer) => {
        out += d.toString();
        if (out.includes('"msg":"listening"')) resolve(p);
      };
      p.stdout!.on("data", onData);
      p.stderr!.on("data", (d) => (out += d.toString()));
      p.on("exit", (code) => reject(new Error(`server exited ${code}: ${out.slice(-2000)}`)));
    });
  }

  afterAll(() => {
    if (child && child.exitCode === null) child.kill("SIGKILL");
  });

  it("acknowledged orders survive SIGKILL under load; recovered hash == full replay hash", async () => {
    await pool.query("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
    child = await startServer();
    const base = `http://127.0.0.1:${port}`;
    const mk = async (name: string) => {
      const r = await fetch(`${base}/v1/accounts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) });
      return (await r.json()) as { accountId: string; apiKey: string };
    };
    const accts = await Promise.all(["k1", "k2", "k3", "k4"].map(mk));
    const acked: Array<{ accountId: string; cid: string; id: string }> = [];
    let sent = 0;
    let stop = false;
    const worker = async (w: number) => {
      const a = accts[w % accts.length]!;
      for (let i = 0; !stop; i++) {
        const cid = `kill-${w}-${i}`;
        sent++;
        try {
          const r = await fetch(`${base}/v1/orders`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${a.apiKey}` },
            body: JSON.stringify(order("SIM-CRD", i % 2 ? "buy" : "sell", (97 + ((i * 3 + w) % 7)).toFixed(2), "0.100", { clientOrderId: cid })),
          });
          if (r.status === 201 || r.status === 200) {
            const j = (await r.json()) as { order: { id: string } };
            acked.push({ accountId: a.accountId, cid, id: j.order.id });
          }
        } catch {
          return; // connection died with the server
        }
      }
    };
    const workers = Array.from({ length: 16 }, (_, w) => worker(w));
    await sleep(1500);
    child.kill("SIGKILL"); // no graceful shutdown, mid-batch
    stop = true;
    await Promise.all(workers);
    await new Promise((r) => (child!.exitCode !== null || child!.signalCode ? r(null) : child!.once("exit", r)));
    expect(acked.length).toBeGreaterThan(50);

    // restart and recover
    child = await startServer();
    const stats = (await (await fetch(`${base}/v1/stats`)).json()) as { seq: number; lastRecovery: { hash: string; seq: number; violations: number } };
    expect(stats.lastRecovery.violations).toBe(0);

    // every acknowledged order is in the recovered state and in the DB
    const ids = acked.map((a) => a.id);
    const db = await pool.query<{ id: string }>("SELECT id::text FROM orders WHERE id = ANY($1::bigint[])", [ids]);
    expect(db.rows.length).toBe(new Set(ids).size);
    const lost = acked.filter((a) => !db.rows.some((r) => r.id === a.id));
    expect(lost).toEqual([]);

    // full replay from seq 0 (no snapshot) reproduces the recovered hash
    const full = await recoverExchange(new (await import("../src/db/store.js")).LogStore(pool), { useSnapshot: false, toSeq: stats.lastRecovery.seq });
    expect(full.report.hash).toBe(stats.lastRecovery.hash);
    const ledger = await pool.query("SELECT count(*)::int AS n FROM (SELECT tx_id, asset FROM ledger_entries GROUP BY 1, 2 HAVING sum(amount) <> 0) x");
    expect(ledger.rows[0].n).toBe(0);
    console.log(`kill drill: sent=${sent} acked=${acked.length} recoveredSeq=${stats.lastRecovery.seq} recoveryMs=${(stats.lastRecovery as unknown as { ms: number }).ms}`);

    // the restarted server keeps accepting orders, and a retry of an acked id is idempotent
    const a0 = acked[0]!;
    const acct = accts.find((x) => x.accountId === a0.accountId)!;
    const i = Number(a0.cid.split("-")[2]);
    const w = Number(a0.cid.split("-")[1]);
    const retry = await fetch(`${base}/v1/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${acct.apiKey}` },
      body: JSON.stringify(order("SIM-CRD", i % 2 ? "buy" : "sell", (97 + ((i * 3 + w) % 7)).toFixed(2), "0.100", { clientOrderId: a0.cid })),
    });
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { order: { id: string } }).order.id).toBe(a0.id);
    child.kill("SIGTERM");
  });
});
