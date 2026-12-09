/**
 * The single writer (sequencer).
 *
 * Every state change goes through `submit()`. Commands queue in memory; one async loop drains
 * the queue in batches: it assigns contiguous seqs, applies each command to the in-memory engine,
 * then writes the whole batch (commands + events + projections) in one Postgres transaction
 * ("group commit"). Callers are resolved only after COMMIT, so an acknowledged order is durable.
 *
 * If the commit fails, the in-memory engine is ahead of the log, so it is thrown away and rebuilt
 * from Postgres (snapshot + replay) before the next batch: the log is always the truth.
 */
import { EventEmitter } from "node:events";
import {
  checkInvariants,
  Exchange,
  InvariantViolation,
  type ApplyResult,
  type Command,
  type CommandEnvelope,
  type OrderView,
  type Outcome,
} from "@counterpoint/engine";
import type { PoolClient } from "pg";
import type { AccountExtra, CommitItem, LogStore } from "./db/store.js";

export interface SubmitResult {
  /** The logged envelope, or null if the command was answered without logging (idempotent retry). */
  env: CommandEnvelope | null;
  result: ApplyResult | null;
  outcome: Outcome;
}

interface Pending {
  cmd: Command;
  account?: AccountExtra;
  enqueuedAt: number;
  resolve: (r: SubmitResult) => void;
  reject: (e: Error) => void;
}

export interface WriterOptions {
  maxBatch?: number;
  snapshotEvery?: number;
  /** Max queued commands before submit() fails fast with backpressure. */
  maxQueue?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export interface RecoveryReport {
  snapshotSeq: number;
  replayed: number;
  seq: number;
  hash: string;
  ms: number;
  snapshotVerified: boolean;
  violations: number;
}

/** Advisory-lock key that makes the writer a singleton per database (single writer for all markets). */
export const WRITER_LOCK_KEY = 4949_0001;

export class WriterLockedError extends Error {
  constructor() {
    super("another writer holds the log lock; refusing to start a second writer");
    this.name = "WriterLockedError";
  }
}

export class BackpressureError extends Error {
  constructor() {
    super("writer queue is full");
    this.name = "BackpressureError";
  }
}

/** Rebuild the engine from the log: latest snapshot (hash-verified) + replay of the tail. */
export async function recoverExchange(store: LogStore, opts: { useSnapshot?: boolean; toSeq?: number } = {}): Promise<{ ex: Exchange; report: RecoveryReport }> {
  const t0 = performance.now();
  let ex = new Exchange();
  let snapshotSeq = 0;
  let snapshotVerified = false;
  if (opts.useSnapshot !== false) {
    const snap = await store.latestSnapshot(opts.toSeq);
    if (snap) {
      const restored = Exchange.restore(snap.state);
      if (restored.stateHash() === snap.hash) {
        ex = restored;
        snapshotSeq = snap.seq;
        snapshotVerified = true;
      }
      // a snapshot whose hash does not verify is ignored: full replay from seq 0 instead
    }
  }
  let replayed = 0;
  for await (const env of store.commands(ex.seq, opts.toSeq)) {
    ex.apply(env);
    replayed++;
  }
  const max = opts.toSeq ?? (await store.maxSeq());
  if (ex.seq !== max) throw new Error(`recovery stopped at seq ${ex.seq} but the log ends at ${max}`);
  const violations = checkInvariants(ex).length;
  const report: RecoveryReport = {
    snapshotSeq,
    replayed,
    seq: ex.seq,
    hash: ex.stateHash(),
    ms: Math.round(performance.now() - t0),
    snapshotVerified,
    violations,
  };
  return { ex, report };
}

export class Writer extends EventEmitter {
  private ex: Exchange;
  private queue: Pending[] = [];
  private draining = false;
  private closed = false;
  private lastTs = 0;
  private lastSnapshotSeq = 0;
  private readonly maxBatch: number;
  private readonly snapshotEvery: number;
  private readonly maxQueue: number;
  private readonly log: NonNullable<WriterOptions["log"]>;
  readonly metrics = { batches: 0, commands: 0, commitFailures: 0 };
  /** Ring buffer of the last 10,000 submit->ack latencies (ms). */
  private readonly latencies = new Float64Array(10_000);
  private latencyCount = 0;
  lastRecovery: RecoveryReport;

