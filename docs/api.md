# API reference (v1)

Base path is `/v1`. JSON in and out. Prices and quantities are **decimal strings** in the market's
precision (`priceDecimals`, `quantityDecimals`). More precision than the market allows is rejected,
never rounded. Every response carries `x-simulation: true`.

## Auth

`Authorization: Bearer cpsim_…`. Keys come from `POST /v1/accounts`, are shown once, and are stored
as SHA-256. Admin routes take `x-admin-token: $ADMIN_TOKEN` instead.

## Errors

```json
{ "error": { "code": "INSUFFICIENT_FUNDS", "message": "INSUFFICIENT_FUNDS" }, "order": { ... } }
```

| Status | Codes |
|---|---|
| 400 | `VALIDATION_FAILED` (shape; includes `issues[]`), `BAD_RANGE` |
| 401 | `UNAUTHORIZED` |
| 404 | `MARKET_NOT_FOUND`, `ORDER_NOT_FOUND` (also for another account's order), `NOT_FOUND` |
| 409 | `DUPLICATE_ORDER` (client order id reused with different parameters), `ORDER_NOT_OPEN` |
| 422 | `INSUFFICIENT_FUNDS`, `INVALID_TICK`, `INVALID_LOT`, `INVALID_PRICE`, `INVALID_QUANTITY`, `INVALID_TIME_IN_FORCE`, `BELOW_MIN_NOTIONAL`, `NO_LIQUIDITY`, `MARKET_HALTED`, `AMOUNT_OUT_OF_RANGE`, `FAUCET_CAP` |
| 429 | `RATE_LIMITED` |
| 503 | `BUSY` (writer queue full; retry with backoff and the **same** client order id) |
| 500 | `INTERNAL` (the command was not committed; retry with the same client order id) |

A 422 on `POST /v1/orders` still returns the `order` (state `REJECTED`). The rejection is logged, and
a retry with the same `clientOrderId` returns the same rejected order.

## Public routes

| Route | Returns |
|---|---|
| `GET /v1/health` | `{ ok, simulation, seq }` |
| `GET /v1/stats` | log seq, events, orders, writer batches, latency p50/p99, market-data stats, last recovery report |
| `GET /v1/markets` | markets with tick, lot, min notional, decimals, ticker |
| `GET /v1/markets/:symbol` | one market |
| `GET /v1/markets/:symbol/book?depth=50` | `{ seq, bids: [[price, qty]], asks }` (committed state, best first) |
| `GET /v1/markets/:symbol/trades?limit=100` | recent trades, newest first |
| `GET /v1/markets/:symbol/candles?interval=1m\|5m\|1h&limit=120` | OHLCV built from committed trades |
| `POST /v1/accounts` `{ name, kind?: "human"\|"bot" }` | `201 { accountId, apiKey, balances }`, credited with simulated starting funds |
| `GET /v1/replay/range` | `{ minSeq, maxSeq, firstTs, lastTs, snapshots[] }` |
| `GET /v1/replay/frames?symbol&fromSeq&toSeq&depth&maxFrames` | book and trades after each command that touched the market (window ≤ 20,000 commands) |
| `POST /v1/replay/verify` | `{ seq, liveHash, fullReplayHash, snapshotReplayHash, equal, … }` |

## Private routes (API key)

| Route | Notes |
|---|---|
| `GET /v1/me` | the account behind the key |
| `GET /v1/balances` | `[{ asset, available, reserved }]` |
| `POST /v1/faucet` `{ asset }` | simulated top-up while below a cap |
| `POST /v1/orders` | see below |
| `GET /v1/orders?status=open\|closed\|all&symbol&limit&before` | newest first; `before` is an order id cursor |
| `GET /v1/orders/:id` | own orders only |
| `DELETE /v1/orders/:id` | cancel; `409 ORDER_NOT_OPEN` if already terminal |
| `DELETE /v1/orders?symbol=` | cancel all your orders in a market: `{ canceled }` |
| `GET /v1/fills?limit` | your trades with side and maker/taker |
| `GET /v1/ledger?limit&before` | your double-entry transactions, each with all postings (counterparties masked) and `balanced: true` |

### Place an order

```http
POST /v1/orders
{ "symbol": "SIM-CRD", "clientOrderId": "my-0001", "side": "buy",
  "type": "limit", "price": "100.10", "quantity": "0.500", "timeInForce": "GTC" }
```

- `type: "market"` takes no `price`, and `timeInForce` defaults to and must be `IOC`.
- `clientOrderId` is 1–64 characters of `[A-Za-z0-9_.:-]` and is unique per account forever.
- The responses:
  - **201** for a new order. It has already matched by the time you see it: `state` is `NEW`, `PARTIAL`, `FILLED` or `CANCELED` (IOC/market remainder).
  - **200** with `idempotentReplay: true` for a retry with the same parameters, which returns the original order.
  - **409** `DUPLICATE_ORDER` for the same id with different parameters.

Every 2xx is sent only after the command and its effects are committed to Postgres.

## Portfolio, risk and routing (modules 41.7 to 41.9)

| Route | Auth | Returns |
|---|---|---|
| `GET /v1/portfolio/positions` | key | FIFO positions per market: open quantity, average cost, cost basis, mark (last trade), market value, realized and unrealized P&L (CRD), open lots. Sells of deposited inventory are reported as `untrackedSoldQuantity` and book no P&L. |
| `GET /v1/portfolio/risk?maxPositionBps&maxExposureBps&maxDrawdownBps&minCash` | key | Holdings valued in CRD with shares in bps (sum 10,000), HHI, exposure, max drawdown of the trade-P&L curve, and `alerts` (`warn` from 80% of a limit, `breach` above it; `minCash` is a floor). Unknown query parameters are a 400. |
| `GET /v1/route/quote?symbol&side&quantity` | none | A routing plan across `COUNTERPOINT` (the live book) and two generated, simulated venues: slices, per-venue fills and fees, average price, best single venue, and the saving. `quantity` must be a lot multiple (422 `INVALID_LOT`). Read-only: nothing is placed. |

## Admin

| Route | Notes |
|---|---|
| `POST /v1/admin/markets/:symbol/status` `{ status: open\|halted\|closed }` | halt keeps the book and rejects new orders; close cancels all |
| `GET /v1/admin/invariants` | engine invariant checker plus a DB ledger check (every tx and asset sums to zero) |

## WebSocket `/v1/ws`

Client → server:

```json
{ "op": "subscribe", "channel": "book.SIM-CRD" }
{ "op": "unsubscribe", "channel": "book.SIM-CRD" }
{ "op": "auth", "apiKey": "cpsim_…" }         // then subscribe to "orders"
```

| Channel | Messages |
|---|---|
| `book.<S>` | `snapshot { seq, bids, asks }`, then `delta { seq, changes: [[side, price, qty]] }`. The `qty` is the level's new **absolute** total, and `0` removes the level. |
| `trades.<S>` | `snapshot { seq, trades }`, then `trade { seq, id, price, quantity, takerSide, ts, logSeq }` |
| `ticker.<S>` | `ticker { seq, bestBid, bestBidQty, bestAsk, bestAskQty, last, status }`, `status { status }` |
| `candles.<S>.<1m\|5m\|1h>` | `snapshot { candles }`, then `candle { seq, candle: { t, o, h, l, c, v, n } }` (the current bucket, absolute) |
| `orders` (auth) | `order { order }`, `balance { asset, available, reserved }` for your account only |

**Gap detection.** `seq` on every message of a channel increases by exactly 1. On a gap, discard
local state and resubscribe; the new subscription starts with a fresh snapshot. The snapshot and
the subscription happen in the same event-loop turn after a COMMIT, so no delta can fall between them.

**Slow consumers.** If a socket's unsent buffer exceeds the bound (1 MiB by default) the server
terminates it. Reconnect and resubscribe; you get snapshots again. Other subscribers are not
affected. `ws.test.ts` proves both.


## Email accounts (web flow)

The web app also has email accounts; see [USER_FLOW.md](USER_FLOW.md). They are optional: bots keep using `POST /v1/accounts` and Bearer keys.
Identity routes (`/v1/auth/*` public, `/v1/user/*` session cookie `cp_session`, same-origin required for writes) are not part of the replayed log.
A signed-in user's cookie also authenticates the private routes above (and the WebSocket `auth` op with `{ "op": "auth", "session": true }`) for their linked account.
`POST /v1/user/api-keys` mints extra `cpsim_` keys for that account (verified email, plan limit, revocable). New error codes: `UNAUTHENTICATED`, `INVALID_CREDENTIALS`, `DEACTIVATED`, `EMAIL_NOT_VERIFIED`, `PASSWORD_REQUIRED`, `PLAN_LIMIT`, `CSRF`.
