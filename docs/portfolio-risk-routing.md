# Modules 41.7 Basis, 41.8 Sentinel, 41.9 Wayfinder

Blueprint sections for three modules added on top of the P2 exchange simulator
(`Ideas/Project-Blueprints/02-Exchange-Simulator.md`). They follow the same method as the parent
blueprint: problem, requirements, invariants, interfaces, failure cases, and the test that proves
each claim. **Simulated funds only.** Nothing here prices, routes or reports real markets.

All three live in `packages/engine/src/portfolio/` as pure, deterministic functions over `bigint`
minor units (no floats, no clock, no randomness). They are added to the engine's public exports
without changing any existing export, so consumers such as `66_Foretell` (`file:../56_Counterpoint`)
are unaffected. The server exposes them under `/v1`, and the web app has panels on `/portfolio`
and `/route`.

Terminology: `notional(price, qty, baseScale)` is the engine's exact quote amount (the parent
blueprint's `tick * lot % baseScale == 0` rule means on-grid values never round).

---

## 41.7 Basis: positions, cost basis, P&L

### 1. Problem
The ledger knows balances, not how a position was built. A trader cannot tell what they paid on
average, what they have locked in, or what is still open.

### 2. Requirements
- BAS-FR-1 Per account and market: open quantity, cost basis of open quantity, average cost.
- BAS-FR-2 Cost basis is **FIFO**: sells consume the oldest lots first.
- BAS-FR-3 Realized P&L from closed quantity; unrealized P&L from open quantity at a caller-supplied mark.
- BAS-FR-4 Fees (optional, integer) are tracked separately, never folded into lots.
- BAS-FR-5 Incremental: fills are applied one at a time; a batch fold gives the same result.

### 3. Invariants
- BAS-1 **Quantity conservation:** `bought - sold_matched = open`, and every sold unit is either
  matched to a lot or reported as `untrackedSold` (inventory that arrived by deposit and has no known cost).
- BAS-2 **P&L conservation:** with no untracked quantity,
  `realized + unrealized = sum(sell notional) - sum(buy notional) + marketValue(open at mark)`.
  Also, for an account traded in the real `Exchange`, `sum(sell) - sum(buy)` equals the change of
  its quote-asset ledger balance (available + reserved) since the last deposit.
- BAS-3 **FIFO:** a sell closes lots in arrival order; a partial close leaves the remainder of the oldest lot first.
- BAS-4 **Exactness:** every lot cost is `notional(lotPrice, qty)`, an exact integer. No rounding anywhere in Basis.
- BAS-5 **Determinism:** same fills in the same order give an identical result.

### 4. Interfaces
- Engine: `PositionBook` (`apply(fill)`, `position(symbol, mark?)`, `snapshot(marks)`), `fillsFor(trades, accountId)`.
- REST: `GET /v1/portfolio/positions` (authenticated, own account only).
- UI: "Positions" panel on `/portfolio`.

### 5. Failure and edge cases
| Case | Handling | Test |
|---|---|---|
| Sell more than tracked lots (deposited inventory) | excess goes to `untrackedSold`, produces no P&L | `basis.test.ts` "untracked" |
| No mark available | unrealized is `null`, never guessed | `basis.test.ts` "no mark" |
| Partial lot consumption | split lot, remainder keeps price and order | FIFO test and property |
| Out-of-range inputs (non-positive qty or price) | rejected with an error | `basis.test.ts` |

### 6. Limits
Long-only (spot: shorts are impossible). Opening inventory from deposits has no cost basis, so it
is reported as untracked rather than invented. No tax lots, no conversion between quote assets.

---

## 41.8 Sentinel: portfolio risk

### 1. Problem
An account can be 95% in one asset, or be deep in a drawdown, without any single order looking wrong.

### 2. Requirements
- SEN-FR-1 Exposure: value of every holding (cash plus positions) in the quote asset at marks.
- SEN-FR-2 Concentration: each holding's share in basis points, and the Herfindahl index (HHI, bps).
- SEN-FR-3 Max drawdown from trade history: an equity curve built by replaying fills and marking
  open positions at the last traded price of each market.
- SEN-FR-4 Simple limit alerts: warn at 80% of a limit, breach above it.

### 3. Invariants
- SEN-1 Shares sum to exactly 10,000 bps (largest-remainder allocation, deterministic ties).
- SEN-2 Max drawdown equals a brute-force `max over i<=j (equity_i - equity_j)`, is never negative,
  and its peak index is not after its trough index.
