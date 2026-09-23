/**
 * In-process engine benchmark (no I/O): how fast the deterministic core applies commands.
 *
 *   npm run bench            # defaults: 1,000,000 commands, seed 49
 *   npm run bench -- 2000000 7
 *
 * Workload (seeded, reproducible): 200 accounts, one market; 62% limit GTC near the touch,
 * 8% limit IOC, 10% market, 20% cancels of a random open order. Measures apply() throughput,
 * per-command latency (p50/p99/p99.9/max), then full replay from the log and state hashing.
 */
import { Exchange, replay, type Command, type CommandEnvelope } from "@counterpoint/engine";

const N = Number(process.argv[2] ?? 1_000_000);
const seed = Number(process.argv[3] ?? 49);

function rng(s: number) {
  let a = s >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const r = rng(seed);
const ACCTS = 200;
const log: CommandEnvelope[] = [];
let seq = 0;
const push = (cmd: Command) => log.push({ seq: ++seq, ts: 1_700_000_000_000 + seq, cmd });
push({ type: "CreateMarket", market: { symbol: "SIM-CRD", base: "SIM", quote: "CRD", baseScale: 1000n, tickSize: 10n, lotSize: 100n, minNotional: 0n } });
for (let i = 0; i < ACCTS; i++) {
  push({ type: "CreateAccount", accountId: `a${i}` });
  push({ type: "Deposit", accountId: `a${i}`, asset: "CRD", amount: 10n ** 15n });
  push({ type: "Deposit", accountId: `a${i}`, asset: "SIM", amount: 10n ** 13n });
}
const setup = log.length;

// Generate the stream against a shadow engine so cancels target orders that are really open.
const shadow = replay(log);
const openIds: number[] = [];
let mid = 10_000; // 100.00 CRD in ticks of 0.10 => price = mid * 10
for (let i = 0; i < N; i++) {
  const acct = `a${Math.floor(r() * ACCTS)}`;
  const x = r();
  let cmd: Command;
  if (x < 0.2 && openIds.length) {
    const j = Math.floor(r() * openIds.length);
    const id = openIds[j]!;
    openIds[j] = openIds[openIds.length - 1]!;
    openIds.pop();
    const o = shadow.getOrder(id)!;
    cmd = { type: "CancelOrder", accountId: o.accountId, orderId: id };
  } else if (x < 0.3) {
    cmd = { type: "PlaceOrder", accountId: acct, symbol: "SIM-CRD", clientOrderId: `c${i}`, side: r() < 0.5 ? "buy" : "sell", orderType: "market", tif: "IOC", qty: BigInt(1 + Math.floor(r() * 20)) * 100n };
  } else {
    if (r() < 0.01) mid += r() < 0.5 ? -1 : 1;
    const side = r() < 0.5 ? "buy" : "sell";
    const off = Math.floor(r() * 25) - 3; // mostly passive, some crossing
    const ticks = side === "buy" ? mid - off : mid + off;
    cmd = { type: "PlaceOrder", accountId: acct, symbol: "SIM-CRD", clientOrderId: `c${i}`, side, orderType: "limit", tif: x < 0.38 ? "IOC" : "GTC", price: BigInt(ticks) * 10n, qty: BigInt(1 + Math.floor(r() * 20)) * 100n };
  }
  push(cmd);
  const res = shadow.apply(log[log.length - 1]!);
  if (res.outcome.kind === "order" && (res.outcome.order.state === "NEW" || res.outcome.order.state === "PARTIAL")) openIds.push(res.outcome.order.id);
  // drop ids that got filled
  if (openIds.length > 50_000) openIds.splice(0, openIds.length - 50_000);
}

// --- timed run
const ex = new Exchange();
for (let i = 0; i < setup; i++) ex.apply(log[i]!);
const lat = new Float64Array(N);
let trades = 0;
let events = 0;
const t0 = performance.now();
for (let i = 0; i < N; i++) {
  const s = performance.now();
  const res = ex.apply(log[setup + i]!);
  lat[i] = performance.now() - s;
  events += res.events.length;
  for (const e of res.events) if (e.type === "Trade") trades++;
}
const elapsed = (performance.now() - t0) / 1000;
lat.sort();
const q = (p: number) => lat[Math.min(N - 1, Math.floor(p * N))]! * 1000; // microseconds

const th0 = performance.now();
const hash = ex.stateHash();
const hashMs = performance.now() - th0;
const tr0 = performance.now();
const again = replay(log);
const replayS = (performance.now() - tr0) / 1000;
const same = again.stateHash() === hash;

const book = ex.book("SIM-CRD")!;
console.log(
  JSON.stringify(
    {
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      commands: N,
      seed,
      trades,
      events,
      restingOrdersAtEnd: ex.openOrders().length,
      bookLevels: { bids: book.bids.levels.length, asks: book.asks.levels.length },
      throughputCmdPerSec: Math.round(N / elapsed),
      latencyMicros: { p50: +q(0.5).toFixed(2), p99: +q(0.99).toFixed(2), p999: +q(0.999).toFixed(2), max: +q(1).toFixed(1) },
      fullReplaySeconds: +replayS.toFixed(2),
      replayCmdPerSec: Math.round(log.length / replayS),
      stateHashMs: Math.round(hashMs),
      replayHashEqual: same,
    },
    null,
    2,
  ),
);
