# Architecture

```
 Browser / bot ──HTTP──► Fastify /v1 (zod validation · API-key auth · per-key rate limit)
                                │ submit(command)
                                ▼
                     ┌──────────────────────────┐   pg_try_advisory_lock: exactly one writer
                     │  Writer (sequencer)      │
                     │  queue → batch (≤500)    │
                     │  idempotency pre-check   │──► retry of a known clientOrderId: answered, not logged
                     │  seq = last + 1          │
                     │  Exchange.apply(env)     │   @counterpoint/engine (pure, deterministic)
                     └───────────┬──────────────┘
                                 │ one transaction per batch
                                 ▼
   Postgres: commands (truth) · events · orders · trades · ledger_transactions/entries · balances · accounts · markets
                                 │ COMMIT ok
                                 ▼
             resolve callers ─► "committed" hook ─► MarketDataHub ─WS─► book / trades / ticker / candles / orders
                                 │
                       every N commands: snapshot (state + SHA-256)
```

## Decisions (from the blueprint, as built)

- **Event-sourced.** `commands` is the ordered, gap-free source of truth. The in-memory
  `Exchange` is a cache that `recoverExchange()` rebuilds from `snapshot + replay(tail)`, after
  checking the snapshot's hash. Every other table is a projection written in the same transaction
  as its commands, so the log and the projections can never disagree.
  - Rejected alternative: updating a mutable orders table in place. It cannot be replayed or audited.
- **Single writer.**
  - The blueprint asks for one writer per market. This server runs one writer for all markets,
    which is stricter, because the ledger is shared across markets.
  - It is enforced with a Postgres session advisory lock (`WRITER_LOCK_KEY`). A second server on
    the same database refuses to start, and a SIGKILLed writer's lock disappears with its session.
  - Sharding would partition markets across writers with per-shard sub-ledgers. That is not built.
- **Group commit.** The writer drains its queue in batches. At 256 concurrent clients a COMMIT
  carried 126 commands on average, which is how one writer reaches about 8k orders/s with durable acks.
- **Ack after COMMIT.** A promise resolves only after the batch's transaction commits.
  - If the commit fails, the writer rejects the whole batch (HTTP 500: retry with the same id),
    throws its engine away and rebuilds it from Postgres.
  - If even that fails, it stops accepting writes (`fatal`) rather than serve state it cannot prove.
- **Funds are reserved on acceptance**, as a ledger transaction `available → reserved`, and
  released on cancel and fill. A limit buy reserves at its limit and releases the price improvement
  on each fill. A market buy walks the book first and reserves the exact cost.
- **Integer minor units.** Amounts are `bigint` with a range cap of 10^30, stored as
  `NUMERIC(38,0)`. Markets must satisfy `tick * lot % baseScale == 0`, so every notional is exact.
- **Deterministic engine.** The log assigns timestamps. The engine reads no clock, draws no random
  numbers, and iterates in insertion or sorted order. `stateHash()` is SHA-256 over canonical lines:
  counters, accounts, markets, every ledger balance, every order, every book level with its FIFO ids.
- **Market data comes only from committed state.** The hub keeps its own committed copy of each
  book, fed by the post-commit hook, so neither `GET /book` nor WebSocket subscribers can see a
  batch that might roll back. Book deltas carry absolute level totals plus a per-channel `seq`.
  Snapshot and subscribe happen in one synchronous turn.
- **Slow consumers.** `ws.bufferedAmount` is bounded (1 MiB). Past it the socket is terminated and
  the client resyncs from a snapshot.

## Data model

See `apps/server/src/db/schema.sql`. The key constraints:

- `commands`, `events`, `ledger_*` and `trades` are append-only (triggers reject UPDATE and DELETE).
- `orders`: `UNIQUE (account_id, client_order_id)`, `CHECK (remaining >= 0 AND remaining <= qty)`.
- `balances`: `CHECK (available >= 0)`, `CHECK (reserved >= 0)`.
- `ledger_entries`: `CHECK (amount <> 0)`. Balance per transaction is checked by `/v1/admin/invariants` and the tests.

## Module map (programme P2)

| Module | Where |
|---|---|
| 49 Counterpoint: ledger | `packages/engine/src/ledger.ts`, `invariants.ts` |
| 53 Mandate: orders | `packages/engine/src/exchange.ts` (validation, reservation, state machine, idempotency) |
| 54 Trestle: order book | `packages/engine/src/book.ts` |
| 55 Crossbar: matching | `packages/engine/src/exchange.ts` (`match`, `execute`) |
| 57 Quoteline: market data | `apps/server/src/md/hub.ts` |
| 58 Rewind: replay | `packages/engine/src/replay.ts`, `apps/server/src/replay.ts`, `/replay` UI |
| 50 Basis, 52 Sentinel: portfolio and risk | not built (see README) |
| 56 Wayfinder: routing | not built (optional, last) |
