/**
 * HTTP API, versioned under /v1. Simulated funds only.
 *
 * Request path for writes: zod validation -> API-key auth -> rate limit -> writer.submit()
 * (idempotency, sequencing, matching, durable commit) -> response.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import { EngineRejection, checkInvariants, type ErrorCode, type Market, type OrderView } from "@counterpoint/engine";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { DEFAULT_MARKETS, FAUCET_AMOUNT, FAUCET_CAP, STARTING_FUNDS } from "../assets.js";
import { hashKey, KeyRing, newAccountId, newApiKey, safeEqual, type Principal } from "../auth.js";
import { LogStore } from "../db/store.js";
import { Secrets } from "../identity/crypto.js";
import { RateLimiter } from "../identity/limiter.js";
import { SESSION_COOKIE, cookieValue, registerIdentityRoutes, sameOrigin } from "../identity/routes.js";
import { FlowError, Identity } from "../identity/service.js";
import { fmtAsset, fmtPrice, fmtQty, marketJson, orderJson, parsePrice, parseQty, tradeJson } from "../fmt.js";
import { CANDLE_INTERVALS, candleJson, MarketDataHub, type HubOptions } from "../md/hub.js";
import { registerPortfolioRoutes } from "../portfolio.js";
import { MAX_REPLAY_SPAN, replayFrames, replayRange, verifyReplay } from "../replay.js";
import { BackpressureError, Writer, type WriterOptions } from "../writer.js";

export interface AppOptions {
  pool: pg.Pool;
  adminToken?: string;
  /** Requests per minute per API key (or IP when anonymous). */
  rateLimitPerMinute?: number;
  accountsPerHourPerIp?: number;
  writer?: WriterOptions;
  hub?: HubOptions;
  webRoot?: string;
  logger?: boolean;
  /** Secret for token digests and the authenticator-secret cipher. Required in production. */
  identitySecret?: string;
  /** Record mail in the dev outbox and serve /v1/dev/mail. Default: on unless NODE_ENV=production. */
  devMail?: boolean;
  /** Also print outgoing (never sent) mail to the console. */
  logMail?: boolean;
  /** Public base URL used in emailed links; default is derived from the request. */
  publicUrl?: string;
}

export interface App {
  fastify: FastifyInstance;
  writer: Writer;
  hub: MarketDataHub;
  store: LogStore;
  keys: KeyRing;
  identity: Identity;
  /** In-memory auth rate limiter (tests may switch it off). */
  limiter: RateLimiter;
  close(): Promise<void>;
}

declare module "fastify" {
  interface FastifyRequest {
    principal: Principal | null;
  }
}

const DECIMAL = /^\d{1,30}(\.\d{1,18})?$/;
const CLIENT_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

const PlaceOrderBody = z
  .object({
    symbol: z.string().min(1).max(48),
    clientOrderId: z.string().regex(CLIENT_ID, "1-64 chars of A-Z a-z 0-9 _ . : -"),
    side: z.enum(["buy", "sell"]),
    type: z.enum(["limit", "market"]),
    timeInForce: z.enum(["GTC", "IOC"]).optional(),
    price: z.string().regex(DECIMAL, "decimal string").optional(),
    quantity: z.string().regex(DECIMAL, "decimal string"),
  })
  .strict();

const CreateAccountBody = z
  .object({
    name: z.string().trim().min(1).max(40).regex(/^[\w .-]+$/u, "letters, digits, space, . _ -"),
    kind: z.enum(["human", "bot"]).default("human"),
  })
  .strict();

/** HTTP status for an engine rejection code. */
function statusFor(code: ErrorCode): number {
  switch (code) {
    case "ORDER_NOT_FOUND":
    case "MARKET_NOT_FOUND":
    case "ACCOUNT_NOT_FOUND":
      return 404;
    case "DUPLICATE_ORDER":
    case "ORDER_NOT_OPEN":
    case "ACCOUNT_EXISTS":
    case "MARKET_EXISTS":
      return 409;
    default:
      return 422;
  }
}

