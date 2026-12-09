import { Exchange, assertInvariants, type ApplyResult, type Command, type CommandEnvelope, type MarketConfig, type Trade } from "../src/index.js";

export const SIM: MarketConfig = {
  symbol: "SIM-CRD",
  base: "SIM",
  quote: "CRD",
  baseScale: 1000n, // SIM has 3 decimals
  tickSize: 100n, // 1.00 CRD
  lotSize: 10n, // 0.010 SIM
  minNotional: 0n,
};

/** Small harness: assigns seq/ts, keeps the log, checks invariants after every command. */
export class Harness {
  ex = new Exchange();
  log: CommandEnvelope[] = [];
  trades: Trade[] = [];
  results: ApplyResult[] = [];
  checkEvery = true;

  run(cmd: Command): ApplyResult {
    const env: CommandEnvelope = { seq: this.log.length + 1, ts: 1_700_000_000_000 + this.log.length, cmd };
    this.log.push(env);
    const r = this.ex.apply(env);
    this.results.push(r);
    for (const e of r.events) if (e.type === "Trade") this.trades.push(e.trade);
    if (this.checkEvery) assertInvariants(this.ex);
    return r;
  }

  account(id: string, funds: Record<string, bigint> = {}): void {
    this.run({ type: "CreateAccount", accountId: id });
    for (const [asset, amount] of Object.entries(funds)) this.run({ type: "Deposit", accountId: id, asset, amount });
  }

  market(cfg: MarketConfig = SIM): void {
    this.run({ type: "CreateMarket", market: cfg });
  }

  limit(accountId: string, side: "buy" | "sell", price: bigint, qty: bigint, opts: { tif?: "GTC" | "IOC"; cid?: string; symbol?: string } = {}) {
    const r = this.run({
      type: "PlaceOrder",
      accountId,
      symbol: opts.symbol ?? SIM.symbol,
      clientOrderId: opts.cid ?? `c${this.log.length + 1}`,
      side,
      orderType: "limit",
      tif: opts.tif ?? "GTC",
      price,
      qty,
    });
    if (r.outcome.kind !== "order") throw new Error(`unexpected outcome ${JSON.stringify(r.outcome.kind)}`);
    return r.outcome.order;
  }

  marketOrder(accountId: string, side: "buy" | "sell", qty: bigint, cid?: string) {
    const r = this.run({
      type: "PlaceOrder",
      accountId,
      symbol: SIM.symbol,
      clientOrderId: cid ?? `m${this.log.length + 1}`,
      side,
      orderType: "market",
      tif: "IOC",
      qty,
    });
    if (r.outcome.kind !== "order") throw new Error("unexpected outcome");
    return r.outcome.order;
  }
}

/** Deterministic PRNG (mulberry32) so randomised tests are reproducible by seed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
