/** Formatting between engine minor units and API decimal strings. */
import { formatDecimal, parseDecimal, scaleDecimals, type Market, type OrderView, type Trade } from "@counterpoint/engine";
import { decimalsOf } from "./assets.js";

export const baseDecimals = (m: Market): number => scaleDecimals(m.baseScale);
export const quoteDecimals = (m: Market): number => decimalsOf(m.quote);

export const fmtPrice = (m: Market, v: bigint): string => formatDecimal(v, quoteDecimals(m));
export const fmtQty = (m: Market, v: bigint): string => formatDecimal(v, baseDecimals(m));
export const fmtAsset = (asset: string, v: bigint): string => formatDecimal(v, decimalsOf(asset));

export const parsePrice = (m: Market, s: string): bigint => parseDecimal(s, quoteDecimals(m));
export const parseQty = (m: Market, s: string): bigint => parseDecimal(s, baseDecimals(m));

export function marketJson(m: Market) {
  return {
    symbol: m.symbol,
    base: m.base,
    quote: m.quote,
    status: m.status,
    tickSize: fmtPrice(m, m.tickSize),
    lotSize: fmtQty(m, m.lotSize),
    minNotional: fmtAsset(m.quote, m.minNotional),
    priceDecimals: quoteDecimals(m),
    quantityDecimals: baseDecimals(m),
  };
}

export function orderJson(m: Market | undefined, o: OrderView) {
  const p = (v: bigint) => (m ? fmtPrice(m, v) : v.toString());
  const q = (v: bigint) => (m ? fmtQty(m, v) : v.toString());
  return {
    id: String(o.id),
    clientOrderId: o.clientOrderId,
    symbol: o.symbol,
    side: o.side,
    type: o.type,
    timeInForce: o.tif,
    price: o.price === null ? null : p(o.price),
    quantity: q(o.qty),
    filled: q(o.filled),
    remaining: q(o.remaining),
    state: o.state,
    rejectReason: o.rejectReason,
    cancelReason: o.cancelReason,
    seq: o.createdSeq,
    updatedSeq: o.updatedSeq,
    createdAt: new Date(o.ts).toISOString(),
  };
}

export function tradeJson(m: Market, t: Trade) {
  return {
    id: String(t.id),
    symbol: t.symbol,
    price: fmtPrice(m, t.price),
    quantity: fmtQty(m, t.qty),
    takerSide: t.takerSide,
    seq: t.seq,
    ts: t.ts,
  };
}
