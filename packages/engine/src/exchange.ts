/**
 * The exchange state machine: orders (module 53, Mandate) and matching (module 55, Crossbar)
 * on top of the ledger (49) and order book (54).
 *
 * `apply(envelope)` is the only way state changes. It is synchronous, deterministic and
 * single-threaded by construction: callers run exactly one writer per exchange instance and
 * feed it commands in strict `seq` order.
 *
 * Rules:
 *  - Funds are reserved when an order is accepted and released on cancel or fill.
 *  - Price-time priority: better price first, then earlier arrival (INV-3).
 *  - Trade quantity = min(taker remaining, maker remaining) (INV-4).
 *  - Order states follow NEW -> PARTIAL -> FILLED | CANCELED, or REJECTED at birth (INV-5).
 *  - (account, clientOrderId) identifies an order forever; a retry returns the original (INV-6).
 *  - Self-trade prevention: cancel newest. A taker that would hit its own resting order
 *    stops matching and its remainder is canceled.
 *  - Market orders are always IOC and must have liquidity; a market buy reserves exactly
 *    the cost of the liquidity it will take (computed by walking the book first).
 */
import { assertInRange, MAX_AMOUNT, minBig, notional } from "./amount.js";
import { BookSide, OrderBook, type Level, type Restable } from "./book.js";
import { EngineRejection, InvariantViolation, type ErrorCode } from "./errors.js";
import { sha256Lines } from "./hash.js";
import { ISSUANCE, Ledger, parseKey, systemPosting, userKey, userPosting } from "./ledger.js";
import type {
  ApplyResult,
  CancelReason,
  Command,
  CommandEnvelope,
  EngineEvent,
  Market,
  MarketConfig,
  MarketStatus,
  OrderState,
  OrderType,
  OrderView,
  Outcome,
  Posting,
  Side,
  TimeInForce,
  TouchedLevel,
  Trade,
  TransferLeg,
} from "./types.js";

interface Order extends Restable, Omit<OrderView, "price"> {
  price: bigint | null;
  fingerprint: string;
}

const TRANSITIONS: Record<OrderState, readonly OrderState[]> = {
  NEW: ["PARTIAL", "FILLED", "CANCELED"],
  PARTIAL: ["PARTIAL", "FILLED", "CANCELED"],
  FILLED: [],
  CANCELED: [],
  REJECTED: [],
};

