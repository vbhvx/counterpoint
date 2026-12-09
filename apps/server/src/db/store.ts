/**
 * Postgres-backed command and event log.
 *
 * `commitBatch` writes, in ONE transaction: the commands (source of truth), their events, and
 * every projection (orders, trades, ledger, balances, accounts, markets). Either all of it is
 * durable or none of it is, so the log and projections can never diverge, and a client is only
 * acknowledged after COMMIT returns (NFR-2).
 */
import {
  decodeCommand,
  parseKey,
  scaleDecimals,
  toJSONValue,
  type ApplyResult,
  type CommandEnvelope,
  type EngineEvent,
  type Exchange,
  type ExchangeSnapshot,
} from "@counterpoint/engine";
import type pg from "pg";
import { decimalsOf } from "../assets.js";
import { withTx } from "./pool.js";

export interface AccountExtra {
  name: string;
  kind: "human" | "bot" | "system";
  apiKeyHash: string | null;
}

export interface CommitItem {
  env: CommandEnvelope;
  result: ApplyResult;
  account?: AccountExtra;
}

const s = (v: bigint | null | undefined): string | null => (v === null || v === undefined ? null : v.toString());

function eventMarket(e: EngineEvent): string | null {
  switch (e.type) {
    case "MarketCreated":
      return e.market.symbol;
    case "OrderAccepted":
      return e.order.symbol;
    case "Trade":
      return e.trade.symbol;
    case "MarketStatusChanged":
    case "OrderRejected":
    case "OrderFilled":
    case "OrderCanceled":
      return e.symbol;
    default:
      return null;
  }
}

function commandAccount(env: CommandEnvelope): string | null {
  const c = env.cmd as { accountId?: string };
  return c.accountId ?? null;
}

export class LogStore {
  constructor(readonly pool: pg.Pool) {}

  async maxSeq(): Promise<number> {
    const r = await this.pool.query<{ m: string | null }>("SELECT max(seq)::text AS m FROM commands");
    return Number(r.rows[0]?.m ?? 0);
  }

  async latestSnapshot(maxSeq?: number): Promise<{ seq: number; hash: string; state: ExchangeSnapshot } | null> {
    const r = await this.pool.query<{ seq: string; state_hash: string; state: ExchangeSnapshot }>(
      maxSeq === undefined
        ? "SELECT seq, state_hash, state FROM snapshots ORDER BY seq DESC LIMIT 1"
        : "SELECT seq, state_hash, state FROM snapshots WHERE seq <= $1 ORDER BY seq DESC LIMIT 1",
      maxSeq === undefined ? [] : [maxSeq],
    );
    const row = r.rows[0];
    return row ? { seq: Number(row.seq), hash: row.state_hash, state: row.state } : null;
  }

  async saveSnapshot(seq: number, hash: string, state: ExchangeSnapshot): Promise<void> {
    await this.pool.query("INSERT INTO snapshots (seq, state_hash, state) VALUES ($1, $2, $3) ON CONFLICT (seq) DO NOTHING", [
      seq,
      hash,
      JSON.stringify(state),
    ]);
  }

  /** Stream commands with seq in (afterSeq, toSeq], in order, in pages. */
  async *commands(afterSeq: number, toSeq = Number.MAX_SAFE_INTEGER, page = 5000): AsyncGenerator<CommandEnvelope> {
    let cursor = afterSeq;
    for (;;) {
      const r = await this.pool.query<{ seq: string; ts_ms: string; payload: unknown }>(
        "SELECT seq, ts_ms, payload FROM commands WHERE seq > $1 AND seq <= $2 ORDER BY seq LIMIT $3",
        [cursor, toSeq, page],
      );
      for (const row of r.rows) {
        const env: CommandEnvelope = { seq: Number(row.seq), ts: Number(row.ts_ms), cmd: decodeCommand(row.payload) };
        cursor = env.seq;
        yield env;
      }
      if (r.rows.length < page) return;
    }
  }

