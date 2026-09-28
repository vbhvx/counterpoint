# Test map: requirements and invariants → proof

Run everything with `npm test` (the server suites need `TEST_DATABASE_URL` pointing at a
**throwaway** Postgres; `bash scripts/pg-local.sh start` prints one).

## Invariants

| Invariant | Where it is enforced | Test that proves it |
|---|---|---|
| **INV-1**: each ledger transaction and all entries sum to zero | `Ledger.post` validates per asset before mutating | `engine/test/ledger.test.ts` "rejects a transaction that does not sum to zero", "property: random valid transfers…"; checker after every command in `property.test.ts`; DB check in `server/test/api.test.ts` "projections agree" and `concurrency.test.ts` (no unbalanced `tx_id`); kill drill (`recovery.test.ts`, `scripts/crash-drill.ts`) |
| **INV-2**: no balance below its minimum, incl. funds locked in orders | reservation on accept, `Ledger.post` min check, DB `CHECK (available >= 0, reserved >= 0)` | `ledger.test.ts` "INV-2…"; `checkInvariants` (reserved bucket == sum of open-order reservations) after every command in `property.test.ts`; `server/test/concurrency.test.ts` "overdraft race: 40 parallel orders…" |
| **INV-3**: better price first, then arrival order | `BookSide` sorted levels + FIFO lists | `matching.test.ts` "INV-3…"; `property.test.ts`: engine trades == naive reference matcher (300 fast-check streams + 5 seeded 20,000-command streams); checker verifies level order and FIFO ids |
| **INV-4**: trade qty ≤ both orders' remaining | `execute()` takes `min()`, throws on violation; DB `CHECK (remaining <= qty)` | `property.test.ts` "every trade quantity…"; `matching.test.ts` "partial fill…"; checker (filled + remaining == qty) |
| **INV-5**: state machine; terminal states never change | `transition()` throws `InvariantViolation` on illegal moves | `matching.test.ts` "INV-5" (full 5×5 transition table, double cancel → `ORDER_NOT_OPEN`); checker (terminal orders not resting, no reservation) |
| **INV-6**: each client order id accepted once | engine `clientIndex` + writer pre-check; DB `UNIQUE (account_id, client_order_id)` | `matching.test.ts` "INV-6" (4 cases); `concurrency.test.ts` "50 parallel submissions…" (1 order, 1 logged command, 49 replays); `recovery.test.ts` retries after a failed commit and after kill -9 |
| **INV-7**: rebuilding from the log reproduces the exact state | the log is the only input; `stateHash()` over canonical state | `replay.test.ts` (replay twice, byte-identical events, snapshot+tail at 5 cut points, JSON codec round trip, tamper detection); `server/test/recovery.test.ts` (restart, corrupted snapshot, kill -9); `server/test/replay.test.ts` "verify"; `bench/` checks the replay hash after every run |
| **INV-8**: trading conserves each asset | trades only move between user accounts | `property.test.ts` "conservation…"; checker (holdings == −issuance per asset) |

## Requirements

| Requirement | Test |
|---|---|
| FR-1 accounts, simulated deposits | `api.test.ts` "creates an account with simulated starting funds…", "faucet…" |
| FR-2 limit/market, GTC/IOC, cancel, tick and lot | `matching.test.ts`; `api.test.ts` "validates input…", "supports market orders and IOC", "cancels own orders only…" |
| FR-3 price-time priority, partial fills | `matching.test.ts`, `property.test.ts` |
| FR-4 trade records, double-entry ledger | `api.test.ts` "matches a limit order… balanced ledger"; `GET /v1/ledger` |
| FR-5 market data (top of book, depth, trades, candles) | `ws.test.ts` (5 tests incl. slow consumer) |
| FR-6 session replay | `server/test/replay.test.ts`; `engine/test/replay.test.ts` |
| FR-7 bot API + reference bots | bots run against the server: 20 s run, 73 trades, invariants clean (README); SDK typechecked |
| NFR-1 deterministic | INV-7 row |
| NFR-2 crash-recoverable, no loss of acknowledged orders | `recovery.test.ts` (3 drills) + `npm run drill:crash` (5 rounds) |
| NFR-3 measured throughput/latency | `npm run bench`, `npm run bench:api` → README "Performance" |

## Portfolio, risk and routing (41.7 to 41.9)

| Claim | Test |
|---|---|
| BAS-1 quantity conservation, BAS-2 P&L conservation (also against the real ledger's quote and base balances), BAS-3 FIFO vs a unit-by-unit reference, BAS-5 determinism | `engine/test/basis.test.ts` |
| SEN-1 shares sum to 10,000 bps, SEN-2/3 drawdown vs brute force, SEN-4 boundary-exact alerts, curve vs Basis on a real run | `engine/test/sentinel.test.ts` |
| WAY-1/2 quantity and liquidity bounds, WAY-3 equals exhaustive optimum, WAY-4 never worse than any single venue, WAY-5 determinism and input-order independence, WAY-6 atomic execute and stale-plan refusal, real book priced like `Exchange.walk` | `engine/test/wayfinder.test.ts` |
| HTTP: auth, scoping to the caller, FIFO numbers, limit overrides and validation, route plan conservation | `server/test/portfolio.test.ts` |

## Fault injection used

- **Mid-transaction commit failure.** A temporary `CHECK` constraint on `events` fails the last
  insert of the commit transaction, after commands, orders, ledger and balances were written. The
  test asserts that nothing from that transaction is visible, the engine is rebuilt, and retries
  are accepted exactly once.
- **Corrupted snapshot.** A snapshot's JSON is edited. Recovery detects the hash mismatch and falls
  back to full replay.
- **SIGKILL under load.** A separate server process is killed with no graceful shutdown.
- **Second writer.** It is refused by the advisory lock.

## Not covered

- No Playwright flow for the web UI. The UI was checked by screenshot only.
- API fuzzing covers `POST /v1/orders` and `DELETE /v1/orders/:id` only (`server/test/fuzz.test.ts`).