function fail(reply: FastifyReply, status: number, code: string, message?: string, extra: Record<string, unknown> = {}) {
  return reply.code(status).send({ error: { code, message: message ?? code }, ...extra });
}

interface OrderRow {
  id: string;
  account_id: string;
  client_order_id: string;
  symbol: string;
  side: "buy" | "sell";
  type: "limit" | "market";
  tif: "GTC" | "IOC";
  price: string | null;
  qty: string;
  remaining: string;
  filled: string;
  reserved: string;
  state: OrderView["state"];
  reject_reason: ErrorCode | null;
  cancel_reason: OrderView["cancelReason"];
  created_seq: string;
  updated_seq: string;
  ts_ms: string;
}

function rowToOrder(r: OrderRow): OrderView {
  return {
    id: Number(r.id),
    accountId: r.account_id,
    clientOrderId: r.client_order_id,
    symbol: r.symbol,
    side: r.side,
    type: r.type,
    tif: r.tif,
    price: r.price === null ? null : BigInt(r.price),
    qty: BigInt(r.qty),
    remaining: BigInt(r.remaining),
    filled: BigInt(r.filled),
    reserved: BigInt(r.reserved),
    state: r.state,
    rejectReason: r.reject_reason,
    cancelReason: r.cancel_reason,
    createdSeq: Number(r.created_seq),
    updatedSeq: Number(r.updated_seq),
    ts: Number(r.ts_ms),
  };
}

const ORDER_COLS = "id, account_id, client_order_id, symbol, side, type, tif, price::text, qty::text, remaining::text, filled::text, reserved::text, state, reject_reason, cancel_reason, created_seq, updated_seq, ts_ms";

