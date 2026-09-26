/**
 * @counterpoint/engine — public API.
 *
 * A deterministic, single-writer exchange core on simulated funds:
 *   Ledger (49) · OrderBook (54) · Exchange/orders (53) · matching (55) · replay (58)
 *
 * Usage:
 *   const ex = new Exchange();
 *   const r = ex.apply({ seq: 1, ts: Date.now(), cmd: { type: "CreateAccount", accountId: "alice" } });
 *   r.events  // what happened, in order
 *   ex.stateHash()  // compare after replay
 */
export { Exchange, canTransition, isOpen } from "./exchange.js";
export type { ExchangeSnapshot, BalanceView, MarketWalk } from "./exchange.js";
export { Ledger, ISSUANCE, userKey, systemKey, parseKey } from "./ledger.js";
export { OrderBook, BookSide, Level } from "./book.js";
export { checkInvariants, assertInvariants } from "./invariants.js";
export type { Violation } from "./invariants.js";
export { replay, replayAsync, verifyDeterminism } from "./replay.js";
export type { ReplayOptions } from "./replay.js";
export { decodeCommand, encodeEvent, toJSONValue, bigintReplacer } from "./codec.js";
export { sha256Lines } from "./hash.js";
export {
  MAX_AMOUNT,
  notional,
  parseDecimal,
  formatDecimal,
  scaleDecimals,
} from "./amount.js";
export { ERROR_CODES, EngineRejection, InvariantViolation } from "./errors.js";
export type { ErrorCode } from "./errors.js";
export type * from "./types.js";
export { PositionBook, fillsFor } from "./portfolio/basis.js";
export type { Fill, Lot, Position, ScaleOf } from "./portfolio/basis.js";
export {
  BPS,
  DEFAULT_LIMITS,
  concentration,
  drawdownBps,
  equityCurve,
  evaluateLimits,
  maxDrawdown,
  valueHoldings,
} from "./portfolio/sentinel.js";
export type { Alert, AlertCode, Balance, Concentration, CurvePoint, Drawdown, Holding, PriceOf, RiskLimits, RiskMetrics, Share } from "./portfolio/sentinel.js";
export { Venue, execute, planFills, quoteVenue, route, simulatedVenues, venueFromDepth } from "./portfolio/wayfinder.js";
export type { BookLevel, GridMarket, RoutePlan, Slice, VenueFill } from "./portfolio/wayfinder.js";
