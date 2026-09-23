/**
 * HTTP routes for modules 41.7 Basis, 41.8 Sentinel and 41.9 Wayfinder. Simulated funds only.
 *
 *   GET /v1/portfolio/positions   (auth)   FIFO positions and P&L from the account's fills
 *   GET /v1/portfolio/risk        (auth)   concentration, exposure, max drawdown, limit alerts
 *   GET /v1/route/quote           (public) smart-order-router plan across simulated venues
 *
 * The engine functions are pure; this file only loads rows, converts units and formats strings.
 */
import {
  BPS,
  DEFAULT_LIMITS,
  PositionBook,
  concentration,
  drawdownBps,
  equityCurve,
  evaluateLimits,
  fillsFor,
  maxDrawdown,
  parseDecimal,
  route,
  simulatedVenues,
  valueHoldings,
  venueFromDepth,
  type Market,
  type RiskLimits,
  type RoutePlan,
  type Side,
  type Trade,
  type Venue,
} from "@counterpoint/engine";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { decimalsOf } from "./assets.js";
import { fmtAsset, fmtPrice, fmtQty, parseQty } from "./fmt.js";
import type { Writer } from "./writer.js";

const QUOTE = "CRD";
/** Rows read per request: bounds memory and time. Responses say when this cut the history short. */
const MAX_ROWS = 20_000;
const DECIMAL = /^\d{1,30}(\.\d{1,18})?$/;

interface Deps {
  pool: pg.Pool;
  writer: Writer;
  auth: (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
}

interface TradeRow {
  id: string;
  symbol: string;
  price: string;
  qty: string;
  buy_account_id: string;
  sell_account_id: string;
  buy_order_id: string;
  sell_order_id: string;
  maker_order_id: string;
  taker_side: Side;
  seq: string;
  ts_ms: string;
}

const TRADE_COLS = "id, symbol, price::text, qty::text, buy_account_id, sell_account_id, buy_order_id, sell_order_id, maker_order_id, taker_side, seq, ts_ms";

function rowToTrade(r: TradeRow): Trade {
  return {
    id: Number(r.id),
    symbol: r.symbol,
    price: BigInt(r.price),
    qty: BigInt(r.qty),
    buyOrderId: Number(r.buy_order_id),
    sellOrderId: Number(r.sell_order_id),
    buyAccountId: r.buy_account_id,
    sellAccountId: r.sell_account_id,
    makerOrderId: Number(r.maker_order_id),
    takerOrderId: Number(r.maker_order_id === r.buy_order_id ? r.sell_order_id : r.buy_order_id),
    takerSide: r.taker_side,
    seq: Number(r.seq),
    ts: Number(r.ts_ms),
  };
}

function fail(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message } });
}

