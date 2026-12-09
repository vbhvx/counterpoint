/**
 * Reference bots. Each is a small, readable strategy built only on the public bot API, meant to
 * generate realistic simulated activity and to show how a bot author uses the SDK.
 *
 *  - MarketMaker:  quotes a ladder of bids and asks around a drifting fair value, re-quoting often.
 *  - NoiseTaker:   sends random small market and IOC orders that take liquidity.
 *  - MeanReverter: watches the trade feed; trades against moves away from a moving average.
 *
 * None of these is investment advice or a real strategy: simulated funds, invented markets.
 */
import { ApiError, type CounterpointClient, type MarketInfo } from "./client.js";

export type Rng = () => number;

export function seeded(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Round to the market grid and format as the API's decimal strings. */
export class Grid {
  readonly tick: number;
  readonly lot: number;
  readonly minNotional: number;
  constructor(readonly m: MarketInfo) {
    this.tick = Number(m.tickSize);
    this.lot = Number(m.lotSize);
    this.minNotional = Number(m.minNotional);
  }
  price(p: number): string {
    const ticks = Math.max(1, Math.round(p / this.tick));
    return (ticks * this.tick).toFixed(this.m.priceDecimals);
  }
  qty(lots: number): string {
    return (Math.max(1, Math.round(lots)) * this.lot).toFixed(this.m.quantityDecimals);
  }
  /** Smallest lot count whose notional clears the minimum at price p. */
  minLots(p: number): number {
    return Math.max(1, Math.ceil(this.minNotional / (p * this.lot)));
  }
}

export interface Bot {
  readonly name: string;
  readonly intervalMs: number;
  start?(): Promise<void>;
  step(): Promise<void>;
  stop?(): Promise<void>;
}

const normal = (r: Rng) => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());

async function topUpIfLow(client: CounterpointClient, assets: string[]): Promise<void> {
  const balances = await client.balances();
  for (const a of assets) {
    const b = balances.find((x) => x.asset === a);
    const avail = b ? Number(b.available) : 0;
    const threshold = a === "CRD" ? 20_000 : a === "SIM" ? 20 : 1_000;
    if (avail < threshold) await client.faucet(a).catch(() => undefined);
  }
}

export class MarketMaker implements Bot {
  readonly name: string;
  readonly intervalMs: number;
  private fair: number;
  private readonly anchor: number;
  private readonly grid: Grid;
  private steps = 0;

  constructor(
    private readonly client: CounterpointClient,
    private readonly market: MarketInfo,
    private readonly rng: Rng,
    opts: { fair: number; spreadBps?: number; levels?: number; vol?: number; intervalMs?: number } ,
  ) {
    this.name = `market-maker:${market.symbol}`;
    this.fair = opts.fair;
    this.anchor = opts.fair;
    this.grid = new Grid(market);
    this.spreadBps = opts.spreadBps ?? 20;
    this.levels = opts.levels ?? 6;
    this.vol = opts.vol ?? 0.0025;
    this.intervalMs = opts.intervalMs ?? 1500;
  }
  private readonly spreadBps: number;
  private readonly levels: number;
  private readonly vol: number;

  async start(): Promise<void> {
    const t = this.market.ticker;
    if (t?.last) this.fair = Number(t.last);
  }

  async step(): Promise<void> {
    // fair value: random walk with gentle pull back toward the anchor
    this.fair *= Math.exp(this.vol * normal(this.rng) + 0.02 * Math.log(this.anchor / this.fair));
    if (this.steps++ % 10 === 0) await topUpIfLow(this.client, [this.market.base, this.market.quote]);
    await this.client.cancelAll(this.market.symbol);
    const half = (this.fair * this.spreadBps) / 20_000;
    const gap = Math.max(this.grid.tick, this.fair * 0.001);
    const orders = [];
    for (let i = 0; i < this.levels; i++) {
      const bid = this.fair - half - i * gap;
      const ask = this.fair + half + i * gap;
      const lots = this.grid.minLots(this.fair) * (1 + Math.floor(this.rng() * 4) + i);
      orders.push(this.client.placeOrder({ symbol: this.market.symbol, side: "buy", type: "limit", price: this.grid.price(bid), quantity: this.grid.qty(lots) }));
      orders.push(this.client.placeOrder({ symbol: this.market.symbol, side: "sell", type: "limit", price: this.grid.price(ask), quantity: this.grid.qty(lots) }));
    }
    await Promise.all(orders);
  }

