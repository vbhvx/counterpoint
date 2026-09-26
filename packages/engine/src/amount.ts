/**
 * Integer minor-unit helpers. The engine never uses floats for money.
 */
import { EngineRejection } from "./errors.js";

/** Upper bound for any single price, quantity, notional or balance (fits NUMERIC(38,0)). */
export const MAX_AMOUNT = 10n ** 30n;

export function assertInRange(value: bigint, what: string): void {
  if (value < 0n || value > MAX_AMOUNT) {
    throw new EngineRejection("AMOUNT_OUT_OF_RANGE", `${what} out of range`);
  }
}

/** Exact notional in quote minor units. Market config guarantees divisibility for on-grid values. */
export function notional(price: bigint, qty: bigint, baseScale: bigint): bigint {
  const raw = price * qty;
  if (raw % baseScale !== 0n) {
    // Unreachable for validated markets; kept as a guard against silent rounding.
    throw new EngineRejection("INVALID_LOT", "notional is not an integer number of quote units");
  }
  return raw / baseScale;
}

/**
 * Parse a decimal string ("12.34") into minor units with `decimals` places.
 * Rejects more precision than allowed instead of rounding.
 */
export function parseDecimal(text: string, decimals: number): bigint {
  const m = /^(\d{1,31})(?:\.(\d+))?$/.exec(text.trim());
  if (!m) throw new EngineRejection("AMOUNT_OUT_OF_RANGE", `not a decimal: ${text}`);
  const whole = m[1] ?? "0";
  const frac = m[2] ?? "";
  if (frac.length > decimals) {
    throw new EngineRejection("AMOUNT_OUT_OF_RANGE", `too many decimal places (max ${decimals})`);
  }
  const value = BigInt(whole + frac.padEnd(decimals, "0"));
  assertInRange(value, "amount");
  return value;
}

/** Format minor units as a decimal string with `decimals` places. */
export function formatDecimal(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  if (decimals === 0) return (neg ? "-" : "") + abs.toString();
  const s = abs.toString().padStart(decimals + 1, "0");
  return `${neg ? "-" : ""}${s.slice(0, -decimals)}.${s.slice(-decimals)}`;
}

/** Number of decimal places implied by a power-of-ten scale (1000n -> 3). */
export function scaleDecimals(scale: bigint): number {
  let d = 0;
  let s = scale;
  while (s > 1n) {
    if (s % 10n !== 0n) throw new Error("scale must be a power of ten");
    s /= 10n;
    d++;
  }
  return d;
}

export const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);
