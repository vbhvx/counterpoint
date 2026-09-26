/**
 * JSON codec for commands and events. Bigints are written as strings tagged by field name, so
 * the log is plain JSON that any language can read. Decoding is the exact inverse.
 */
import type { Command, EngineEvent } from "./types.js";

/** JSON.stringify replacer: bigint -> decimal string. */
export function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

export function toJSONValue<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value, bigintReplacer));
}

const BIG = (v: unknown): bigint => BigInt(v as string);
const BIG_OR_NULL = (v: unknown): bigint | null => (v === null || v === undefined ? null : BigInt(v as string));

/** Decode a command previously encoded with `toJSONValue`. */
export function decodeCommand(raw: unknown): Command {
  const c = raw as Record<string, unknown> & { type: Command["type"] };
  switch (c.type) {
    case "CreateAccount":
      return { type: "CreateAccount", accountId: String(c.accountId) };
    case "Deposit":
      return { type: "Deposit", accountId: String(c.accountId), asset: String(c.asset), amount: BIG(c.amount) };
    case "CreateMarket": {
      const m = c.market as Record<string, unknown>;
      return {
        type: "CreateMarket",
        market: {
          symbol: String(m.symbol),
          base: String(m.base),
          quote: String(m.quote),
          baseScale: BIG(m.baseScale),
          tickSize: BIG(m.tickSize),
          lotSize: BIG(m.lotSize),
          minNotional: BIG(m.minNotional),
        },
      };
    }
    case "SetMarketStatus":
      return { type: "SetMarketStatus", symbol: String(c.symbol), status: c.status as never };
    case "PlaceOrder":
      return {
        type: "PlaceOrder",
        accountId: String(c.accountId),
        symbol: String(c.symbol),
        clientOrderId: String(c.clientOrderId),
        side: c.side as never,
        orderType: c.orderType as never,
        tif: c.tif as never,
        price: BIG_OR_NULL(c.price),
        qty: BIG(c.qty),
      };
    case "CancelOrder":
      return { type: "CancelOrder", accountId: String(c.accountId), orderId: Number(c.orderId) };
    case "CancelAll":
      return {
        type: "CancelAll",
        symbol: String(c.symbol),
        ...(c.accountId ? { accountId: String(c.accountId) } : {}),
        ...(c.reason ? { reason: c.reason as never } : {}),
      };
    case "Transfer":
      return {
        type: "Transfer",
        kind: String(c.kind),
        ...(c.memo ? { memo: String(c.memo) } : {}),
        legs: (c.legs as Array<Record<string, unknown>>).map((l) => ({
          account: String(l.account),
          asset: String(l.asset),
          amount: BIG(l.amount),
        })),
      };
    default:
      throw new Error(`unknown command type ${String((c as { type: unknown }).type)}`);
  }
}

/** Events are stored as JSON; consumers usually want strings anyway, so there is no bigint decode. */
export function encodeEvent(e: EngineEvent): unknown {
  return toJSONValue(e);
}