  async stop(): Promise<void> {
    await this.client.cancelAll(this.market.symbol).catch(() => undefined);
  }
}

export class NoiseTaker implements Bot {
  readonly name: string;
  readonly intervalMs: number;
  private readonly grid: Grid;
  private steps = 0;
  constructor(
    private readonly client: CounterpointClient,
    private readonly market: MarketInfo,
    private readonly rng: Rng,
    opts: { intervalMs?: number } = {},
  ) {
    this.name = `noise-taker:${market.symbol}`;
    this.grid = new Grid(market);
    this.intervalMs = opts.intervalMs ?? 700;
  }

  async step(): Promise<void> {
    if (this.steps++ % 15 === 0) await topUpIfLow(this.client, [this.market.base, this.market.quote]);
    const side = this.rng() < 0.5 ? "buy" : "sell";
    const book = await this.client.book(this.market.symbol, 1);
    const ref = Number((side === "buy" ? book.asks[0]?.[0] : book.bids[0]?.[0]) ?? 0);
    if (!ref) return;
    const lots = this.grid.minLots(ref) * (1 + Math.floor(this.rng() * 3));
    try {
      if (this.rng() < 0.6) {
        await this.client.placeOrder({ symbol: this.market.symbol, side, type: "market", quantity: this.grid.qty(lots) });
      } else {
        // IOC limit a tick or two through the touch
        const through = (1 + Math.floor(this.rng() * 2)) * this.grid.tick * (side === "buy" ? 1 : -1);
        await this.client.placeOrder({ symbol: this.market.symbol, side, type: "limit", timeInForce: "IOC", price: this.grid.price(ref + through), quantity: this.grid.qty(lots) });
      }
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
    }
  }
}

export class MeanReverter implements Bot {
  readonly name: string;
  readonly intervalMs: number;
  private readonly grid: Grid;
  private ema: number | null = null;
  private last: number | null = null;
  private feed: { close(): void } | null = null;
  constructor(
    private readonly client: CounterpointClient,
    private readonly market: MarketInfo,
    private readonly rng: Rng,
    opts: { threshold?: number; intervalMs?: number } = {},
  ) {
    this.name = `mean-reverter:${market.symbol}`;
    this.grid = new Grid(market);
    this.threshold = opts.threshold ?? 0.002;
    this.intervalMs = opts.intervalMs ?? 2000;
  }
  private readonly threshold: number;

  async start(): Promise<void> {
    this.feed = this.client.stream([`trades.${this.market.symbol}`], (m) => {
      const prices = m.type === "trade" ? [Number(m.price)] : m.type === "snapshot" ? ((m.trades as Array<{ price: string }>) ?? []).map((t) => Number(t.price)) : [];
      for (const p of prices) {
        this.last = p;
        this.ema = this.ema === null ? p : this.ema + 0.08 * (p - this.ema);
      }
    });
  }

  async step(): Promise<void> {
    if (this.ema === null || this.last === null) return;
    const dev = (this.last - this.ema) / this.ema;
    if (Math.abs(dev) < this.threshold) return;
    const side = dev > 0 ? "sell" : "buy";
    const lots = this.grid.minLots(this.last) * (1 + Math.floor(this.rng() * 2));
    // lean toward the average with an IOC limit so the bot never chases far
    const price = this.grid.price(this.last + (this.ema - this.last) * 0.25);
    await this.client.placeOrder({ symbol: this.market.symbol, side, type: "limit", timeInForce: "IOC", price, quantity: this.grid.qty(lots) }).catch((e) => {
      if (!(e instanceof ApiError)) throw e;
    });
  }

  async stop(): Promise<void> {
    this.feed?.close();
  }
}

/** Run bots on their own timers until `signal` aborts. Errors are logged, not fatal. */
export async function runBots(bots: Bot[], signal: AbortSignal, log: (s: string) => void = console.log): Promise<void> {
  for (const b of bots) await b.start?.();
  const loops = bots.map(async (b) => {
    while (!signal.aborted) {
      const t0 = Date.now();
      try {
        await b.step();
      } catch (e) {
        log(`[${b.name}] ${(e as Error).message}`);
      }
      const wait = Math.max(50, b.intervalMs - (Date.now() - t0));
      await new Promise((r) => {
        const t = setTimeout(r, wait);
        signal.addEventListener("abort", () => (clearTimeout(t), r(null)), { once: true });
      });
    }
  });
  await Promise.all(loops);
  for (const b of bots) await b.stop?.().catch(() => undefined);
}