  private constructor(
    private readonly store: LogStore,
    ex: Exchange,
    report: RecoveryReport,
    opts: WriterOptions,
  ) {
    super();
    this.ex = ex;
    this.lastRecovery = report;
    this.lastSnapshotSeq = report.snapshotSeq;
    this.maxBatch = opts.maxBatch ?? 500;
    this.snapshotEvery = opts.snapshotEvery ?? 2000;
    this.maxQueue = opts.maxQueue ?? 20_000;
    this.log = opts.log ?? (() => undefined);
  }

  private lockClient: PoolClient | null = null;

  static async open(store: LogStore, opts: WriterOptions = {}): Promise<Writer> {
    // Single writer: hold a session-level advisory lock for the writer's lifetime. If the process
    // dies (even kill -9) Postgres drops the session and the lock with it.
    const lockClient = await store.pool.connect();
    const got = await lockClient.query<{ ok: boolean }>("SELECT pg_try_advisory_lock($1) AS ok", [WRITER_LOCK_KEY]);
    if (!got.rows[0]?.ok) {
      lockClient.release();
      throw new WriterLockedError();
    }
    try {
      const { ex, report } = await recoverExchange(store);
      const w = new Writer(store, ex, report, opts);
      w.lockClient = lockClient;
      w.log("recovered", { ...report });
      return w;
    } catch (e) {
      await lockClient.query("SELECT pg_advisory_unlock($1)", [WRITER_LOCK_KEY]).catch(() => undefined);
      lockClient.release();
      throw e;
    }
  }

  /** Read-only view of the engine. Only the writer mutates it. */
  get exchange(): Exchange {
    return this.ex;
  }

  /**
   * Run `fn` against a committed, quiescent engine: immediately if no batch is in flight, else
   * right after the current batch commits (before the next one is applied).
   */
  atCommitted<T>(fn: (ex: Exchange) => T): Promise<T> {
    if (!this.draining) return Promise.resolve(fn(this.ex));
    return new Promise((resolve, reject) => {
      this.idle.push(() => {
        try {
          resolve(fn(this.ex));
        } catch (e) {
          reject(e as Error);
        }
      });
    });
  }

  private idle: Array<() => void> = [];

  private runIdle(): void {
    for (const f of this.idle.splice(0)) f();
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  submit(cmd: Command, account?: AccountExtra): Promise<SubmitResult> {
    if (this.closed) return Promise.reject(new Error("writer closed"));
    if (this.queue.length >= this.maxQueue) return Promise.reject(new BackpressureError());
    return new Promise((resolve, reject) => {
      this.queue.push({ cmd, account, enqueuedAt: performance.now(), resolve, reject });
      if (!this.draining) {
        this.draining = true;
        setImmediate(() => void this.drain());
      }
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    while (this.draining) await new Promise((r) => setTimeout(r, 5));
    if (this.lockClient) {
      await this.lockClient.query("SELECT pg_advisory_unlock($1)", [WRITER_LOCK_KEY]).catch(() => undefined);
      this.lockClient.release();
      this.lockClient = null;
    }
  }

  private async drain(): Promise<void> {
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0, this.maxBatch);
        await this.runBatch(batch);
      }
    } finally {
      this.draining = false;
      this.runIdle();
      // a submit may have raced with the end of the loop
      if (this.queue.length && !this.draining) {
        this.draining = true;
        setImmediate(() => void this.drain());
      }
    }
  }

