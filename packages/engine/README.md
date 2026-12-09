# @counterpoint/engine

A deterministic exchange core on **simulated funds**: double-entry ledger (module 49), price-time
order book (54), order lifecycle (53), matching (55), snapshots and replay (58).

- Zero runtime dependencies (only `node:crypto` for SHA-256). TypeScript, ESM, Node ≥ 20.
- All amounts are **integer minor units as `bigint`**. There are no floats, no clock reads, and no randomness.
- One method changes state: `apply(envelope)`. The same ordered log always produces the same
  events and the same `stateHash()`.
- The engine does no I/O. You own the log: persist the envelopes you apply and you can rebuild
  everything with `replay()`.

## Install (inside the Built/ workspace)

```jsonc
// your package.json
"dependencies": { "@counterpoint/engine": "file:../49_Counterpoint/packages/engine" }
```
```bash
(cd ../49_Counterpoint && npm install && npm run build:engine)   # builds packages/engine/dist
```

## The model in five lines

1. A **command** (`Command`) wrapped in an **envelope** `{ seq, ts, cmd }`. `seq` must be exactly
   `previous + 1`, and `ts` (ms) is assigned by *your* log, not the engine.
2. `apply()` validates, mutates, and returns `{ events, outcome, touched, changedOrders, changedBalances }`.
3. Business errors (bad tick, insufficient funds...) are **not thrown**. They come back as
   `outcome.kind === "rejected"` or a `REJECTED` order, with a stable `ErrorCode`, and are logged
   as events. Only bugs throw (`InvariantViolation`), and then the state should be rebuilt from the log.
4. Funds are **reserved** on acceptance (`available → reserved`, a ledger transaction) and released
   on cancel or fill.
5. Single writer: one `Exchange` instance, one thread of control, commands in order.

## Quick start

```ts
import { Exchange, assertInvariants, type Command } from "@counterpoint/engine";

const ex = new Exchange();
let seq = 0;
const run = (cmd: Command) => ex.apply({ seq: ++seq, ts: Date.now(), cmd });

run({ type: "CreateMarket", market: {
  symbol: "YES-RAIN", base: "YES-RAIN", quote: "PTS",
  baseScale: 1n,   // shares are whole units
  tickSize: 1n,    // price in points per share (1..99)
  lotSize: 1n,
  minNotional: 0n,
}});
run({ type: "CreateAccount", accountId: "alice" });
run({ type: "CreateAccount", accountId: "bob" });
run({ type: "Deposit", accountId: "alice", asset: "PTS", amount: 1_000n });

// bob needs shares to sell: mint them with a balanced Transfer (see "Settlement layers")
run({ type: "Transfer", kind: "mint", memo: "rain-2026", legs: [
  { account: "sys:issuance", asset: "YES-RAIN", amount: -10n },
  { account: "bob", asset: "YES-RAIN", amount: 10n },
]});

run({ type: "PlaceOrder", accountId: "bob", symbol: "YES-RAIN", clientOrderId: "b1",
      side: "sell", orderType: "limit", tif: "GTC", price: 62n, qty: 10n });
const r = run({ type: "PlaceOrder", accountId: "alice", symbol: "YES-RAIN", clientOrderId: "a1",
      side: "buy", orderType: "limit", tif: "IOC", price: 65n, qty: 4n });

r.outcome;                 // { kind: "order", order: { state: "FILLED", filled: 4n, ... }, duplicate: false }
r.events.map(e => e.type); // ["LedgerPosted"(reserve), "OrderAccepted", "Trade", "LedgerPosted"(trade), "OrderFilled", ...]
ex.depth("YES-RAIN");      // { bids: [], asks: [[62n, 6n, 1]] }
assertInvariants(ex);      // throws if any of INV-1..8 is broken
ex.stateHash();            // "9f2c…" (64 hex chars)
```

## Commands

| `type` | Fields | Notes |
|---|---|---|
| `CreateAccount` | `accountId` | `[A-Za-z0-9_-]{1,64}` |
| `Deposit` | `accountId, asset, amount` | Simulated issuance: `sys:issuance` → user `available`. |
| `CreateMarket` | `market: MarketConfig` | `tickSize * lotSize` must be divisible by `baseScale`. |
| `SetMarketStatus` | `symbol, status: "open" \| "halted" \| "closed"` | `halted` rejects new orders, keeps the book. `closed` cancels all orders. |
| `PlaceOrder` | `accountId, symbol, clientOrderId, side, orderType, tif, price?, qty` | Limit: `price` required, `tif` GTC or IOC. Market: no price, `tif` must be IOC. |
| `CancelOrder` | `accountId, orderId` | Another account's order is reported as `ORDER_NOT_FOUND`. |
| `CancelAll` | `symbol, accountId?, reason?` | All orders in a market, or one account's. |
| `Transfer` | `kind, memo?, legs: {account, asset, amount}[]` | Generic balanced transfer between user `available` buckets and `sys:<name>` accounts. The legs must sum to zero per asset, and only `sys:issuance` may go negative. |

`MarketConfig = { symbol, base, quote, baseScale, tickSize, lotSize, minNotional }` (bigints).
The price is quote minor units per one whole base unit (`baseScale` base minor units), and
`notional = price * qty / baseScale` is always an exact integer.

## Matching rules

- **Price-time priority** (INV-3): better price first, then earlier arrival. Trades print at the
  maker's price, and a buyer whose limit was better gets the difference released immediately.