- SEN-3 A non-decreasing curve has drawdown 0.
- SEN-4 Alert rules are pure and boundary-exact: breach iff `value > limit`; warn iff `value*100 >= limit*80` and not a breach. The cash floor is a lower limit: breach iff `cash < minCash`, warn iff `cash*100 <= minCash*120`.
- SEN-5 Determinism: same inputs, same metrics and same alert order.

### 4. Interfaces
- Engine: `valueHoldings`, `concentration`, `equityCurve`, `maxDrawdown`, `evaluateLimits`.
- REST: `GET /v1/portfolio/risk` (authenticated) with optional limit overrides as query parameters.
- UI: "Risk" panel on `/portfolio` (concentration bars, drawdown, alerts).

### 5. Failure and edge cases
| Case | Handling | Test |
|---|---|---|
| Empty portfolio | zero metrics, no alerts, no divide-by-zero | `sentinel.test.ts` |
| Asset with no market (unvalued) | listed under `unvalued`, excluded from shares | `sentinel.test.ts` |
| Limit of 0 | any positive value breaches | boundary test |

### 6. Limits
The equity curve is the account's **trade P&L** curve (realized plus unrealized, minus fees):
deposits are not flows in it, so drawdown is not distorted by funding, but it also ignores cash that
never traded. Marks are last trades, not mid prices, and advance only when a trade prints. Limits
are static thresholds; there is no VaR or correlation model.

---

## 41.9 Wayfinder: smart order router

### 1. Problem
The same asset can be quoted on several venues with different depth and fees. Filling a whole order
at one venue pays for depth that another venue sells cheaper.

### 2. Requirements
- WAY-FR-1 A `Venue` has its own order book (price levels) and a taker fee in basis points.
- WAY-FR-2 `route(venues, side, qty)` splits the quantity across venues for the best **fee-adjusted** average price.
- WAY-FR-3 The plan reports each slice, the unfilled remainder, totals, and the best single-venue baseline.
- WAY-FR-4 `execute(plan, venues)` consumes liquidity atomically and refuses a stale plan.
- WAY-FR-5 A venue can wrap a real `Exchange` book (`venueFromDepth`), so the router prices the actual simulator.

### 3. Invariants
- WAY-1 **Quantity conservation:** `sum(slices) + unfilled = requested`; `unfilled` is non-zero only when total liquidity is short.
- WAY-2 **Liquidity bound:** no level and no venue is asked for more than it holds.
- WAY-3 **Optimality:** the routed cost equals the exhaustive-search optimum on small instances.
- WAY-4 **Never worse than one venue:** the routed fee-adjusted cost is at most that of every single
  venue that can fill the whole quantity, so the reported improvement `baseline - routed` is never
  negative and never claimed when absent.
- WAY-5 **Determinism:** same books, same plan. Ties break by venue name, then level order.
- WAY-6 **Atomic execution:** after `execute`, each book equals the book before minus its slices; a
  plan made against different books throws and changes nothing.

### 4. Method
Greedy by marginal effective price. A buy at price `p` on a venue with fee `f` bps costs
`p*(10000+f)` per unit (a sell receives `p*(10000-f)`). Marginal prices are non-decreasing within a
venue, so total cost is convex and greedy is optimal. Comparisons are exact `bigint`
cross-multiplications. The optimised quantity is the **scaled cost** `notional * (10000 +/- f)`;
the fee actually charged per venue is `ceil(notional * f / 10000)` on that venue's total, so
charged amounts differ from scaled ones by under one minor unit per venue.

### 5. Interfaces
- Engine: `Venue`, `route`, `quoteVenue`, `execute`, `venueFromDepth`, `simulatedVenues`.
- REST: `GET /v1/route/quote?symbol&side&quantity` (read-only plan; lists the venues used).
- UI: "Smart router" panel on `/route`.

### 6. Failure and edge cases
| Case | Handling | Test |
|---|---|---|
| Quantity exceeds total liquidity | plan fills what exists, reports `unfilled` | `wayfinder.test.ts` |
| Zero or negative quantity | rejected | `wayfinder.test.ts` |
| Equal effective prices on two venues | lower venue name first | tie test |
| Plan stale after books moved | `execute` throws, books unchanged | `wayfinder.test.ts` |
| Fee of 10,000 bps or more | venue rejected at construction | `wayfinder.test.ts` |

### 7. Limits
Venues other than the Counterpoint book are generated, deterministic and labelled simulated: there
is no real second exchange. The HTTP API returns a plan only; it does not place orders on the
synthetic venues. Taker fees are flat bps with no volume tiers, latency or queue position.