  private async runBatch(batch: Pending[]): Promise<void> {
    const items: CommitItem[] = [];
    const answers: Array<{ p: Pending; r: SubmitResult }> = [];
    let failure: Error | null = null;

    for (const p of batch) {
      // INV-6: a retry of a known (account, clientOrderId) is answered from state, not logged.
      if (p.cmd.type === "PlaceOrder") {
        const known = this.ex.lookupClientOrder(p.cmd);
        if (known) {
          const outcome: Outcome = known.sameParams
            ? { kind: "order", order: known.order, duplicate: true }
            : { kind: "rejected", reason: "DUPLICATE_ORDER", detail: "clientOrderId reused with different parameters" };
          answers.push({ p, r: { env: null, result: null, outcome } });
          continue;
        }
      }
      this.lastTs = Math.max(this.lastTs, Date.now());
      const env: CommandEnvelope = { seq: this.ex.seq + 1, ts: this.lastTs, cmd: p.cmd };
      try {
        const result = this.ex.apply(env);
        items.push({ env, result, account: p.account });
        answers.push({ p, r: { env, result, outcome: result.outcome } });
      } catch (e) {
        // InvariantViolation (a bug) or an internal error: state may be partially mutated.
        failure = e instanceof Error ? e : new Error(String(e));
        this.log("apply failed; rebuilding from log", { error: failure.message, invariant: e instanceof InvariantViolation ? e.invariant : undefined });
        break;
      }
    }

    if (!failure) {
      try {
        await this.store.commitBatch(items, this.ex);
      } catch (e) {
        failure = e instanceof Error ? e : new Error(String(e));
        this.metrics.commitFailures++;
        this.log("commit failed; rebuilding from log", { error: failure.message });
      }
    }

    if (failure) {
      // Nothing in this batch was acknowledged. Rebuild the engine from the durable log.
      for (const p of batch) p.reject(new Error(`command not applied: ${failure.message}`));
      try {
        const { ex, report } = await recoverExchange(this.store);
        this.ex = ex;
        this.lastRecovery = report;
      } catch (e) {
        // Cannot reach the log: stop accepting writes rather than serve a state we can't prove.
        this.closed = true;
        for (const p of this.queue.splice(0)) p.reject(new Error("writer stopped: log unavailable"));
        this.emit("fatal", e);
      }
      return;
    }

    this.metrics.batches++;
    this.metrics.commands += items.length;
    const now = performance.now();
    for (const { p, r } of answers) {
      this.recordLatency(now - p.enqueuedAt);
      p.resolve(r);
    }
    // Fan-out happens after COMMIT and before the next batch is applied, so listeners read a
    // committed, consistent engine.
    if (items.length) this.emit("committed", items, this.ex);
    this.runIdle();

    if (this.ex.seq - this.lastSnapshotSeq >= this.snapshotEvery) {
      const seq = this.ex.seq;
      const state = this.ex.snapshot();
      const hash = this.ex.stateHash();
      try {
        await this.store.saveSnapshot(seq, hash, state);
        this.lastSnapshotSeq = seq;
        this.log("snapshot", { seq });
      } catch (e) {
        this.log("snapshot failed", { error: (e as Error).message });
      }
    }
  }

  private recordLatency(ms: number): void {
    this.latencies[this.latencyCount++ % this.latencies.length] = ms;
  }

  latencySummary(): { count: number; p50: number; p99: number; max: number } {
    const l = this.latencies.slice(0, Math.min(this.latencyCount, this.latencies.length)).sort();
    const q = (x: number) => (l.length ? l[Math.min(l.length - 1, Math.floor(x * l.length))]! : 0);
    return { count: l.length, p50: round(q(0.5)), p99: round(q(0.99)), max: round(l[l.length - 1] ?? 0) };
  }

  /** Convenience for callers that need the order from an outcome. */
  static orderOf(outcome: Outcome): OrderView | null {
    return outcome.kind === "order" || outcome.kind === "cancel" ? outcome.order : null;
  }
}

const round = (x: number) => Math.round(x * 100) / 100;