  async commitBatch(items: CommitItem[], ex: Exchange): Promise<void> {
    if (items.length === 0) return;
    await withTx(this.pool, async (c) => {
      // 1. commands: the source of truth
      await c.query(
        `INSERT INTO commands (seq, ts_ms, type, account_id, payload)
         SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::text[], $5::jsonb[])`,
        [
          items.map((i) => i.env.seq),
          items.map((i) => i.env.ts),
          items.map((i) => i.env.cmd.type),
          items.map((i) => commandAccount(i.env)),
          items.map((i) => JSON.stringify(toJSONValue(i.env.cmd))),
        ],
      );

      const events = items.flatMap((i) => i.result.events);

      // 2. accounts
      const accounts = items.filter((i) => i.env.cmd.type === "CreateAccount" && i.result.outcome.kind === "ok");
      if (accounts.length) {
        await c.query(
          `INSERT INTO accounts (id, name, kind, api_key_hash, created_seq)
           SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::bigint[])`,
          [
            accounts.map((i) => (i.env.cmd as { accountId: string }).accountId),
            accounts.map((i) => i.account?.name ?? "account"),
            accounts.map((i) => i.account?.kind ?? "human"),
            accounts.map((i) => i.account?.apiKeyHash ?? null),
            accounts.map((i) => i.env.seq),
          ],
        );
      }

      // 3. markets (final state of any market touched in the batch)
      const symbols = new Set<string>();
      for (const e of events) if (e.type === "MarketCreated" || e.type === "MarketStatusChanged") symbols.add(eventMarket(e)!);
      for (const sym of symbols) {
        const m = ex.market(sym)!;
        await c.query(
          `INSERT INTO markets (symbol, base, quote, base_scale, tick_size, lot_size, min_notional, status, base_decimals, quote_decimals)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (symbol) DO UPDATE SET status = EXCLUDED.status`,
          [m.symbol, m.base, m.quote, s(m.baseScale), s(m.tickSize), s(m.lotSize), s(m.minNotional), m.status, scaleDecimals(m.baseScale), decimalsOf(m.quote)],
        );
      }

      // 4. orders (final state after the batch)
      const orderIds = new Set<number>();
      for (const i of items) for (const id of i.result.changedOrders) orderIds.add(id);
      if (orderIds.size) {
        const orders = [...orderIds].sort((a, b) => a - b).map((id) => ex.getOrder(id)!);
        await c.query(
          `INSERT INTO orders (id, account_id, client_order_id, symbol, side, type, tif, price, qty, remaining, filled, reserved,
                               state, reject_reason, cancel_reason, created_seq, updated_seq, ts_ms)
           SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::numeric[],
                                $9::numeric[], $10::numeric[], $11::numeric[], $12::numeric[], $13::text[], $14::text[], $15::text[],
                                $16::bigint[], $17::bigint[], $18::bigint[])
           ON CONFLICT (id) DO UPDATE SET remaining = EXCLUDED.remaining, filled = EXCLUDED.filled, reserved = EXCLUDED.reserved,
             state = EXCLUDED.state, cancel_reason = EXCLUDED.cancel_reason, updated_seq = EXCLUDED.updated_seq`,
          [
            orders.map((o) => o.id),
            orders.map((o) => o.accountId),
            orders.map((o) => o.clientOrderId),
            orders.map((o) => o.symbol),
            orders.map((o) => o.side),
            orders.map((o) => o.type),
            orders.map((o) => o.tif),
            orders.map((o) => s(o.price)),
            orders.map((o) => s(o.qty)),
            orders.map((o) => s(o.remaining)),
            orders.map((o) => s(o.filled)),
            orders.map((o) => s(o.reserved)),
            orders.map((o) => o.state),
            orders.map((o) => o.rejectReason),
            orders.map((o) => o.cancelReason),
            orders.map((o) => o.createdSeq),
            orders.map((o) => o.updatedSeq),
            orders.map((o) => o.ts),
          ],
        );
      }

      // 5. trades
      const trades = events.flatMap((e) => (e.type === "Trade" ? [e.trade] : []));
      if (trades.length) {
        await c.query(
          `INSERT INTO trades (id, symbol, price, qty, buy_order_id, sell_order_id, buy_account_id, sell_account_id, maker_order_id, taker_side, seq, ts_ms)
           SELECT * FROM unnest($1::bigint[], $2::text[], $3::numeric[], $4::numeric[], $5::bigint[], $6::bigint[], $7::text[], $8::text[],
                                $9::bigint[], $10::text[], $11::bigint[], $12::bigint[])`,
          [
            trades.map((t) => t.id),
            trades.map((t) => t.symbol),
            trades.map((t) => s(t.price)),
            trades.map((t) => s(t.qty)),
            trades.map((t) => t.buyOrderId),
            trades.map((t) => t.sellOrderId),
            trades.map((t) => t.buyAccountId),
            trades.map((t) => t.sellAccountId),
            trades.map((t) => t.makerOrderId),
            trades.map((t) => t.takerSide),
            trades.map((t) => t.seq),
            trades.map((t) => t.ts),
          ],
        );
      }

      // 6. ledger
      const txs = events.flatMap((e) => (e.type === "LedgerPosted" ? [e.tx] : []));
      if (txs.length) {
        await c.query(
          `INSERT INTO ledger_transactions (id, command_seq, kind, ref, ts_ms)
           SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::text[], $5::bigint[])`,
          [txs.map((t) => t.id), txs.map((t) => t.seq), txs.map((t) => t.kind), txs.map((t) => t.ref), txs.map((t) => t.ts)],
        );
        const entries = txs.flatMap((t) => t.postings.map((p) => ({ tx: t.id, p })));
        await c.query(
          `INSERT INTO ledger_entries (tx_id, ledger_account, account_id, bucket, asset, amount)
           SELECT * FROM unnest($1::bigint[], $2::text[], $3::text[], $4::text[], $5::text[], $6::numeric[])`,
          [
            entries.map((e) => e.tx),
            entries.map((e) => e.p.ledgerAccount),
            entries.map((e) => e.p.accountId),
            entries.map((e) => e.p.bucket),
            entries.map((e) => e.p.asset),
            entries.map((e) => s(e.p.amount)),
          ],
        );
      }

      // 7. balances (user accounts; final values after the batch)
      const pairs = new Map<string, { accountId: string; asset: string }>();
      for (const i of items) {
        for (const key of i.result.changedBalances) {
          const k = parseKey(key);
          if (k.accountId) pairs.set(`${k.accountId}\u0000${k.asset}`, { accountId: k.accountId, asset: k.asset });
        }
      }
      if (pairs.size) {
        const rows = [...pairs.values()];
        const seq = items[items.length - 1]!.env.seq;
        await c.query(
          `INSERT INTO balances (account_id, asset, available, reserved, updated_seq)
           SELECT a, b, c, d, $5 FROM unnest($1::text[], $2::text[], $3::numeric[], $4::numeric[]) AS x(a, b, c, d)
           ON CONFLICT (account_id, asset) DO UPDATE SET available = EXCLUDED.available, reserved = EXCLUDED.reserved, updated_seq = EXCLUDED.updated_seq`,
          [
            rows.map((r) => r.accountId),
            rows.map((r) => r.asset),
            rows.map((r) => ex.ledger.available(r.accountId, r.asset).toString()),
            rows.map((r) => ex.ledger.reserved(r.accountId, r.asset).toString()),
            seq,
          ],
        );
      }

      // 8. events
      if (events.length) {
        await c.query(
          `INSERT INTO events (seq, command_seq, market, type, payload, ts_ms)
           SELECT * FROM unnest($1::bigint[], $2::bigint[], $3::text[], $4::text[], $5::jsonb[], $6::bigint[])`,
          [
            events.map((e) => e.eventSeq),
            events.map((e) => e.seq),
            events.map(eventMarket),
            events.map((e) => e.type),
            events.map((e) => JSON.stringify(toJSONValue(e))),
            events.map((e) => e.ts),
          ],
        );
      }
    });
  }

  /** DB-level ledger check (INV-1): every transaction and every asset sums to zero. */
  async ledgerCheck(): Promise<{ unbalancedTransactions: number; assetSums: Array<{ asset: string; sum: string }> }> {
    const a = await this.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM (SELECT tx_id, asset FROM ledger_entries GROUP BY tx_id, asset HAVING sum(amount) <> 0) x",
    );
    const b = await this.pool.query<{ asset: string; sum: string }>("SELECT asset, sum(amount)::text AS sum FROM ledger_entries GROUP BY asset ORDER BY asset");
    return { unbalancedTransactions: Number(a.rows[0]?.n ?? 0), assetSums: b.rows };
  }
}