export async function buildApp(opts: AppOptions): Promise<App> {
  const store = new LogStore(opts.pool);
  const keys = new KeyRing(opts.pool);
  await keys.load();
  const writer = await Writer.open(store, opts.writer);
  const hub = new MarketDataHub(() => writer.exchange, opts.pool, keys, opts.hub);
  await ensureMarkets(writer);
  await hub.init();

  // ---- identity (outside the replayed log; see src/identity)
  const production = process.env.NODE_ENV === "production";
  const secret = opts.identitySecret ?? process.env.IDENTITY_SECRET;
  if (!secret && production) throw new Error("IDENTITY_SECRET is required in production");
  const devMail = opts.devMail ?? !production;
  const limiter = new RateLimiter();
  const mailer = {
    async send(to: string, subject: string, body: string) {
      // No provider is configured: mail is recorded in the dev outbox (and optionally logged). Nothing is sent.
      if (devMail) await opts.pool.query("INSERT INTO dev_emails (to_email, subject, body) VALUES ($1,$2,$3)", [to, subject, body]);
      if (opts.logMail) console.log(JSON.stringify({ level: "info", msg: "mail (not sent)", to, subject }));
    },
  };
  const createTradingAccount = async (name: string) => {
    const accountId = newAccountId();
    const r = await writer.submit({ type: "CreateAccount", accountId }, { name, kind: "human", apiKeyHash: null });
    if (r.outcome.kind !== "ok") throw new FlowError(500, "INTERNAL", "account creation failed");
    await Promise.all(Object.entries(STARTING_FUNDS).map(([asset, amount]) => writer.submit({ type: "Deposit", accountId, asset, amount })));
    return { accountId };
  };
  const identity = new Identity({ pool: opts.pool, secrets: new Secrets(secret ?? "counterpoint-dev-only-secret"), limiter, keys, mailer, createTradingAccount });
  await identity.loadUserKeys();
  writer.on("committed", (items, ex) => hub.onCommitted(items, ex));

  const app = Fastify({
    logger: opts.logger ? { level: "info", redact: ["req.headers.authorization", "req.headers['x-admin-token']"] } : false,
    bodyLimit: 16 * 1024,
    trustProxy: true,
  });
  app.decorateRequest("principal", null);

  await app.register(rateLimit, {
    max: opts.rateLimitPerMinute ?? 1200,
    timeWindow: "1 minute",
    keyGenerator: (req) => {
      const h = req.headers.authorization;
      return h ? `k:${hashKey(h)}` : `ip:${req.ip}`;
    },
    errorResponseBuilder: (_req, ctx) => ({ statusCode: 429, error: { code: "RATE_LIMITED", message: `limit ${ctx.max} per ${ctx.after}` } }),
  });

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-simulation", "true");
  });

  // CSRF: besides SameSite=Lax, state-changing requests that rely on the session cookie must come from this origin.
  // Bearer-key requests are exempt (not ambient credentials). Login and signup are checked whenever a browser sends Origin.
  app.addHook("onRequest", async (req, reply) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return;
    if (req.headers.authorization) return;
    const cookie = cookieValue(req.headers.cookie, SESSION_COOKIE);
    const identityPath = req.url.startsWith("/v1/auth/") || req.url.startsWith("/v1/user");
    if ((cookie && !sameOrigin(req)) || (identityPath && req.headers.origin && !sameOrigin(req))) return fail(reply, 403, "CSRF", "cross-site request refused");
  });

  // Signed-in visitors skip the landing page.
  app.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET" || req.url !== "/") return;
    const cookie = cookieValue(req.headers.cookie, SESSION_COOKIE);
    if (cookie && (await identity.resolveSession(cookie))) return reply.redirect("/dashboard");
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, _req, reply) => {
    if (err instanceof z.ZodError) return fail(reply, 400, "VALIDATION_FAILED", "invalid request", { issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) });
    if (err instanceof FlowError) return fail(reply, err.status, err.code, err.message, err.extra);
    if (err instanceof BackpressureError) return fail(reply, 503, "BUSY", "engine queue is full; retry with backoff");
    if (err.statusCode === 429) return reply.code(429).send(err);
    if (err.statusCode && err.statusCode < 500) return fail(reply, err.statusCode, "BAD_REQUEST", err.message);
    app.log.error(err);
    return fail(reply, 500, "INTERNAL", "internal error");
  });

  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const h = req.headers.authorization;
    const key = h?.startsWith("Bearer ") ? h.slice(7).trim() : undefined;
    req.principal = keys.resolve(key);
    if (!req.principal && !h) req.principal = await sessionPrincipal(cookieValue(req.headers.cookie, SESSION_COOKIE));
    if (!req.principal) return fail(reply, 401, "UNAUTHORIZED", "missing or invalid API key");
  };
  /** A logged-in web user trades on their linked simulated account through the session cookie. */
  async function sessionPrincipal(cookie: string | undefined): Promise<Principal | null> {
    const s = await identity.resolveSession(cookie);
    if (!s || !s.user.account_id) return null;
    return identity.principalFor(s.user, s.user.workspace_name || s.user.name || "trader");
  }
  hub.sessionResolver = async (h) => {
    if (!h.cookie || !h.origin) return null;
    try {
      if (new URL(h.origin).host !== h.host) return null;
    } catch {
      return null;
    }
    return sessionPrincipal(cookieValue(h.cookie, SESSION_COOKIE));
  };
  const admin = async (req: FastifyRequest, reply: FastifyReply) => {
    const t = req.headers["x-admin-token"];
    if (!opts.adminToken || typeof t !== "string" || !safeEqual(t, opts.adminToken)) return fail(reply, 401, "UNAUTHORIZED", "admin token required");
  };
  const market = (symbol: string): Market | undefined => writer.exchange.market(symbol);

  // ------------------------------------------------------------ public

  app.get("/v1/health", async () => ({ ok: true, simulation: true, seq: writer.exchange.seq }));

  app.get("/v1/stats", async () => {
    const ex = writer.exchange;
    return {
      simulation: true,
      seq: ex.seq,
      events: ex.lastEventSeq,
      orders: ex.orderCount,
      ledgerTransactions: ex.ledger.transactionCount,
      queueDepth: writer.queueDepth,
      writer: { batches: writer.metrics.batches, commands: writer.metrics.commands, commitFailures: writer.metrics.commitFailures, latencyMs: writer.latencySummary() },
      marketData: hub.stats,
      lastRecovery: writer.lastRecovery,
    };
  });

  app.get("/v1/markets", async () => ({ markets: writer.exchange.markets().map((m) => ({ ...marketJson(m), ticker: hub.ticker(m.symbol) })) }));

  app.get<{ Params: { symbol: string } }>("/v1/markets/:symbol", async (req, reply) => {
    const m = market(req.params.symbol);
    if (!m) return fail(reply, 404, "MARKET_NOT_FOUND");
    return { ...marketJson(m), ticker: hub.ticker(m.symbol) };
  });

  app.get<{ Params: { symbol: string }; Querystring: { depth?: string } }>("/v1/markets/:symbol/book", async (req, reply) => {
    const depth = z.coerce.number().int().min(1).max(500).default(50).parse(req.query.depth ?? undefined);
    const b = hub.book(req.params.symbol, depth);
    if (!b) return fail(reply, 404, "MARKET_NOT_FOUND");
    return { symbol: req.params.symbol, ...b };
  });

  app.get<{ Params: { symbol: string }; Querystring: { limit?: string } }>("/v1/markets/:symbol/trades", async (req, reply) => {
    const m = market(req.params.symbol);
    if (!m) return fail(reply, 404, "MARKET_NOT_FOUND");
    const limit = z.coerce.number().int().min(1).max(500).default(100).parse(req.query.limit ?? undefined);
    const r = await opts.pool.query<{ id: string; price: string; qty: string; taker_side: "buy" | "sell"; seq: string; ts_ms: string }>(
      "SELECT id, price::text, qty::text, taker_side, seq, ts_ms FROM trades WHERE symbol = $1 ORDER BY id DESC LIMIT $2",
      [m.symbol, limit],
    );
    return {
      trades: r.rows.map((t) =>
        tradeJson(m, { id: Number(t.id), symbol: m.symbol, price: BigInt(t.price), qty: BigInt(t.qty), takerSide: t.taker_side, seq: Number(t.seq), ts: Number(t.ts_ms) } as never),
      ),
    };
  });

  app.get<{ Params: { symbol: string }; Querystring: { interval?: string; limit?: string } }>("/v1/markets/:symbol/candles", async (req, reply) => {
    const m = market(req.params.symbol);
    if (!m) return fail(reply, 404, "MARKET_NOT_FOUND");
    const interval = z.enum(["1m", "5m", "1h"]).default("1m").parse(req.query.interval ?? undefined);
    const limit = z.coerce.number().int().min(1).max(1000).default(120).parse(req.query.limit ?? undefined);
    const candles = await hub.loadCandles(m.symbol, CANDLE_INTERVALS[interval]!, limit);
    return { symbol: m.symbol, interval, candles: candles.map((c) => candleJson(m, c)) };
  });

  // ------------------------------------------------------------ accounts

  app.post("/v1/accounts", { config: { rateLimit: { max: opts.accountsPerHourPerIp ?? 30, timeWindow: "1 hour", keyGenerator: (r: FastifyRequest) => `acct:${r.ip}` } } }, async (req, reply) => {
    const body = CreateAccountBody.parse(req.body);
    const accountId = newAccountId();
    const apiKey = newApiKey();
    const apiKeyHash = hashKey(apiKey);
    const r = await writer.submit({ type: "CreateAccount", accountId }, { name: body.name, kind: body.kind, apiKeyHash });
    if (r.outcome.kind !== "ok") return fail(reply, 500, "INTERNAL", "account creation failed");
    keys.add(apiKeyHash, { accountId, name: body.name, kind: body.kind });
    // Simulated starting funds, one logged deposit per asset.
    await Promise.all(Object.entries(STARTING_FUNDS).map(([asset, amount]) => writer.submit({ type: "Deposit", accountId, asset, amount })));
    return reply.code(201).send({
      accountId,
      name: body.name,
      kind: body.kind,
      apiKey,
      note: "Simulated funds only. The API key is shown once; store it.",
      balances: balancesJson(accountId),
    });
  });

  const balancesJson = (accountId: string) =>
    writer.exchange.balances(accountId).map((b) => ({ asset: b.asset, available: fmtAsset(b.asset, b.available), reserved: fmtAsset(b.asset, b.reserved) }));

  app.get("/v1/me", { preHandler: auth }, async (req) => ({ ...req.principal!, simulation: true }));

  app.get("/v1/balances", { preHandler: auth }, async (req) => {
    const r = await opts.pool.query<{ asset: string; available: string; reserved: string }>(
      "SELECT asset, available::text, reserved::text FROM balances WHERE account_id = $1 ORDER BY asset",
      [req.principal!.accountId],
    );
    return {
      simulation: true,
      balances: r.rows.map((b) => ({ asset: b.asset, available: fmtAsset(b.asset, BigInt(b.available)), reserved: fmtAsset(b.asset, BigInt(b.reserved)) })),
    };
  });

  app.post("/v1/faucet", { preHandler: auth, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { asset } = z.object({ asset: z.enum(Object.keys(FAUCET_AMOUNT) as [string, ...string[]]) }).strict().parse(req.body);
    const id = req.principal!.accountId;
    const ex = writer.exchange;
    const held = ex.ledger.available(id, asset) + ex.ledger.reserved(id, asset);
    if (held >= FAUCET_CAP[asset]!) return fail(reply, 422, "FAUCET_CAP", `faucet only tops up below ${fmtAsset(asset, FAUCET_CAP[asset]!)} ${asset}`);
    if (req.principal!.userId) await identity.consumeFaucet(req.principal!.userId); // plan usage limit
    await writer.submit({ type: "Deposit", accountId: id, asset, amount: FAUCET_AMOUNT[asset]! });
    return { simulation: true, deposited: fmtAsset(asset, FAUCET_AMOUNT[asset]!), asset, balances: balancesJson(id) };
  });

  // ------------------------------------------------------------ orders

  app.post("/v1/orders", { preHandler: auth }, async (req, reply) => {
    const body = PlaceOrderBody.parse(req.body);
    const m = market(body.symbol);
    if (!m) return fail(reply, 404, "MARKET_NOT_FOUND");
    let price: bigint | null = null;
    let qty: bigint;
    try {
      qty = parseQty(m, body.quantity);
    } catch {
      return fail(reply, 422, "INVALID_LOT", `quantity has more than ${m.baseScale.toString().length - 1} decimals or is out of range`);
    }
    if (body.type === "limit") {
      if (!body.price) return fail(reply, 422, "INVALID_PRICE", "limit orders need a price");
      try {
        price = parsePrice(m, body.price);
      } catch {
        return fail(reply, 422, "INVALID_TICK", "price precision is finer than the tick size");
      }
    } else if (body.price) {
      return fail(reply, 422, "INVALID_PRICE", "market orders take no price");
    }
    const tif = body.timeInForce ?? (body.type === "market" ? "IOC" : "GTC");
    const r = await writer.submit({
      type: "PlaceOrder",
      accountId: req.principal!.accountId,
      symbol: m.symbol,
      clientOrderId: body.clientOrderId,
      side: body.side,
      orderType: body.type,
      tif,
      price,
      qty,
    });
    const o = r.outcome;
    if (o.kind === "rejected") return fail(reply, statusFor(o.reason), o.reason, o.detail);
    if (o.kind !== "order") return fail(reply, 500, "INTERNAL");
    const json = { order: orderJson(m, o.order), idempotentReplay: o.duplicate, simulation: true };
    if (o.order.state === "REJECTED") {
      return reply.code(statusFor(o.order.rejectReason!)).send({ error: { code: o.order.rejectReason, message: o.order.rejectReason }, ...json });
    }
    return reply.code(o.duplicate ? 200 : 201).send(json);
  });

  app.delete<{ Params: { id: string } }>("/v1/orders/:id", { preHandler: auth }, async (req, reply) => {
    const id = z.coerce.number().int().positive().safe().parse(req.params.id);
    const r = await writer.submit({ type: "CancelOrder", accountId: req.principal!.accountId, orderId: id });
    const o = r.outcome;
    if (o.kind === "rejected") return fail(reply, statusFor(o.reason), o.reason, o.detail);
    if (o.kind !== "cancel") return fail(reply, 500, "INTERNAL");
    return { order: orderJson(market(o.order.symbol), o.order) };
  });

  app.delete<{ Querystring: { symbol?: string } }>("/v1/orders", { preHandler: auth }, async (req, reply) => {
    const symbol = z.string().min(1).parse(req.query.symbol);
    if (!market(symbol)) return fail(reply, 404, "MARKET_NOT_FOUND");
    const before = writer.exchange.openOrders({ accountId: req.principal!.accountId, symbol }).length;
    const r = await writer.submit({ type: "CancelAll", symbol, accountId: req.principal!.accountId });
    if (r.outcome.kind === "rejected") return fail(reply, statusFor(r.outcome.reason), r.outcome.reason);
    return { canceled: before };
  });

  app.get<{ Querystring: { status?: string; symbol?: string; limit?: string; before?: string } }>("/v1/orders", { preHandler: auth }, async (req) => {
    const q = z
      .object({
        status: z.enum(["open", "closed", "all"]).default("all"),
        symbol: z.string().max(48).optional(),
        limit: z.coerce.number().int().min(1).max(500).default(100),
        before: z.coerce.number().int().positive().optional(),
      })
      .parse(req.query);
    const cond = q.status === "open" ? "AND state IN ('NEW','PARTIAL')" : q.status === "closed" ? "AND state NOT IN ('NEW','PARTIAL')" : "";
    const r = await opts.pool.query<OrderRow>(
      `SELECT ${ORDER_COLS} FROM orders WHERE account_id = $1 ${cond} AND ($2::text IS NULL OR symbol = $2) AND ($3::bigint IS NULL OR id < $3)
       ORDER BY id DESC LIMIT $4`,
      [req.principal!.accountId, q.symbol ?? null, q.before ?? null, q.limit],
    );
    return { orders: r.rows.map((row) => orderJson(market(row.symbol), rowToOrder(row))) };
  });

  app.get<{ Params: { id: string } }>("/v1/orders/:id", { preHandler: auth }, async (req, reply) => {
    const id = z.coerce.number().int().positive().safe().parse(req.params.id);
    const r = await opts.pool.query<OrderRow>(`SELECT ${ORDER_COLS} FROM orders WHERE id = $1 AND account_id = $2`, [id, req.principal!.accountId]);
    const row = r.rows[0];
    if (!row) return fail(reply, 404, "ORDER_NOT_FOUND");
    return { order: orderJson(market(row.symbol), rowToOrder(row)) };
  });

  app.get<{ Querystring: { limit?: string } }>("/v1/fills", { preHandler: auth }, async (req) => {
    const limit = z.coerce.number().int().min(1).max(500).default(100).parse(req.query.limit ?? undefined);
    const me = req.principal!.accountId;
    const r = await opts.pool.query<{ id: string; symbol: string; price: string; qty: string; buy_account_id: string; buy_order_id: string; sell_order_id: string; maker_order_id: string; ts_ms: string; seq: string }>(
      `SELECT id, symbol, price::text, qty::text, buy_account_id, buy_order_id, sell_order_id, maker_order_id, ts_ms, seq FROM trades
        WHERE buy_account_id = $1 OR sell_account_id = $1 ORDER BY id DESC LIMIT $2`,
      [me, limit],
    );
    return {
      fills: r.rows.map((t) => {
        const m = market(t.symbol)!;
        const side = t.buy_account_id === me ? "buy" : "sell";
        const orderId = side === "buy" ? t.buy_order_id : t.sell_order_id;
        return { tradeId: t.id, orderId, symbol: t.symbol, side, price: fmtPrice(m, BigInt(t.price)), quantity: fmtQty(m, BigInt(t.qty)), liquidity: t.maker_order_id === orderId ? "maker" : "taker", seq: Number(t.seq), ts: Number(t.ts_ms) };
      }),
    };
  });

  // Double-entry ledger view for the caller. Counterparty accounts are masked.
  app.get<{ Querystring: { limit?: string; before?: string } }>("/v1/ledger", { preHandler: auth }, async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().positive().optional() }).parse(req.query);
    const me = req.principal!.accountId;
    const r = await opts.pool.query<{ id: string; kind: string; ref: string; ts_ms: string; command_seq: string; ledger_account: string; account_id: string | null; bucket: string | null; asset: string; amount: string }>(
      `WITH txs AS (
         SELECT DISTINCT tx_id FROM ledger_entries WHERE account_id = $1 AND ($2::bigint IS NULL OR tx_id < $2) ORDER BY tx_id DESC LIMIT $3)
       SELECT t.id, t.kind, t.ref, t.ts_ms, t.command_seq, e.ledger_account, e.account_id, e.bucket, e.asset, e.amount::text
         FROM txs JOIN ledger_transactions t ON t.id = txs.tx_id JOIN ledger_entries e ON e.tx_id = t.id
        ORDER BY t.id DESC, e.id`,
      [me, q.before ?? null, q.limit],
    );
    const out: Array<{ id: string; kind: string; ref: string; seq: number; ts: number; balanced: boolean; entries: Array<{ account: string; bucket: string | null; asset: string; amount: string }> }> = [];
    const sums = new Map<string, Map<string, bigint>>();
    for (const row of r.rows) {
      let tx = out[out.length - 1];
      if (!tx || tx.id !== row.id) {
        tx = { id: row.id, kind: row.kind, ref: row.ref, seq: Number(row.command_seq), ts: Number(row.ts_ms), balanced: true, entries: [] };
        out.push(tx);
        sums.set(row.id, new Map());
      }
      const amount = BigInt(row.amount);
      const s = sums.get(row.id)!;
      s.set(row.asset, (s.get(row.asset) ?? 0n) + amount);
      const account = row.account_id === me ? "you" : row.account_id ? "counterparty" : row.ledger_account.split(":").slice(0, 2).join(":");
      tx.entries.push({ account, bucket: row.bucket, asset: row.asset, amount: fmtAsset(row.asset, amount) });
    }
    for (const tx of out) tx.balanced = [...sums.get(tx.id)!.values()].every((v) => v === 0n);
    return { simulation: true, transactions: out };
  });

  registerIdentityRoutes(app, {
    id: identity,
    pool: opts.pool,
    devMail,
    baseUrl: opts.publicUrl ?? process.env.PUBLIC_URL,
    fail: (r, status, code, message, extra) => fail(r, status, code, message, extra),
    accountBalances: async (accountId) => {
      const r = await opts.pool.query<{ asset: string; available: string; reserved: string }>("SELECT asset, available::text, reserved::text FROM balances WHERE account_id = $1 ORDER BY asset", [accountId]);
      return r.rows.map((b) => ({ asset: b.asset, available: fmtAsset(b.asset, BigInt(b.available)), reserved: fmtAsset(b.asset, BigInt(b.reserved)) }));
    },
  });

  registerPortfolioRoutes(app, { pool: opts.pool, writer, auth });

  // ------------------------------------------------------------ replay (FR-6)

  app.get("/v1/replay/range", async () => replayRange(opts.pool));

  app.get<{ Querystring: Record<string, string | undefined> }>("/v1/replay/frames", async (req, reply) => {
    const q = z
      .object({
        symbol: z.string().min(1).max(48),
        fromSeq: z.coerce.number().int().min(1),
        toSeq: z.coerce.number().int().min(1),
        depth: z.coerce.number().int().min(1).max(50).default(12),
        maxFrames: z.coerce.number().int().min(1).max(2000).default(500),
      })
      .parse(req.query);
    if (!market(q.symbol)) return fail(reply, 404, "MARKET_NOT_FOUND");
    if (q.toSeq < q.fromSeq || q.toSeq - q.fromSeq > MAX_REPLAY_SPAN) return fail(reply, 400, "BAD_RANGE", `0 <= toSeq - fromSeq <= ${MAX_REPLAY_SPAN}`);
    return replayFrames(store, q.symbol, q.fromSeq, Math.min(q.toSeq, writer.exchange.seq), q.depth, q.maxFrames);
  });

  app.post("/v1/replay/verify", { config: { rateLimit: { max: 6, timeWindow: "1 minute" } } }, async (req) => {
    const result = await verifyReplay(store, writer);
    // Onboarding checklist: remember that a signed-in user verified a replay (identity data, not in the log).
    const s = await identity.resolveSession(cookieValue(req.headers.cookie, SESSION_COOKIE));
    if (s && result.equal) await identity.activity(s.user.id, "replay_verified", `seq ${result.seq}`, req.ip);
    return result;
  });

  // ------------------------------------------------------------ admin

  app.post<{ Params: { symbol: string } }>("/v1/admin/markets/:symbol/status", { preHandler: admin }, async (req, reply) => {
    const { status } = z.object({ status: z.enum(["open", "halted", "closed"]) }).parse(req.body);
    const r = await writer.submit({ type: "SetMarketStatus", symbol: req.params.symbol, status });
    if (r.outcome.kind === "rejected") return fail(reply, statusFor(r.outcome.reason), r.outcome.reason);
    return { symbol: req.params.symbol, status };
  });

  app.get("/v1/admin/invariants", { preHandler: admin }, async () => {
    const engine = await writer.atCommitted((ex) => checkInvariants(ex));
    const db = await store.ledgerCheck();
    return { engine, db, ok: engine.length === 0 && db.unbalancedTransactions === 0 && db.assetSums.every((s) => s.sum === "0") };
  });

  // ------------------------------------------------------------ web UI (static)

  if (opts.webRoot && existsSync(opts.webRoot)) {
    await app.register(fastifyStatic, { root: opts.webRoot, index: ["index.html"], wildcard: false });
    const spa = (_req: FastifyRequest, reply: FastifyReply) => reply.sendFile("app.html");
    for (const p of SPA_ROUTES) app.get(p, spa);
    app.setNotFoundHandler((req, reply) => {
      const path = req.url.split("?")[0] ?? "/";
      if (path.startsWith("/v1/")) return fail(reply, 404, "NOT_FOUND");
      // Unknown extensionless addresses load the app, which sends users to the dashboard (signed in) or login.
      if (req.method === "GET" && !/\.[A-Za-z0-9]+$/u.test(path)) return reply.sendFile("app.html");
      return reply.code(404).type("text/html").sendFile("404.html", join(opts.webRoot!));
    });
  } else {
    app.setNotFoundHandler((_req, reply) => fail(reply, 404, "NOT_FOUND"));
  }

  await app.ready();
  hub.attach(app.server);

  return {
    fastify: app,
    writer,
    hub,
    store,
    keys,
    identity,
    limiter,
    async close() {
      hub.close();
      await app.close();
      await writer.close();
    },
  };
}

/** App pages served from app.html (unknown extensionless addresses fall back to it too). */
const SPA_ROUTES = [
  "/trade", "/trade/*", "/replay", "/ledger", "/portfolio", "/route", "/bots", "/account", "/benchmarks",
  "/explore", "/pricing", "/about", "/contact", "/docs", "/docs/*", "/login", "/signup", "/forgot-password", "/reset-password", "/verify-email", "/verify-otp",
  "/onboarding", "/dashboard", "/orders", "/notifications", "/messages", "/messages/*", "/profile", "/settings", "/billing", "/security", "/help",
];

/** Create the default simulated markets on first boot (logged commands, so replay recreates them). */
async function ensureMarkets(writer: Writer): Promise<void> {
  for (const m of DEFAULT_MARKETS) {
    if (!writer.exchange.market(m.symbol)) {
      const r = await writer.submit({ type: "CreateMarket", market: m });
      if (r.outcome.kind === "rejected" && r.outcome.reason !== "MARKET_EXISTS") throw new EngineRejection(r.outcome.reason);
    }
  }
}