- **Partial fills** (INV-4): each fill is `min(taker.remaining, maker.remaining)`.
- **Time in force:** a GTC remainder rests and an IOC remainder is canceled (`IOC_REMAINDER`).
- **Market orders** are IOC. Before accepting, the engine walks the book and reserves the exact
  cost. If nothing can fill, the order is rejected `NO_LIQUIDITY`, and any unfilled remainder is
  canceled `NO_LIQUIDITY`.
- **Self-trade prevention: cancel newest.** A taker that reaches its own resting order stops,
  keeps the fills it already made, and its remainder is canceled `SELF_TRADE_PREVENTION`.
- **Idempotency** (INV-6): `(accountId, clientOrderId)` identifies an order forever.
  - Same parameters: `outcome.duplicate === true`, with the original order and no state change.
  - Different parameters: rejected `DUPLICATE_ORDER`.
  - Writers should call `lookupClientOrder(cmd)` first and answer retries without logging them.
- **State machine** (INV-5): `NEW → PARTIAL → FILLED | CANCELED`, or `REJECTED` at birth. Terminal
  states never change (`canTransition(from, to)`).

## Events

Every event has `eventSeq` (global, gap-free), `seq` (the command) and `ts`.

`AccountCreated · MarketCreated · MarketStatusChanged · Deposited · OrderAccepted · OrderRejected ·
Trade · OrderFilled · OrderCanceled · LedgerPosted · CommandRejected`

`LedgerPosted.tx` is a full double-entry transaction: `{ id, kind, ref, seq, ts, postings[] }`.
Each posting has `{ ledgerAccount, accountId, bucket, asset, amount }`. The ledger account keys are:

- `acct:<id>:<asset>:available`
- `acct:<id>:<asset>:reserved`
- `sys:<name>:<asset>`

## Public API

```ts
class Exchange {
  apply(env: CommandEnvelope): ApplyResult;           // the only mutator
  readonly seq: number;                                // last applied seq
  readonly lastEventSeq: number;
  readonly ledger: Ledger;                             // balance(key), available(id, asset), reserved(id, asset), entries(), totals()
  lookupClientOrder(cmd): { order, sameParams } | undefined; // idempotency pre-check
  getOrder(id): OrderView | undefined;
  getOrderByClientId(accountId, clientOrderId): OrderView | undefined;
  openOrders({ accountId?, symbol? }): OrderView[];
  allOrders(): OrderView[];
  balances(accountId): { asset, available, reserved }[];
  market(symbol) / markets(): Market[];
  book(symbol): OrderBook | undefined;                 // bids/asks BookSide with .levels (best first), levelQty(side, price)
  depth(symbol, n = 20): { bids, asks: [price, qty, orderCount][] };
  walk(symbol, side, accountId, qty): { fillable, notional }; // what a market order would take right now
  stateHash(): string;                                 // SHA-256 over canonicalLines()
  snapshot(): ExchangeSnapshot;                        // JSON-safe (bigints as strings)
  static restore(s: ExchangeSnapshot): Exchange;
}

replay(log: Iterable<CommandEnvelope>, { from?: ExchangeSnapshot, toSeq?, onApply? }): Exchange;
replayAsync(log: AsyncIterable<CommandEnvelope>, opts): Promise<Exchange>;
verifyDeterminism(log): { first, second, equal };

checkInvariants(ex): Violation[];  assertInvariants(ex): void;    // INV-1, 2, 3, 4, 5, 8 on the whole state
canTransition(from, to): boolean;  isOpen(state): boolean;

decodeCommand(json): Command;  toJSONValue(x);  bigintReplacer;   // the log's JSON codec
parseDecimal("12.34", 2) === 1234n;  formatDecimal(1234n, 2) === "12.34";  notional(price, qty, baseScale);
ERROR_CODES, EngineRejection, InvariantViolation, MAX_AMOUNT (10^30)
```

Types: `Command, CommandEnvelope, ApplyResult, Outcome, EngineEvent, OrderView, Trade, Market,
MarketConfig, LedgerTransaction, Posting, TransferLeg, Side, OrderType, TimeInForce, OrderState,
CancelReason, ErrorCode`.

## Settlement layers (for a points-only prediction market, P3)

The engine knows nothing about outcomes, so model each outcome as an asset and settle with `Transfer`:

- **Mint a complete set:** `user PTS -100`, `sys:escrow PTS +100`, `sys:issuance YES -1`,
  `user YES +1`, `sys:issuance NO -1`, `user NO +1`. One `Transfer`, balanced per asset.
- **Resolve:**
  1. `SetMarketStatus closed`. This cancels the open orders and releases their reservations.
  2. For each holder of the winning share: `user YES -n`, `sys:issuance YES +n`,
     `sys:escrow PTS -100n`, `user PTS +100n`.
- Use points with no cash value. `checkInvariants` still holds: escrow is a non-negative system
  account, and issuance carries the minted supply.

## Durability is your job

The engine is a pure state machine. The server in `apps/server` shows the full pattern:

- one writer, holding a Postgres advisory lock;
- group commit of commands, events and projections in one transaction;
- acknowledge after COMMIT;
- rebuild from `snapshot + replay` if a commit fails;
- verify the snapshot hash on recovery.

Copy that pattern rather than mutating an `Exchange` you have not logged.

## Tests

`npm test -w @counterpoint/engine`:

- ledger properties;
- matching unit tests;
- fast-check property tests against a naive reference matcher;
- seeded 20,000-command streams;
- replay, snapshot and codec determinism.