export function registerPortfolioRoutes(app: FastifyInstance, { pool, writer, auth }: Deps): void {
  const markets = (): Market[] => writer.exchange.markets();
  const scaleOf = (symbol: string) => writer.exchange.market(symbol)?.baseScale;

  async function lastPrices(): Promise<Map<string, bigint>> {
    const r = await pool.query<{ symbol: string; price: string }>("SELECT DISTINCT ON (symbol) symbol, price::text FROM trades ORDER BY symbol, id DESC");
    return new Map(r.rows.map((x) => [x.symbol, BigInt(x.price)]));
  }

  // ------------------------------------------------------------ Basis

  app.get("/v1/portfolio/positions", { preHandler: auth }, async (req) => {
    const me = req.principal!.accountId;
    const r = await pool.query<TradeRow>(`SELECT ${TRADE_COLS} FROM trades WHERE buy_account_id = $1 OR sell_account_id = $1 ORDER BY id ASC LIMIT $2`, [me, MAX_ROWS + 1]);
    const truncated = r.rows.length > MAX_ROWS;
    const trades = r.rows.slice(0, MAX_ROWS).map(rowToTrade);
    const marks = await lastPrices();
    const book = new PositionBook(scaleOf);
    book.applyAll(fillsFor(trades, me));
    const positions = book.snapshot(marks).map((p) => {
      const m = writer.exchange.market(p.symbol)!;
      const q = (v: bigint) => fmtQty(m, v);
      const c = (v: bigint | null) => (v === null ? null : fmtAsset(m.quote, v));
      return {
        symbol: p.symbol,
        base: m.base,
        quote: m.quote,
        openQuantity: q(p.openQty),
        costBasis: c(p.costBasis),
        averageCost: p.avgCost === null ? null : fmtPrice(m, p.avgCost),
        mark: p.mark === null ? null : fmtPrice(m, p.mark),
        marketValue: c(p.marketValue),
        realizedPnl: c(p.realizedPnl),
        unrealizedPnl: c(p.unrealizedPnl),
        fees: c(p.fees),
        boughtQuantity: q(p.bought),
        soldQuantity: q(p.sold),
        untrackedSoldQuantity: q(p.untrackedSold),
        lots: p.lots.map((l) => ({ price: fmtPrice(m, l.price), quantity: q(l.qty) })),
      };
    });
    // Totals are in the single quote asset (every market quotes CRD).
    let realized = 0n;
    let unrealized = 0n;
    let unmarked = false;
    for (const p of book.snapshot(marks)) {
      realized += p.realizedPnl;
      if (p.unrealizedPnl === null) unmarked = unmarked || p.openQty > 0n;
      else unrealized += p.unrealizedPnl;
    }
    return {
      simulation: true,
      quoteAsset: QUOTE,
      method: "FIFO",
      fills: fillsFor(trades, me).length,
      truncated,
      positions,
      totals: { realizedPnl: fmtAsset(QUOTE, realized), unrealizedPnl: unmarked ? null : fmtAsset(QUOTE, unrealized) },
      notes: ["Inventory received as deposits has no cost basis; selling it is reported as untrackedSoldQuantity and books no P&L."],
    };
  });

  // ------------------------------------------------------------ Sentinel

  const LimitsQuery = z
    .object({
      maxPositionBps: z.coerce.number().int().min(0).max(10_000).optional(),
      maxExposureBps: z.coerce.number().int().min(0).max(10_000).optional(),
      maxDrawdownBps: z.coerce.number().int().min(0).max(10_000).optional(),
      minCash: z.string().regex(DECIMAL).optional(),
    })
    .strict();

  app.get<{ Querystring: Record<string, string | undefined> }>("/v1/portfolio/risk", { preHandler: auth }, async (req, reply) => {
    const parsed = LimitsQuery.safeParse(req.query);
    if (!parsed.success) return fail(reply, 400, "VALIDATION_FAILED", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const q = parsed.data;
    let minCash = DEFAULT_LIMITS.minCash;
    if (q.minCash !== undefined) {
      try {
        minCash = parseDecimal(q.minCash, decimalsOf(QUOTE));
      } catch {
        return fail(reply, 400, "VALIDATION_FAILED", "minCash has too many decimal places");
      }
    }
    const limits: Required<RiskLimits> = {
      maxPositionBps: q.maxPositionBps ?? DEFAULT_LIMITS.maxPositionBps,
      maxExposureBps: q.maxExposureBps ?? DEFAULT_LIMITS.maxExposureBps,
      maxDrawdownBps: q.maxDrawdownBps ?? DEFAULT_LIMITS.maxDrawdownBps,
      minCash,
    };
    const me = req.principal!.accountId;
    const marks = await lastPrices();

    const bal = await pool.query<{ asset: string; available: string; reserved: string }>("SELECT asset, available::text, reserved::text FROM balances WHERE account_id = $1", [me]);
    const balances = bal.rows.map((b) => ({ asset: b.asset, qty: BigInt(b.available) + BigInt(b.reserved) }));
    const priceOf = (asset: string) => {
      const m = markets().find((x) => x.base === asset && x.quote === QUOTE);
      const price = m ? marks.get(m.symbol) : undefined;
      return m && price !== undefined ? { price, baseScale: m.baseScale } : undefined;
    };
    const { holdings, unvalued } = valueHoldings(balances, QUOTE, priceOf);
    const conc = concentration(holdings, QUOTE);

    // Drawdown: replay the account's fills over the tape of every trade in the markets it traded.
    const own = await pool.query<{ symbol: string; first: string }>(
      "SELECT symbol, MIN(id)::text AS first FROM trades WHERE buy_account_id = $1 OR sell_account_id = $1 GROUP BY symbol",
      [me],
    );
    let curve: ReturnType<typeof equityCurve> = [];
    let truncated = false;
    if (own.rows.length > 0) {
      const firstId = own.rows.reduce((m, r) => (BigInt(r.first) < m ? BigInt(r.first) : m), BigInt(own.rows[0]!.first));
      const tape = await pool.query<TradeRow>(`SELECT ${TRADE_COLS} FROM trades WHERE symbol = ANY($1) AND id >= $2 ORDER BY id ASC LIMIT $3`, [own.rows.map((r) => r.symbol), firstId.toString(), MAX_ROWS + 1]);
      truncated = tape.rows.length > MAX_ROWS;
      curve = equityCurve(tape.rows.slice(0, MAX_ROWS).map(rowToTrade), me, scaleOf);
    }
    const finalPnl = curve.length ? curve[curve.length - 1]!.pnl : 0n;
    const startEquity = conc.total - finalPnl > 0n ? conc.total - finalPnl : 0n;
    const dd = maxDrawdown(curve.map((p) => p.pnl));
    const ddBps = drawdownBps(dd, startEquity);
    const cash = holdings.find((h) => h.asset === QUOTE)?.value ?? 0n;
    const alerts = evaluateLimits({ topPositionBps: conc.topPositionBps, topPositionAsset: conc.topPositionAsset, exposureBps: conc.exposureBps, drawdownBps: ddBps, cash }, limits);

    return {
      simulation: true,
      quoteAsset: QUOTE,
      totalValue: fmtAsset(QUOTE, conc.total),
      holdings: conc.shares.map((s) => ({ asset: s.asset, value: fmtAsset(QUOTE, s.value), shareBps: s.bps })),
      unvalued,
      hhiBps: conc.hhiBps,
      topPosition: conc.topPositionAsset === null ? null : { asset: conc.topPositionAsset, shareBps: conc.topPositionBps },
      exposureBps: conc.exposureBps,
      drawdown: {
        max: fmtAsset(QUOTE, dd.max),
        bps: ddBps,
        peakPnl: fmtAsset(QUOTE, dd.peakValue),
        currentPnl: fmtAsset(QUOTE, finalPnl),
        points: curve.length,
        truncated,
        curve: sample(curve.map((p) => fmtAsset(QUOTE, p.pnl)), 120),
      },
      limits: { maxPositionBps: limits.maxPositionBps, maxExposureBps: limits.maxExposureBps, maxDrawdownBps: limits.maxDrawdownBps, minCash: fmtAsset(QUOTE, limits.minCash) },
      alerts: alerts.map((a) => ({
        code: a.code,
        level: a.level,
        subject: a.subject,
        value: a.code === "LOW_CASH" ? fmtAsset(QUOTE, a.value) : a.value.toString(),
        limit: a.code === "LOW_CASH" ? fmtAsset(QUOTE, a.limit) : a.limit.toString(),
        unit: a.code === "LOW_CASH" ? QUOTE : "bps",
      })),
      notes: ["Drawdown is on the account's trade P&L curve (realized + unrealized at last traded price - fees); deposits are not flows in it."],
    };
  });

  // ------------------------------------------------------------ Wayfinder

  const RouteQuery = z.object({ symbol: z.string().min(1).max(48), side: z.enum(["buy", "sell"]), quantity: z.string().regex(DECIMAL, "decimal string") }).strict();

  app.get<{ Querystring: Record<string, string | undefined> }>("/v1/route/quote", async (req, reply) => {
    const parsed = RouteQuery.safeParse(req.query);
    if (!parsed.success) return fail(reply, 400, "VALIDATION_FAILED", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    const { symbol, side, quantity } = parsed.data;
    const m = writer.exchange.market(symbol);
    if (!m) return fail(reply, 404, "MARKET_NOT_FOUND", "unknown market");
    let qty: bigint;
    try {
      qty = parseQty(m, quantity);
    } catch {
      return fail(reply, 422, "INVALID_QUANTITY", "too many decimal places");
    }
    if (qty <= 0n || qty % m.lotSize !== 0n) return fail(reply, 422, "INVALID_LOT", "quantity must be a positive multiple of the lot size");
    const depth = writer.exchange.depth(symbol, 50);
    const venues: Venue[] = [venueFromDepth("COUNTERPOINT", 0, depth)];
    const bestBid = depth.bids[0]?.[0];
    const bestAsk = depth.asks[0]?.[0];
    const mid = bestBid !== undefined && bestAsk !== undefined ? (bestBid + bestAsk) / 2n : ((await lastPrices()).get(symbol) ?? bestBid ?? bestAsk);
    if (mid !== undefined) venues.push(...simulatedVenues(m, mid));
    const plan = route(venues, m.baseScale, side, qty);
    return { simulation: true, symbol, ...planJson(m, plan), venuesConsidered: venues.map((v) => ({ venue: v.name, feeBps: v.feeBps, simulated: v.name !== "COUNTERPOINT" })) };
  });
}

function planJson(m: Market, p: RoutePlan) {
  const money = (v: bigint) => fmtAsset(m.quote, v);
  const scaledToQuote = (v: bigint) => fmtScaled(m, v);
  return {
    side: p.side,
    requested: fmtQty(m, p.requested),
    routed: fmtQty(m, p.routed),
    unfilled: fmtQty(m, p.unfilled),
    slices: p.slices.map((s) => ({ venue: s.venue, price: fmtPrice(m, s.price), quantity: fmtQty(m, s.qty), notional: money(s.notional) })),
    venues: p.venues.map((v) => ({ venue: v.venue, feeBps: v.feeBps, quantity: fmtQty(m, v.qty), notional: money(v.notional), fee: money(v.fee) })),
    grossNotional: money(p.grossNotional),
    fees: money(p.fees),
    netNotional: money(p.netNotional),
    averagePrice: p.avgPrice === null ? null : fmtPrice(m, p.avgPrice),
    netAveragePrice: p.netPrice === null ? null : fmtPrice(m, p.netPrice),
    bestSingleVenue: p.baseline ? { venue: p.baseline.venue, netNotional: money(p.baseline.netNotional) } : null,
    improvement: p.improvementScaled === null ? null : scaledToQuote(p.improvementScaled),
  };
}

/** `scaled` is in quote minor units times 10,000; show it as a quote amount rounded down. */
function fmtScaled(m: Market, scaled: bigint): string {
  return fmtAsset(m.quote, scaled / BPS);
}

/** Keep at most `n` evenly spaced points, always including the last. */
function sample<T>(xs: T[], n: number): T[] {
  if (xs.length <= n) return xs;
  const out: T[] = [];
  for (let i = 0; i < n; i++) out.push(xs[Math.floor((i * (xs.length - 1)) / (n - 1))]!);
  return out;
}
