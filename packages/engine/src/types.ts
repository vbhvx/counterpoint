/**
 * Core types for the Counterpoint engine.
 *
 * All amounts are integers in minor units, held as `bigint`. Nothing in the engine
 * uses floating point, reads the clock, or draws random numbers: the same ordered
 * command log always produces the same events and the same state hash.
 */
import type { ErrorCode } from "./errors.js";

export type Side = "buy" | "sell";
export type OrderType = "limit" | "market";
export type TimeInForce = "GTC" | "IOC";
export type OrderState = "NEW" | "PARTIAL" | "FILLED" | "CANCELED" | "REJECTED";
export type MarketStatus = "open" | "halted" | "closed";
export type Bucket = "available" | "reserved";

export type CancelReason =
  | "USER"
  | "IOC_REMAINDER"
  | "NO_LIQUIDITY"
  | "SELF_TRADE_PREVENTION"
  | "MARKET_CLOSED"
  | "ADMIN";

/**
 * Market configuration. Prices are quote minor units per ONE whole base unit
 * (`baseScale` base minor units). Quantities are base minor units.
 *
 * notional(price, qty) = price * qty / baseScale, in quote minor units.
 * `tickSize * lotSize` must be divisible by `baseScale`, so every notional is an
 * exact integer and no rounding ever happens.
 *
 * Example: base SIM with 3 decimals (baseScale 1000), quote CRD with 2 decimals,
 * tick 100 (1.00 CRD), lot 10 (0.010 SIM): 100 * 10 = 1000, divisible by 1000.
 * A points-only prediction market uses baseScale 1, tick 1, lot 1.
 */
export interface MarketConfig {
  symbol: string;
  base: string;
  quote: string;
  baseScale: bigint;
  tickSize: bigint;
  lotSize: bigint;
  /** Minimum limit-order notional in quote minor units (0 disables). */
  minNotional: bigint;
}

export interface Market extends MarketConfig {
  status: MarketStatus;
}

/** A posting in a generic ledger transfer. `account` is a user account id or `sys:<name>`. */
export interface TransferLeg {
  account: string;
  asset: string;
  /** Signed amount: negative debits the account, positive credits it. */
  amount: bigint;
}

// ---------------------------------------------------------------- commands

export type Command =
  | { type: "CreateAccount"; accountId: string }
  | { type: "Deposit"; accountId: string; asset: string; amount: bigint }
  | { type: "CreateMarket"; market: MarketConfig }
  | { type: "SetMarketStatus"; symbol: string; status: MarketStatus }
  | {
      type: "PlaceOrder";
      accountId: string;
      symbol: string;
      clientOrderId: string;
      side: Side;
      orderType: OrderType;
      tif: TimeInForce;
      /** Required for limit orders, must be absent/null for market orders. */
      price?: bigint | null;
      qty: bigint;
    }
  | { type: "CancelOrder"; accountId: string; orderId: number }
  /** Cancel every open order in a market (optionally only one account's). Admin/settlement use. */
  | { type: "CancelAll"; symbol: string; accountId?: string; reason?: CancelReason }
  /**
   * Generic double-entry transfer between available buckets of user accounts and
   * system accounts (`sys:<name>`). Legs must sum to zero per asset. Only
   * `sys:issuance` may go negative. Used by settlement layers (e.g. a points-only
   * prediction market minting and redeeming outcome shares).
   */
  | { type: "Transfer"; kind: string; memo?: string; legs: TransferLeg[] };

/** A command with its position in the ordered log. `ts` is assigned by the log, never by the engine. */
export interface CommandEnvelope {
  seq: number;
  ts: number;
  cmd: Command;
}

// ---------------------------------------------------------------- state views

export interface OrderView {
  id: number;
  accountId: string;
  clientOrderId: string;
  symbol: string;
  side: Side;
  type: OrderType;
  tif: TimeInForce;
  price: bigint | null;
  qty: bigint;
  remaining: bigint;
  filled: bigint;
  /** Funds still reserved for this order (quote for buys, base for sells). */
  reserved: bigint;
  state: OrderState;
  rejectReason: ErrorCode | null;
  cancelReason: CancelReason | null;
  createdSeq: number;
  updatedSeq: number;
  ts: number;
}

export interface Posting {
  /** Ledger account key, e.g. `acct:alice:available`, `sys:issuance`. */
  ledgerAccount: string;
  /** User account id, or null for system accounts. */
  accountId: string | null;
  bucket: Bucket | null;
  asset: string;
  amount: bigint;
}

export interface LedgerTransaction {
  id: number;
  kind: "deposit" | "reserve" | "release" | "trade" | "transfer" | string;
  /** What caused it, e.g. `order:12`, `trade:7`. */
  ref: string;
  seq: number;
  ts: number;
  postings: Posting[];
}

export interface Trade {
  id: number;
  symbol: string;
  price: bigint;
  qty: bigint;
  buyOrderId: number;
  sellOrderId: number;
  buyAccountId: string;
  sellAccountId: string;
  makerOrderId: number;
  takerOrderId: number;
  takerSide: Side;
  seq: number;
  ts: number;
}

// ---------------------------------------------------------------- events

interface EventBase {
  /** Global, gap-free event sequence. */
  eventSeq: number;
  /** Seq of the command that produced the event. */
  seq: number;
  ts: number;
}

export type EngineEvent = EventBase &
  (
    | { type: "AccountCreated"; accountId: string }
    | { type: "MarketCreated"; market: Market }
    | { type: "MarketStatusChanged"; symbol: string; status: MarketStatus }
    | { type: "Deposited"; accountId: string; asset: string; amount: bigint }
    | { type: "OrderAccepted"; order: OrderView }
    | {
        type: "OrderRejected";
        orderId: number;
        accountId: string;
        clientOrderId: string;
        symbol: string;
        reason: ErrorCode;
      }
    | { type: "Trade"; trade: Trade; makerRemaining: bigint; takerRemaining: bigint }
    | { type: "OrderFilled"; orderId: number; accountId: string; symbol: string }
    | {
        type: "OrderCanceled";
        orderId: number;
        accountId: string;
        symbol: string;
        reason: CancelReason;
        remaining: bigint;
      }
    | { type: "LedgerPosted"; tx: LedgerTransaction }
    | { type: "CommandRejected"; command: Command["type"]; reason: ErrorCode; detail?: string }
  );

export type EventType = EngineEvent["type"];

/** A price level touched by a command; read the new total from the book. */
export interface TouchedLevel {
  symbol: string;
  side: Side;
  price: bigint;
}

export type Outcome =
  | { kind: "order"; order: OrderView; duplicate: boolean }
  | { kind: "cancel"; order: OrderView }
  | { kind: "ok" }
  | { kind: "rejected"; reason: ErrorCode; detail?: string };

export interface ApplyResult {
  seq: number;
  events: EngineEvent[];
  outcome: Outcome;
  /** Book levels changed by this command (for market-data deltas). */
  touched: TouchedLevel[];
  /** Orders whose state changed (for projections). */
  changedOrders: number[];
  /** Ledger balance keys changed (for projections). */
  changedBalances: string[];
}
