/** Stable error codes. Clients may switch on these; they never change meaning. */
export const ERROR_CODES = [
  "INSUFFICIENT_FUNDS",
  "INVALID_TICK",
  "INVALID_LOT",
  "INVALID_PRICE",
  "INVALID_QUANTITY",
  "INVALID_TIME_IN_FORCE",
  "INVALID_SIDE",
  "INVALID_ORDER_TYPE",
  "INVALID_CLIENT_ORDER_ID",
  "BELOW_MIN_NOTIONAL",
  "AMOUNT_OUT_OF_RANGE",
  "NO_LIQUIDITY",
  "DUPLICATE_ORDER",
  "MARKET_NOT_FOUND",
  "MARKET_HALTED",
  "MARKET_EXISTS",
  "INVALID_MARKET",
  "ACCOUNT_NOT_FOUND",
  "ACCOUNT_EXISTS",
  "INVALID_ACCOUNT_ID",
  "ORDER_NOT_FOUND",
  "ORDER_NOT_OPEN",
  "INVALID_ASSET",
  "INVALID_TRANSFER",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** A business rejection of a command (bad input, insufficient funds...). Expected; logged as an event. */
export class EngineRejection extends Error {
  constructor(
    public readonly code: ErrorCode,
    public readonly detail?: string,
  ) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "EngineRejection";
  }
}

/**
 * An invariant was about to be broken. This is a bug, never a user error: the engine
 * throws before mutating state so the command can be investigated, and callers should
 * halt the market rather than continue.
 */
export class InvariantViolation extends Error {
  constructor(
    public readonly invariant: string,
    message: string,
  ) {
    super(`${invariant} violated: ${message}`);
    this.name = "InvariantViolation";
  }
}