/** INV-5: the order state machine. Exported so tests and other layers share one definition. */
export function canTransition(from: OrderState, to: OrderState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isOpen(state: OrderState): boolean {
  return state === "NEW" || state === "PARTIAL";
}

const ACCOUNT_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ASSET_RE = /^[A-Z0-9][A-Z0-9_-]{0,23}$/;
const SYMBOL_RE = /^[A-Z0-9][A-Z0-9_-]{1,47}$/;
const SYS_RE = /^sys:[a-z0-9_-]{1,32}$/;

interface Ctx {
  seq: number;
  ts: number;
  events: EngineEvent[];
  touched: Map<string, TouchedLevel>;
  changedOrders: Set<number>;
  changedBalances: Set<string>;
}

type EventBody = EngineEvent extends infer E ? (E extends EngineEvent ? Omit<E, "eventSeq" | "seq" | "ts"> : never) : never;

export interface BalanceView {
  asset: string;
  available: bigint;
  reserved: bigint;
}

export interface MarketWalk {
  /** Quantity that can fill right now (stops at own orders: self-trade prevention). */
  fillable: bigint;
  /** Exact quote cost/proceeds of that quantity. */
  notional: bigint;
}

export class Exchange {
  private _seq = 0;
  private eventSeq = 0;
  private nextOrderId = 1;
  private nextTradeId = 1;
  private _ledger = new Ledger();
  private readonly accounts = new Set<string>();
  private readonly accountAssets = new Map<string, Set<string>>();
  private readonly _markets = new Map<string, Market>();
  private readonly books = new Map<string, OrderBook>();
  private readonly orders = new Map<number, Order>();
  private readonly open = new Map<number, Order>();
  private readonly clientIndex = new Map<string, number>();

  // ------------------------------------------------------------------ public reads

  /** Seq of the last applied command (0 = empty). */
  get seq(): number {
    return this._seq;
  }

  get lastEventSeq(): number {
    return this.eventSeq;
  }

  get ledger(): Ledger {
    return this._ledger;
  }

  hasAccount(id: string): boolean {
    return this.accounts.has(id);
  }

  accountIds(): string[] {
    return [...this.accounts].sort();
  }

  market(symbol: string): Market | undefined {
    const m = this._markets.get(symbol);
    return m ? { ...m } : undefined;
  }

  markets(): Market[] {
    return [...this._markets.values()].map((m) => ({ ...m })).sort((a, b) => cmpStr(a.symbol, b.symbol));
  }

  book(symbol: string): OrderBook | undefined {
    return this.books.get(symbol);
  }

  /** Top-of-book depth: `n` levels each side as [price, qty, orders]. */
  depth(symbol: string, n = 20): { bids: Array<[bigint, bigint, number]>; asks: Array<[bigint, bigint, number]> } {
    const b = this.books.get(symbol);
    if (!b) return { bids: [], asks: [] };
    return { bids: b.bids.depth(n), asks: b.asks.depth(n) };
  }

  getOrder(id: number): OrderView | undefined {
    const o = this.orders.get(id);
    return o ? view(o) : undefined;
  }

  getOrderByClientId(accountId: string, clientOrderId: string): OrderView | undefined {
    const id = this.clientIndex.get(clientKey(accountId, clientOrderId));
    return id === undefined ? undefined : this.getOrder(id);
  }

  /**
   * Idempotency pre-check (INV-6). Returns the original order if this (account, clientOrderId)
   * was seen, with `sameParams` telling whether the retry matches it. Writers use this to answer
   * retries without appending a new command to the log.
   */
  lookupClientOrder(cmd: Extract<Command, { type: "PlaceOrder" }>): { order: OrderView; sameParams: boolean } | undefined {
    const id = this.clientIndex.get(clientKey(cmd.accountId, cmd.clientOrderId));
    if (id === undefined) return undefined;
    const o = this.orders.get(id)!;
    return { order: view(o), sameParams: o.fingerprint === fingerprint(cmd) };
  }

  openOrders(filter: { accountId?: string; symbol?: string } = {}): OrderView[] {
    const out: OrderView[] = [];
    for (const o of this.open.values()) {
      if (filter.accountId && o.accountId !== filter.accountId) continue;
      if (filter.symbol && o.symbol !== filter.symbol) continue;
      out.push(view(o));
    }
    return out.sort((a, b) => a.id - b.id);
  }

  /** Total number of orders ever seen (including terminal ones). */
  get orderCount(): number {
    return this.orders.size;
  }

  allOrders(): OrderView[] {
    return [...this.orders.values()].map(view);
  }

  balances(accountId: string): BalanceView[] {
    const assets = [...(this.accountAssets.get(accountId) ?? [])].sort();
    return assets.map((asset) => ({
      asset,
      available: this._ledger.available(accountId, asset),
      reserved: this._ledger.reserved(accountId, asset),
    }));
  }

  /** Walk the opposite book for a market order without changing anything. */
  walk(symbol: string, side: Side, accountId: string, qty: bigint): MarketWalk {
    const book = this.books.get(symbol);
    const market = this._markets.get(symbol);
    if (!book || !market) return { fillable: 0n, notional: 0n };
    let left = qty;
    let cost = 0n;
    const opp = book.opposite(side);
    outer: for (const lvl of opp.levels) {
      for (let o = lvl.head as Order | null; o; o = o.next as Order | null) {
        if (left === 0n) break outer;
        if (o.accountId === accountId) break outer; // self-trade prevention stops the walk
        const q = minBig(left, o.remaining);
        cost += notional(lvl.price, q, market.baseScale);
        left -= q;
      }
    }
    return { fillable: qty - left, notional: cost };
  }

  // ------------------------------------------------------------------ apply

  apply(env: CommandEnvelope): ApplyResult {
    if (!Number.isSafeInteger(env.seq) || env.seq !== this._seq + 1) {
      throw new Error(`commands must be applied in order: expected seq ${this._seq + 1}, got ${env.seq}`);
    }
    this._seq = env.seq;
    const ctx: Ctx = {
      seq: env.seq,
      ts: env.ts,
      events: [],
      touched: new Map(),
      changedOrders: new Set(),
      changedBalances: new Set(),
    };
    let outcome: Outcome;
    try {
      outcome = this.dispatch(env.cmd, ctx);
    } catch (e) {
      if (e instanceof EngineRejection) {
        // Rejections are raised only before any mutation.
        this.emit(ctx, { type: "CommandRejected", command: env.cmd.type, reason: e.code, detail: e.detail });
        outcome = { kind: "rejected", reason: e.code, detail: e.detail };
      } else {
        throw e;
      }
    }
    return {
      seq: env.seq,
      events: ctx.events,
      outcome,
      touched: [...ctx.touched.values()],
      changedOrders: [...ctx.changedOrders],
      changedBalances: [...ctx.changedBalances],
    };
  }

  private dispatch(cmd: Command, ctx: Ctx): Outcome {
    switch (cmd.type) {
      case "CreateAccount":
        return this.createAccount(cmd.accountId, ctx);
      case "Deposit":
        return this.deposit(cmd.accountId, cmd.asset, cmd.amount, ctx);
      case "CreateMarket":
        return this.createMarket(cmd.market, ctx);
      case "SetMarketStatus":
        return this.setMarketStatus(cmd.symbol, cmd.status, ctx);
      case "PlaceOrder":
        return this.placeOrder(cmd, ctx);
      case "CancelOrder":
        return this.cancelCommand(cmd.accountId, cmd.orderId, ctx);
      case "CancelAll":
        return this.cancelAll(cmd.symbol, cmd.accountId, cmd.reason ?? (cmd.accountId ? "USER" : "ADMIN"), ctx);
      case "Transfer":
        return this.transfer(cmd.kind, cmd.memo, cmd.legs, ctx);
      default: {
        const never: never = cmd;
        throw new EngineRejection("INVALID_TRANSFER", `unknown command ${(never as { type: string }).type}`);
      }
    }
  }

  // ------------------------------------------------------------------ accounts and funds

  private createAccount(accountId: string, ctx: Ctx): Outcome {
    if (!ACCOUNT_RE.test(accountId)) throw new EngineRejection("INVALID_ACCOUNT_ID");
    if (this.accounts.has(accountId)) throw new EngineRejection("ACCOUNT_EXISTS");
    this.accounts.add(accountId);
    this.accountAssets.set(accountId, new Set());
    this.emit(ctx, { type: "AccountCreated", accountId });
    return { kind: "ok" };
  }

  private deposit(accountId: string, asset: string, amount: bigint, ctx: Ctx): Outcome {
    if (!this.accounts.has(accountId)) throw new EngineRejection("ACCOUNT_NOT_FOUND");
    if (!ASSET_RE.test(asset)) throw new EngineRejection("INVALID_ASSET");
    if (amount <= 0n) throw new EngineRejection("INVALID_QUANTITY", "deposit must be positive");
    assertInRange(amount, "deposit");
    if (this._ledger.available(accountId, asset) + this._ledger.reserved(accountId, asset) + amount > MAX_AMOUNT) {
      throw new EngineRejection("AMOUNT_OUT_OF_RANGE", "balance would exceed maximum");
    }
    this.trackAsset(accountId, asset);
    this.emit(ctx, { type: "Deposited", accountId, asset, amount });
    this.post(ctx, "deposit", `account:${accountId}`, [
      systemPosting(ISSUANCE, asset, -amount),
      userPosting(accountId, asset, "available", amount),
    ]);
    return { kind: "ok" };
  }

  private transfer(kind: string, memo: string | undefined, legs: TransferLeg[], ctx: Ctx): Outcome {
    if (!/^[a-z0-9_-]{1,32}$/.test(kind) || kind === "trade" || kind === "reserve" || kind === "release") {
      throw new EngineRejection("INVALID_TRANSFER", "invalid kind");
    }
    if (legs.length === 0 || legs.length > 64) throw new EngineRejection("INVALID_TRANSFER", "1..64 legs");
    const sums = new Map<string, bigint>();
    const next = new Map<string, bigint>();
    const postings: Posting[] = [];
    for (const leg of legs) {
      if (!ASSET_RE.test(leg.asset)) throw new EngineRejection("INVALID_ASSET");
      if (leg.amount === 0n) throw new EngineRejection("INVALID_TRANSFER", "zero leg");
      assertInRange(leg.amount < 0n ? -leg.amount : leg.amount, "transfer leg");
      let posting: Posting;
      if (leg.account.startsWith("sys:")) {
        if (!SYS_RE.test(leg.account)) throw new EngineRejection("INVALID_TRANSFER", "bad system account");
        posting = systemPosting(leg.account.slice(4), leg.asset, leg.amount);
      } else {
        if (!this.accounts.has(leg.account)) throw new EngineRejection("ACCOUNT_NOT_FOUND", leg.account);
        posting = userPosting(leg.account, leg.asset, "available", leg.amount);
      }
      sums.set(leg.asset, (sums.get(leg.asset) ?? 0n) + leg.amount);
      const before = next.get(posting.ledgerAccount) ?? this._ledger.balance(posting.ledgerAccount);
      next.set(posting.ledgerAccount, before + leg.amount);
      postings.push(posting);
    }
    for (const [asset, sum] of sums) {
      if (sum !== 0n) throw new EngineRejection("INVALID_TRANSFER", `legs sum to ${sum} in ${asset}`);
    }
    for (const [key, value] of next) {
      if (value < 0n && !key.startsWith(`sys:${ISSUANCE}:`)) throw new EngineRejection("INSUFFICIENT_FUNDS", key);
      if (value > MAX_AMOUNT) throw new EngineRejection("AMOUNT_OUT_OF_RANGE", key);
    }
    for (const p of postings) if (p.accountId) this.trackAsset(p.accountId, p.asset);
    this.post(ctx, kind, memo ? `transfer:${memo.slice(0, 64)}` : "transfer", postings);
    return { kind: "ok" };
  }

  // ------------------------------------------------------------------ markets

  private createMarket(cfg: MarketConfig, ctx: Ctx): Outcome {
    if (!SYMBOL_RE.test(cfg.symbol)) throw new EngineRejection("INVALID_MARKET", "bad symbol");
    if (this._markets.has(cfg.symbol)) throw new EngineRejection("MARKET_EXISTS");
    if (!ASSET_RE.test(cfg.base) || !ASSET_RE.test(cfg.quote) || cfg.base === cfg.quote) {
      throw new EngineRejection("INVALID_MARKET", "bad assets");
    }
    if (cfg.baseScale <= 0n || cfg.tickSize <= 0n || cfg.lotSize <= 0n || cfg.minNotional < 0n) {
      throw new EngineRejection("INVALID_MARKET", "scale, tick and lot must be positive");
    }
    for (const v of [cfg.baseScale, cfg.tickSize, cfg.lotSize, cfg.minNotional]) assertInRange(v, "market parameter");
    if ((cfg.tickSize * cfg.lotSize) % cfg.baseScale !== 0n) {
      throw new EngineRejection("INVALID_MARKET", "tickSize * lotSize must be divisible by baseScale");
    }
    const market: Market = {
      symbol: cfg.symbol,
      base: cfg.base,
      quote: cfg.quote,
      baseScale: cfg.baseScale,
      tickSize: cfg.tickSize,
      lotSize: cfg.lotSize,
      minNotional: cfg.minNotional,
      status: "open",
    };
    this._markets.set(cfg.symbol, market);
    this.books.set(cfg.symbol, new OrderBook(cfg.symbol));
    this.emit(ctx, { type: "MarketCreated", market: { ...market } });
    return { kind: "ok" };
  }

  private setMarketStatus(symbol: string, status: MarketStatus, ctx: Ctx): Outcome {
    const m = this._markets.get(symbol);
    if (!m) throw new EngineRejection("MARKET_NOT_FOUND");
    if (!["open", "halted", "closed"].includes(status)) throw new EngineRejection("INVALID_MARKET", "bad status");
    m.status = status;
    this.emit(ctx, { type: "MarketStatusChanged", symbol, status });
    if (status === "closed") this.cancelAll(symbol, undefined, "MARKET_CLOSED", ctx);
    return { kind: "ok" };
  }

  // ------------------------------------------------------------------ orders

  private validatePlace(cmd: Extract<Command, { type: "PlaceOrder" }>, market: Market | undefined): {
    code: ErrorCode | null;
    reserve: bigint;
  } {
    if (!this.accounts.has(cmd.accountId)) return { code: "ACCOUNT_NOT_FOUND", reserve: 0n };
    if (!market) return { code: "MARKET_NOT_FOUND", reserve: 0n };
    if (market.status !== "open") return { code: "MARKET_HALTED", reserve: 0n };
    if (cmd.side !== "buy" && cmd.side !== "sell") return { code: "INVALID_SIDE", reserve: 0n };
    if (cmd.qty <= 0n) return { code: "INVALID_QUANTITY", reserve: 0n };
    if (cmd.qty > MAX_AMOUNT) return { code: "AMOUNT_OUT_OF_RANGE", reserve: 0n };
    if (cmd.qty % market.lotSize !== 0n) return { code: "INVALID_LOT", reserve: 0n };

    if (cmd.orderType === "limit") {
      if (cmd.tif !== "GTC" && cmd.tif !== "IOC") return { code: "INVALID_TIME_IN_FORCE", reserve: 0n };
      const price = cmd.price;
      if (price === undefined || price === null || price <= 0n) return { code: "INVALID_PRICE", reserve: 0n };
      if (price > MAX_AMOUNT) return { code: "AMOUNT_OUT_OF_RANGE", reserve: 0n };
      if (price % market.tickSize !== 0n) return { code: "INVALID_TICK", reserve: 0n };
      const n = notional(price, cmd.qty, market.baseScale);
      if (n > MAX_AMOUNT) return { code: "AMOUNT_OUT_OF_RANGE", reserve: 0n };
      if (n < market.minNotional) return { code: "BELOW_MIN_NOTIONAL", reserve: 0n };
      if (cmd.side === "buy") {
        return n > this._ledger.available(cmd.accountId, market.quote)
          ? { code: "INSUFFICIENT_FUNDS", reserve: 0n }
          : { code: null, reserve: n };
      }
      return cmd.qty > this._ledger.available(cmd.accountId, market.base)
        ? { code: "INSUFFICIENT_FUNDS", reserve: 0n }
        : { code: null, reserve: cmd.qty };
    }

    if (cmd.orderType !== "market") return { code: "INVALID_ORDER_TYPE", reserve: 0n };
    if (cmd.price !== undefined && cmd.price !== null) return { code: "INVALID_PRICE", reserve: 0n };
    if (cmd.tif !== "IOC") return { code: "INVALID_TIME_IN_FORCE", reserve: 0n };
    const w = this.walk(market.symbol, cmd.side, cmd.accountId, cmd.qty);
    if (w.fillable === 0n) return { code: "NO_LIQUIDITY", reserve: 0n };
    if (cmd.side === "buy") {
      return w.notional > this._ledger.available(cmd.accountId, market.quote)
        ? { code: "INSUFFICIENT_FUNDS", reserve: 0n }
        : { code: null, reserve: w.notional };
    }
    return cmd.qty > this._ledger.available(cmd.accountId, market.base)
      ? { code: "INSUFFICIENT_FUNDS", reserve: 0n }
      : { code: null, reserve: cmd.qty };
  }

  private placeOrder(cmd: Extract<Command, { type: "PlaceOrder" }>, ctx: Ctx): Outcome {
    if (typeof cmd.clientOrderId !== "string" || cmd.clientOrderId.length < 1 || cmd.clientOrderId.length > 64) {
      throw new EngineRejection("INVALID_CLIENT_ORDER_ID", "clientOrderId must be 1..64 chars");
    }
    // INV-6: same (account, clientOrderId) is accepted once.
    const key = clientKey(cmd.accountId, cmd.clientOrderId);
    const existingId = this.clientIndex.get(key);
    if (existingId !== undefined) {
      const existing = this.orders.get(existingId)!;
      if (existing.fingerprint === fingerprint(cmd)) return { kind: "order", order: view(existing), duplicate: true };
      throw new EngineRejection("DUPLICATE_ORDER", "clientOrderId reused with different parameters");
    }

    const market = this._markets.get(cmd.symbol);
    const { code, reserve } = this.validatePlace(cmd, market);
    const id = this.nextOrderId++;
    const order: Order = {
      id,
      accountId: cmd.accountId,
      clientOrderId: cmd.clientOrderId,
      symbol: cmd.symbol,
      side: cmd.side,
      type: cmd.orderType,
      tif: cmd.tif,
      price: cmd.orderType === "limit" ? (cmd.price ?? null) : null,
      qty: cmd.qty,
      remaining: code ? 0n : cmd.qty,
      filled: 0n,
      reserved: 0n,
      state: code ? "REJECTED" : "NEW",
      rejectReason: code,
      cancelReason: null,
      createdSeq: ctx.seq,
      updatedSeq: ctx.seq,
      ts: ctx.ts,
      fingerprint: fingerprint(cmd),
      prev: null,
      next: null,
      level: null,
    };
    this.orders.set(id, order);
    this.clientIndex.set(key, id);
    ctx.changedOrders.add(id);

    if (code || !market) {
      this.emit(ctx, {
        type: "OrderRejected",
        orderId: id,
        accountId: cmd.accountId,
        clientOrderId: cmd.clientOrderId,
        symbol: cmd.symbol,
        reason: code ?? "MARKET_NOT_FOUND",
      });
      return { kind: "order", order: view(order), duplicate: false };
    }

    // Reserve funds first: an accepted order always has its funds locked (INV-2).
    const asset = order.side === "buy" ? market.quote : market.base;
    this.trackAsset(order.accountId, market.base);
    this.trackAsset(order.accountId, market.quote);
    this.post(ctx, "reserve", `order:${id}`, [
      userPosting(order.accountId, asset, "available", -reserve),
      userPosting(order.accountId, asset, "reserved", reserve),
    ]);
    order.reserved = reserve;
    this.open.set(id, order);
    this.emit(ctx, { type: "OrderAccepted", order: view(order) });

    this.match(order, market, ctx);
    return { kind: "order", order: view(order), duplicate: false };
  }

  private match(taker: Order, market: Market, ctx: Ctx): void {
    const book = this.books.get(market.symbol)!;
    const opp = book.opposite(taker.side);
    let selfTrade = false;
    while (taker.remaining > 0n) {
      const lvl = opp.best();
      if (!lvl) break;
      if (taker.type === "limit" && !crosses(taker.side, taker.price!, lvl.price)) break;
      const maker = lvl.head as Order;
      if (maker.accountId === taker.accountId) {
        selfTrade = true;
        break;
      }
      this.execute(taker, maker, lvl, opp, market, ctx);
    }

    if (taker.remaining === 0n) {
      this.finish(taker, "FILLED", market, ctx);
    } else if (selfTrade) {
      this.cancel(taker, "SELF_TRADE_PREVENTION", market, ctx);
    } else if (taker.type === "market") {
      this.cancel(taker, "NO_LIQUIDITY", market, ctx);
    } else if (taker.tif === "IOC") {
      this.cancel(taker, "IOC_REMAINDER", market, ctx);
    } else {
      book.side(taker.side).add(taker);
      this.touch(ctx, market.symbol, taker.side, taker.price!);
    }
  }

  private execute(taker: Order, maker: Order, lvl: Level, opp: BookSide, market: Market, ctx: Ctx): void {
    const price = lvl.price;
    // INV-4: never more than either side's remaining.
    const qty = minBig(taker.remaining, maker.remaining);
    if (qty <= 0n || qty > taker.remaining || qty > maker.remaining) {
      throw new InvariantViolation("INV-4", `bad fill qty ${qty}`);
    }
    const buy = taker.side === "buy" ? taker : maker;
    const sell = taker.side === "buy" ? maker : taker;
    const cost = notional(price, qty, market.baseScale);
    // A limit buy reserved at its own limit price; a market buy reserved the exact walk cost.
    const consumed = buy.type === "limit" ? notional(buy.price!, qty, market.baseScale) : cost;
    if (consumed > buy.reserved || qty > sell.reserved) {
      throw new InvariantViolation("INV-2", `reservation shortfall on trade (order ${buy.id}/${sell.id})`);
    }
    const tradeId = this.nextTradeId++;
    const trade: Trade = {
      id: tradeId,
      symbol: market.symbol,
      price,
      qty,
      buyOrderId: buy.id,
      sellOrderId: sell.id,
      buyAccountId: buy.accountId,
      sellAccountId: sell.accountId,
      makerOrderId: maker.id,
      takerOrderId: taker.id,
      takerSide: taker.side,
      seq: ctx.seq,
      ts: ctx.ts,
    };

    // Ledger first: it validates fully before mutating, so a failure leaves state untouched.
    const postings: Posting[] = [
      userPosting(sell.accountId, market.base, "reserved", -qty),
      userPosting(buy.accountId, market.base, "available", qty),
      userPosting(buy.accountId, market.quote, "reserved", -consumed),
      userPosting(sell.accountId, market.quote, "available", cost),
    ];
    if (consumed !== cost) postings.push(userPosting(buy.accountId, market.quote, "available", consumed - cost));
    const tx = this._ledger.post("trade", `trade:${tradeId}`, ctx.seq, ctx.ts, postings, ctx.changedBalances);

    buy.reserved -= consumed;
    sell.reserved -= qty;
    opp.reduce(maker, qty);
    taker.remaining -= qty;
    maker.filled += qty;
    taker.filled += qty;
    this.touch(ctx, market.symbol, maker.side, price);

    this.emit(ctx, { type: "Trade", trade, makerRemaining: maker.remaining, takerRemaining: taker.remaining });
    this.emit(ctx, { type: "LedgerPosted", tx });

    if (maker.remaining === 0n) {
      opp.remove(maker);
      this.finish(maker, "FILLED", market, ctx);
    } else {
      this.transition(maker, "PARTIAL", ctx);
    }
    if (taker.remaining > 0n) this.transition(taker, "PARTIAL", ctx);
  }

  /** Terminal fill: release any leftover reservation (defensive; normally zero). */
  private finish(o: Order, state: "FILLED", market: Market, ctx: Ctx): void {
    this.releaseLeftover(o, market, ctx);
    this.transition(o, state, ctx);
    this.open.delete(o.id);
    this.emit(ctx, { type: "OrderFilled", orderId: o.id, accountId: o.accountId, symbol: o.symbol });
  }

  private cancel(o: Order, reason: CancelReason, market: Market, ctx: Ctx): void {
    if (o.level) {
      this.books.get(market.symbol)!.side(o.side).remove(o);
      this.touch(ctx, market.symbol, o.side, o.price!);
    }
    this.transition(o, "CANCELED", ctx);
    o.cancelReason = reason;
    this.open.delete(o.id);
    this.emit(ctx, {
      type: "OrderCanceled",
      orderId: o.id,
      accountId: o.accountId,
      symbol: o.symbol,
      reason,
      remaining: o.remaining,
    });
    this.releaseLeftover(o, market, ctx);
  }

  private releaseLeftover(o: Order, market: Market, ctx: Ctx): void {
    if (o.reserved === 0n) return;
    const asset = o.side === "buy" ? market.quote : market.base;
    const amount = o.reserved;
    o.reserved = 0n;
    this.post(ctx, "release", `order:${o.id}`, [
      userPosting(o.accountId, asset, "reserved", -amount),
      userPosting(o.accountId, asset, "available", amount),
    ]);
  }

  private cancelCommand(accountId: string, orderId: number, ctx: Ctx): Outcome {
    const o = this.orders.get(orderId);
    // Permission: users act only on their own orders. Another account's order looks like "not found".
    if (!o || o.accountId !== accountId) throw new EngineRejection("ORDER_NOT_FOUND");
    if (!isOpen(o.state)) throw new EngineRejection("ORDER_NOT_OPEN", o.state);
    this.cancel(o, "USER", this._markets.get(o.symbol)!, ctx);
    return { kind: "cancel", order: view(o) };
  }

  private cancelAll(symbol: string, accountId: string | undefined, reason: CancelReason, ctx: Ctx): Outcome {
    const market = this._markets.get(symbol);
    if (!market) throw new EngineRejection("MARKET_NOT_FOUND");
    const targets = [...this.open.values()]
      .filter((o) => o.symbol === symbol && (!accountId || o.accountId === accountId))
      .sort((a, b) => a.id - b.id);
    for (const o of targets) this.cancel(o, reason, market, ctx);
    return { kind: "ok" };
  }

  // ------------------------------------------------------------------ helpers

  private transition(o: Order, to: OrderState, ctx: Ctx): void {
    if (o.state === to && to === "PARTIAL") {
      o.updatedSeq = ctx.seq;
      ctx.changedOrders.add(o.id);
      return;
    }
    if (!canTransition(o.state, to)) throw new InvariantViolation("INV-5", `order ${o.id}: ${o.state} -> ${to}`);
    o.state = to;
    o.updatedSeq = ctx.seq;
    ctx.changedOrders.add(o.id);
  }

  private post(ctx: Ctx, kind: string, ref: string, postings: Posting[]): void {
    const tx = this._ledger.post(kind, ref, ctx.seq, ctx.ts, postings, ctx.changedBalances);
    this.emit(ctx, { type: "LedgerPosted", tx });
  }

  private emit(ctx: Ctx, body: EventBody): void {
    ctx.events.push({ ...body, eventSeq: ++this.eventSeq, seq: ctx.seq, ts: ctx.ts } as EngineEvent);
  }

  private touch(ctx: Ctx, symbol: string, side: Side, price: bigint): void {
    ctx.touched.set(`${side}:${price}`, { symbol, side, price });
  }

  private trackAsset(accountId: string, asset: string): void {
    let s = this.accountAssets.get(accountId);
    if (!s) this.accountAssets.set(accountId, (s = new Set()));
    s.add(asset);
  }

  // ------------------------------------------------------------------ state hash, snapshots

  /**
   * Canonical description of the full state, one line per fact, in a fixed order.
   * Two exchanges with equal lines are indistinguishable to every command (INV-7).
   */
  *canonicalLines(): Generator<string> {
    yield `seq=${this._seq} eventSeq=${this.eventSeq} nextOrder=${this.nextOrderId} nextTrade=${this.nextTradeId} nextTx=${this._ledger.nextTransactionId}`;
    for (const a of this.accountIds()) yield `A ${a}`;
    for (const m of this.markets()) {
      yield `M ${m.symbol} ${m.base} ${m.quote} ${m.baseScale} ${m.tickSize} ${m.lotSize} ${m.minNotional} ${m.status}`;
    }
    for (const [k, v] of this._ledger.entries()) yield `B ${k} ${v}`;
    const ids = [...this.orders.keys()].sort((a, b) => a - b);
    for (const id of ids) {
      const o = this.orders.get(id)!;
      yield `O ${o.id} ${o.accountId} ${o.clientOrderId} ${o.symbol} ${o.side} ${o.type} ${o.tif} ${o.price ?? "-"} ${o.qty} ${o.remaining} ${o.filled} ${o.reserved} ${o.state} ${o.rejectReason ?? "-"} ${o.cancelReason ?? "-"} ${o.createdSeq} ${o.updatedSeq} ${o.ts}`;
    }
    for (const m of this.markets()) {
      const b = this.books.get(m.symbol)!;
      for (const side of [b.bids, b.asks]) {
        for (const lvl of side.levels) {
          const q: number[] = [];
          for (const o of lvl.orders()) q.push(o.id);
          yield `L ${m.symbol} ${side.side} ${lvl.price} ${lvl.total} ${q.join(",")}`;
        }
      }
    }
  }

  /** SHA-256 over the canonical state (hex). */
  stateHash(): string {
    return sha256Lines(this.canonicalLines());
  }

  snapshot(): ExchangeSnapshot {
    const books: ExchangeSnapshot["books"] = {};
    for (const m of this.markets()) {
      const b = this.books.get(m.symbol)!;
      const ids = (s: BookSide): number[] => s.levels.flatMap((l) => [...l.orders()].map((o) => o.id));
      books[m.symbol] = { bids: ids(b.bids), asks: ids(b.asks) };
    }
    return {
      version: 1,
      seq: this._seq,
      eventSeq: this.eventSeq,
      nextOrderId: this.nextOrderId,
      nextTradeId: this.nextTradeId,
      accounts: this.accountIds().map((id) => [id, [...(this.accountAssets.get(id) ?? [])].sort()]),
      markets: this.markets().map((m) => ({
        ...m,
        baseScale: m.baseScale.toString(),
        tickSize: m.tickSize.toString(),
        lotSize: m.lotSize.toString(),
        minNotional: m.minNotional.toString(),
      })),
      ledger: this._ledger.dump(),
      orders: [...this.orders.values()]
        .sort((a, b) => a.id - b.id)
        .map((o) => ({
          id: o.id,
          accountId: o.accountId,
          clientOrderId: o.clientOrderId,
          symbol: o.symbol,
          side: o.side,
          type: o.type,
          tif: o.tif,
          price: o.price === null ? null : o.price.toString(),
          qty: o.qty.toString(),
          remaining: o.remaining.toString(),
          filled: o.filled.toString(),
          reserved: o.reserved.toString(),
          state: o.state,
          rejectReason: o.rejectReason,
          cancelReason: o.cancelReason,
          createdSeq: o.createdSeq,
          updatedSeq: o.updatedSeq,
          ts: o.ts,
          fingerprint: o.fingerprint,
        })),
      books,
    };
  }

  static restore(s: ExchangeSnapshot): Exchange {
    if (s.version !== 1) throw new Error(`unsupported snapshot version ${s.version}`);
    const ex = new Exchange();
    ex._seq = s.seq;
    ex.eventSeq = s.eventSeq;
    ex.nextOrderId = s.nextOrderId;
    ex.nextTradeId = s.nextTradeId;
    for (const [id, assets] of s.accounts) {
      ex.accounts.add(id);
      ex.accountAssets.set(id, new Set(assets));
    }
    for (const m of s.markets) {
      ex._markets.set(m.symbol, {
        ...m,
        baseScale: BigInt(m.baseScale),
        tickSize: BigInt(m.tickSize),
        lotSize: BigInt(m.lotSize),
        minNotional: BigInt(m.minNotional),
      });
      ex.books.set(m.symbol, new OrderBook(m.symbol));
    }
    ex._ledger = Ledger.restore(s.ledger);
    for (const r of s.orders) {
      const o: Order = {
        ...r,
        price: r.price === null ? null : BigInt(r.price),
        qty: BigInt(r.qty),
        remaining: BigInt(r.remaining),
        filled: BigInt(r.filled),
        reserved: BigInt(r.reserved),
        prev: null,
        next: null,
        level: null,
      };
      ex.orders.set(o.id, o);
      ex.clientIndex.set(clientKey(o.accountId, o.clientOrderId), o.id);
      if (isOpen(o.state)) ex.open.set(o.id, o);
    }
    for (const [symbol, sides] of Object.entries(s.books)) {
      const book = ex.books.get(symbol)!;
      for (const id of sides.bids) book.bids.add(ex.orders.get(id)!);
      for (const id of sides.asks) book.asks.add(ex.orders.get(id)!);
    }
    return ex;
  }
}

export interface ExchangeSnapshot {
  version: 1;
  seq: number;
  eventSeq: number;
  nextOrderId: number;
  nextTradeId: number;
  accounts: Array<[string, string[]]>;
  markets: Array<Omit<Market, "baseScale" | "tickSize" | "lotSize" | "minNotional"> & {
    baseScale: string;
    tickSize: string;
    lotSize: string;
    minNotional: string;
  }>;
  ledger: { balances: Array<[string, string]>; nextTxId: number; txCount: number };
  orders: Array<{
    id: number;
    accountId: string;
    clientOrderId: string;
    symbol: string;
    side: Side;
    type: OrderType;
    tif: TimeInForce;
    price: string | null;
    qty: string;
    remaining: string;
    filled: string;
    reserved: string;
    state: OrderState;
    rejectReason: ErrorCode | null;
    cancelReason: CancelReason | null;
    createdSeq: number;
    updatedSeq: number;
    ts: number;
    fingerprint: string;
  }>;
  books: Record<string, { bids: number[]; asks: number[] }>;
}

// ------------------------------------------------------------------ module helpers

function crosses(side: Side, limit: bigint, bookPrice: bigint): boolean {
  return side === "buy" ? bookPrice <= limit : bookPrice >= limit;
}

function clientKey(accountId: string, clientOrderId: string): string {
  return `${accountId}\u0000${clientOrderId}`;
}

function fingerprint(cmd: Extract<Command, { type: "PlaceOrder" }>): string {
  return `${cmd.symbol}|${cmd.side}|${cmd.orderType}|${cmd.tif}|${cmd.price ?? ""}|${cmd.qty}`;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function view(o: Order): OrderView {
  return {
    id: o.id,
    accountId: o.accountId,
    clientOrderId: o.clientOrderId,
    symbol: o.symbol,
    side: o.side,
    type: o.type,
    tif: o.tif,
    price: o.price,
    qty: o.qty,
    remaining: o.remaining,
    filled: o.filled,
    reserved: o.reserved,
    state: o.state,
    rejectReason: o.rejectReason,
    cancelReason: o.cancelReason,
    createdSeq: o.createdSeq,
    updatedSeq: o.updatedSeq,
    ts: o.ts,
  };
}

/** Exported for invariant checks and projections. */
export { parseKey, userKey };
