/**
 * Session replay (FR-6) over the Postgres log.
 *
 * - frames(): rebuild the engine just before `fromSeq` (snapshot + replay), then step through the
 *   commands one at a time and record the book and trades after each one that touched the symbol.
 * - verify(): rebuild from seq 0 with no snapshot and from the latest snapshot, and compare both
 *   hashes with the live engine at the same seq (INV-7).
 */
import { replayAsync } from "@counterpoint/engine";
import type pg from "pg";
import { LogStore } from "./db/store.js";
import { fmtPrice, fmtQty, tradeJson } from "./fmt.js";
import { recoverExchange, type Writer } from "./writer.js";

export const MAX_REPLAY_SPAN = 20_000;

export async function replayRange(pool: pg.Pool) {
  const r = await pool.query<{ min: string | null; max: string | null; first: string | null; last: string | null }>(
    "SELECT min(seq)::text AS min, max(seq)::text AS max, min(ts_ms)::text AS first, max(ts_ms)::text AS last FROM commands",
  );
  const s = await pool.query<{ seq: string }>("SELECT seq FROM snapshots ORDER BY seq DESC LIMIT 20");
  const row = r.rows[0]!;
  return {
    minSeq: Number(row.min ?? 0),
    maxSeq: Number(row.max ?? 0),
    firstTs: row.first ? Number(row.first) : null,
    lastTs: row.last ? Number(row.last) : null,
    snapshots: s.rows.map((x) => Number(x.seq)),
  };
}

export async function replayFrames(store: LogStore, symbol: string, fromSeq: number, toSeq: number, depth: number, maxFrames: number) {
  const { ex } = await recoverExchange(store, { toSeq: Math.max(0, fromSeq - 1) });
  const frames: Array<{
    seq: number;
    ts: number;
    command: string;
    bids: Array<[string, string]>;
    asks: Array<[string, string]>;
    trades: ReturnType<typeof tradeJson>[];
    events: string[];
  }> = [];
  let truncated = false;
  await replayAsync(store.commands(ex.seq, toSeq), {
    from: ex.snapshot(),
    onApply: (r, live) => {
      const m = live.market(symbol);
      if (!m) return;
      const relevant = r.events.some((e) =>
        "symbol" in e ? e.symbol === symbol : e.type === "Trade" ? e.trade.symbol === symbol : e.type === "OrderAccepted" ? e.order.symbol === symbol : false,
      );
      if (!relevant) return;
      if (frames.length >= maxFrames) {
        truncated = true;
        return;
      }
      const d = live.depth(symbol, depth);
      frames.push({
        seq: r.seq,
        ts: r.events[0]?.ts ?? 0,
        command: r.events.find((e) => e.type === "OrderAccepted" || e.type === "OrderRejected" || e.type === "OrderCanceled")?.type ?? r.events[0]?.type ?? "",
        bids: d.bids.map(([p, q]) => [fmtPrice(m, p), fmtQty(m, q)]),
        asks: d.asks.map(([p, q]) => [fmtPrice(m, p), fmtQty(m, q)]),
        trades: r.events.flatMap((e) => (e.type === "Trade" ? [tradeJson(m, e.trade)] : [])),
        events: r.events.map((e) => e.type),
      });
    },
  });
  return { symbol, fromSeq, toSeq, frames, truncated };
}

export async function verifyReplay(store: LogStore, writer: Writer) {
  // Capture the live hash at a committed seq, then rebuild that same seq two ways.
  const live = await writer.atCommitted((ex) => ({ seq: ex.seq, hash: ex.stateHash() }));
  const t0 = performance.now();
  const full = await recoverExchange(store, { useSnapshot: false, toSeq: live.seq });
  const t1 = performance.now();
  const snap = await recoverExchange(store, { useSnapshot: true, toSeq: live.seq });
  const t2 = performance.now();
  return {
    seq: live.seq,
    liveHash: live.hash,
    fullReplayHash: full.report.hash,
    snapshotReplayHash: snap.report.hash,
    snapshotSeq: snap.report.snapshotSeq,
    equal: live.hash === full.report.hash && live.hash === snap.report.hash,
    fullReplayMs: Math.round(t1 - t0),
    snapshotReplayMs: Math.round(t2 - t1),
    invariantViolations: full.report.violations,
  };
}
