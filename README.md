# Counterpoint: exchange simulator (P2)

![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-336791)
![Status](https://img.shields.io/badge/status-simulation%20only-3ecf8e)

> **Simulation only.** Every balance is simulated, and the assets (CRD, SIM, ORB) and markets are
> invented. There is no real money, custody, keys or market data. This is a portfolio project.

**A spot exchange you can trust under concurrency:**

- a double-entry ledger;
- a price-time order book and matching engine;
- an ordered command log in Postgres that is the source of truth;
- deterministic replay checked by SHA-256 state hash;
- a crash drill that SIGKILLs the server under load and loses nothing it acknowledged.

The question it answers is *what stops an exchange from double-filling, overdrawing, or forgetting an
order after a crash?* Here, three independent things do:

1. a deterministic engine whose invariants are checked after every command in tests;
2. one writer that acknowledges only after a durable COMMIT;
3. a log from which any state can be rebuilt and compared by hash.

This repo is programme **P2** from `Project_Idea_List.md`. Module **49 Counterpoint** (the ledger)
is the first module and names the repo. The others are built as parts of one engine:

| Module | Name | Here |
|---|---|---|
| 49 | Counterpoint: ledger | `packages/engine/src/ledger.ts` |
| 53 | Mandate: orders | `packages/engine/src/exchange.ts` |
| 54 | Trestle: order book | `packages/engine/src/book.ts` |
| 55 | Crossbar: matching | `packages/engine/src/exchange.ts` |
| 57 | Quoteline: market data | `apps/server/src/md/hub.ts` |
| 58 | Rewind: replay | `packages/engine/src/replay.ts`, `apps/server/src/replay.ts` |

## What is in the box

| | |
|---|---|
| **Engine** (`packages/engine`) | Reusable, dependency-free package. Ledger, book, matching, snapshots, replay, state hash, invariant checker. [API docs](packages/engine/README.md). The P3 prediction market (`66_Foretell`) imports it. |
| **Command/event log** (`apps/server`) | Postgres 16. Append-only `commands` (truth), `events`, `ledger_*` and `trades`, plus projections, all written per batch in one transaction. Snapshots every N commands. Crash recovery is snapshot + replay, with a hash check. |
| **HTTP API** `/v1` | Fastify + zod. API-key auth (SHA-256 at rest), per-key rate limits, idempotent client order ids, limit and market orders, GTC and IOC, cancel and cancel-all, balances, fills, ledger view, faucet, admin halt. [Reference](docs/api.md). |
| **WebSocket feed** | Top of book, depth (snapshot + absolute deltas with gap-free `seq`), trades, 1m/5m/1h candles, a private `orders` channel, and slow-consumer cut-off. |
| **Session replay** | Step through any window of the log in the UI (`/replay`), and verify that the live, full-replay and snapshot+tail hashes are equal. |
| **Bots** (`apps/bots`) | Typed bot SDK (HTTP + WS, safe retries) and three reference bots: a market maker, a noise taker and a mean reverter. |
| **Email accounts** | Optional sign-up/login, verification, 2FA, onboarding, simulated billing, sessions, API keys: identity data lives outside the replayed log ([USER_FLOW.md](docs/USER_FLOW.md)). The open `POST /v1/accounts` key flow still works for bots. |
| **Web UI** (`apps/web`) | Trading screen (book, depth, candles, trades, order entry, orders, balances), ledger view, replay, account with faucet, portfolio (positions, risk) and router panels. Landing page at `/`. |
| **Portfolio and routing** (`packages/engine/src/portfolio`) | Basis: FIFO positions and P&L. Sentinel: concentration, drawdown, limit alerts. Wayfinder: smart order router over several simulated venues. Pure integer math, property-tested. [Blueprint](docs/portfolio-risk-routing.md). |

## Quick start

Requirements: Node ≥ 20 (tested on 26) and Postgres 16.

```bash
npm install
eval "$(bash scripts/pg-local.sh start)"     # throwaway local Postgres on a unix socket (or set DATABASE_URL)
npm run build                                # engine, server, bots, web
ADMIN_TOKEN=dev node apps/server/dist/main.js  # http://127.0.0.1:8080  (PORT, HOST to change)
npm run bots -- --url http://127.0.0.1:8080  # demo activity in another terminal
open http://127.0.0.1:8080/trade
```

Development: `npm run dev` runs the server with tsx watch. Run `npm run dev -w @counterpoint/web`
for Vite on :5173, which proxies `/v1` to `COUNTERPOINT_API`, default `:8080`.

### Try the API

```bash
BASE=http://127.0.0.1:8080/v1
KEY=$(curl -s $BASE/accounts -H 'content-type: application/json' -d '{"name":"me"}' | jq -r .apiKey)
curl -s $BASE/orders -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"symbol":"SIM-CRD","clientOrderId":"first-1","side":"buy","type":"limit","price":"99.50","quantity":"0.500"}'
# same request again -> 200, "idempotentReplay": true, same order id
curl -s "$BASE/ledger?limit=5" -H "authorization: Bearer $KEY"   # each transaction "balanced": true
```

### Use the engine directly

```ts
import { Exchange, assertInvariants } from "@counterpoint/engine";
const ex = new Exchange();
const r = ex.apply({ seq: 1, ts: Date.now(), cmd: { type: "CreateAccount", accountId: "alice" } });
r.events; ex.stateHash(); assertInvariants(ex);
```

The full public API, the commands, the matching rules and a points-only settlement recipe for P3
are in **[packages/engine/README.md](packages/engine/README.md)**. Both README examples are
executed as tests.

## Why this stack

- **TypeScript end to end.** It matches the sibling projects (Latch, Fellow). The engine is shared
  with P3 as a package, and `bigint` gives exact integer money with no decimal library.
- **A pure engine with no I/O.** Determinism (NFR-1) is a property of the code, not of the
  deployment. It is what makes replay, hashing and the property tests possible.
- **Postgres as the log**, not Kafka or a file:
  - one transaction gives atomic "command + events + ledger + projections" for free;
  - `NUMERIC(38,0)`, CHECK constraints and append-only triggers add a second line of defence;
  - an advisory lock gives the single-writer guarantee;
  - it runs on any free-tier host.
- **Fastify + zod + `ws`** for a small, fast HTTP/WS layer with strict validation, as in Latch.
  Raw SQL with `unnest` bulk inserts, so the group commit is visible rather than hidden in an ORM.
- **Vite + React** for the trading UI; the charts are hand-drawn SVG with no chart library.

Architecture and decisions: [docs/architecture.md](docs/architecture.md).

## Invariants and how each is proven

| | Invariant | Proof (details: [docs/testing.md](docs/testing.md)) |
|---|---|---|
| INV-1 | Ledger entries sum to zero, per transaction and overall | `Ledger.post` validates before mutating; property tests; DB check after concurrency and kill drills |
| INV-2 | No balance below zero, including funds locked in orders | reservation on accept; checker (reserved == open-order reservations); 40-way overdraft race → exactly 1 accepted |
| INV-3 | Better price first, then arrival order | engine vs **naive reference matcher**: 300 fast-check streams + 5 × 20,000-command seeded streams, identical trades |
| INV-4 | Trade qty ≤ both orders' remaining | `min()` + throw guard; property test; DB `CHECK (remaining <= qty)` |
| INV-5 | Order state machine; terminal states frozen | 5×5 transition table test; double cancel → `ORDER_NOT_OPEN` |
| INV-6 | Each client order id accepted once | 50 parallel duplicates → 1 order, 1 logged command, 49 idempotent replays; retries after commit failure and kill -9 |
| INV-7 | Rebuild from log → exact state (hash) | replay twice / snapshot + tail / JSON codec / tamper tests; restart, corrupted snapshot and kill -9 drills |
| INV-8 | Trading conserves every asset | property test; checker (holdings == −issuance) |

The invariant checker (`checkInvariants`) runs after **every command** in the property tests. In
production it runs after recovery and at `GET /v1/admin/invariants`.

## Performance

All numbers come from one machine: Apple M5 (10 cores, 16 GB), macOS, Node 26.12, Postgres 16.15
local on a unix socket. Postgres used `fsync=on`, `synchronous_commit=on` and
`wal_sync_method=open_datasync`. On macOS that flush is not a full `F_FULLFSYNC`, so durable-commit
latency on Linux with real flushes would be higher. Raw output is in `bench/results/`.

**Engine alone** (`npm run bench`). 1,000,000 seeded commands on a single thread, with no I/O:

- 200 accounts;
- 62% limit GTC near the touch, 8% limit IOC, 10% market, 20% cancels.

| Metric | Value |
|---|---|
| Throughput | **404,662 commands/s** |
| Latency per command | p50 **1.7 µs**, p99 **6.9 µs**, p99.9 12.1 µs, max 18.6 ms (GC pause) |
| Trades / events | 492,214 / 3,548,498 |
| Full replay of the 1M-command log | 2.7 s (370k cmd/s), **hash identical** |
| `stateHash()` over 1M orders | 356 ms |

**End to end** (`npm run bench:api -- <clients> 15`). The client measures each request through:

1. HTTP POST;
2. validation and auth;
3. the single writer;
4. Postgres COMMIT;
5. the response.

Each client places limit orders, most of which cross and trade, and cancels its oldest resting
order once it has 20 (cancels are counted as requests). The server runs as a separate process.

| Clients | Requests/s | p50 | p90 | p99 | Commands per COMMIT | Errors | Replay hash after run |
|---|---|---|---|---|---|---|---|
| 1 | 1,679 | 0.54 ms | 0.75 ms | 1.4 ms | 1.0 | 0 | equal |
| 16 | 5,457 | 2.57 ms | 3.64 ms | 5.5 ms | 7.9 | 0 | equal |
| 64 | 6,738 | 8.13 ms | 10.97 ms | 19.7 ms | 31.4 | 0 | equal |
| 256 | 7,903 | 27.5 ms | 34.1 ms | 168 ms | 126.3 | 0 | equal |

Throughput flattens at about 8k requests/s because the writer is one thread doing JSON
encoding and SQL for every command; group commit is what keeps latency flat up to 64 clients. The
engine itself is about 50× faster than the durable path. Sharding markets across writers is the
next step and is not built.

**Crash drill** (`npm run drill:crash -- 5 16`). Five rounds, each one SIGKILLing the server
0.5–2 s into a 16-client load:

- **18,070 acknowledged orders, 0 lost**;
- recovery took 42–98 ms per restart (snapshot + tail);
- the final recovered hash equals a full replay from seq 0;
- no unbalanced ledger transaction.

See `bench/results/crash-drill.txt`.

## Tests

```bash
eval "$(bash scripts/pg-local.sh start)"
npm test               # engine (no DB) + server suites against TEST_DATABASE_URL (wiped!)
npm run typecheck
```

| Suite | Tests | What |
|---|---|---|
| `packages/engine` | 44 | ledger, matching, state machine, idempotency, property tests vs reference matcher, replay/snapshot/codec determinism, README examples |
| `apps/server` | 34 | HTTP API, API fuzzing (1,500 random/hostile order bodies: no 5xx, invariants clean), auth, validation, rate limit, single-writer lock, 50-parallel duplicates, overdraft race, parallel trading, restart / corrupted snapshot / mid-transaction fault / kill -9 recovery, WebSocket snapshot+delta, private channel, slow consumer, replay endpoints |

## Repository layout

```
packages/engine/      @counterpoint/engine: the reusable core (no I/O)
apps/server/          Fastify API, Postgres log store, writer, market-data hub, replay
apps/bots/            bot SDK + reference bots (npm run bots)
apps/web/             landing (index.html) + trading SPA (app.html, React)
bench/                engine and end-to-end benchmarks; results/
scripts/              pg-local.sh, crash-drill.ts
docs/                 STRUCTURE.md, architecture.md, api.md, testing.md, runbook.md
```

## Status and known limits

- **Simulation only.** Invented assets, simulated deposits, and no withdrawals or settlement.
- **One writer for all markets.** It is correct (stricter than per-market) but caps throughput at
  about 8k durable orders/s on this machine. Market sharding is not built.
- **No fees.** The blueprint marks them v2. The ledger supports a fee account, but none is posted.
- **Auth is a bearer API key per simulated account.** There is no key rotation, server-side
  revoke or multi-key accounts (see `docs/STRUCTURE.md` for what is N/A and why).
- **Market-data fan-out is in-process.** One server instance; no external pub/sub.
- **Portfolio, risk and routing (41.7 Basis, 41.8 Sentinel, 41.9 Wayfinder)** are built; see
  [docs/portfolio-risk-routing.md](docs/portfolio-risk-routing.md) for the blueprint and its limits. The
  router prices the live book plus two *generated* simulated venues and returns a plan; it places no orders.
- **Not built:** Playwright UI tests, deployment (no hosting was set up).
- **Durability numbers are from macOS**, where fsync is not a full device flush (see Performance).
