/**
 * Rewind (module 58): rebuild state from the ordered command log.
 *
 * The log is the source of truth; an Exchange is a cache that can always be rebuilt. Recovery is
 * `snapshot + replay(tail)`, and the result is checked by comparing state hashes (INV-7).
 */
import { Exchange, type ExchangeSnapshot } from "./exchange.js";
import type { ApplyResult, CommandEnvelope } from "./types.js";

export interface ReplayOptions {
  /** Start from this snapshot instead of an empty exchange. */
  from?: ExchangeSnapshot;
  /** Stop after this seq (inclusive). */
  toSeq?: number;
  /** Called after each command, e.g. to collect events or render frames. */
  onApply?: (result: ApplyResult, ex: Exchange) => void;
}

export function replay(log: Iterable<CommandEnvelope>, opts: ReplayOptions = {}): Exchange {
  const ex = opts.from ? Exchange.restore(opts.from) : new Exchange();
  for (const env of log) {
    if (env.seq <= ex.seq) continue; // already covered by the snapshot
    if (opts.toSeq !== undefined && env.seq > opts.toSeq) break;
    const r = ex.apply(env);
    opts.onApply?.(r, ex);
  }
  return ex;
}

export async function replayAsync(log: AsyncIterable<CommandEnvelope>, opts: ReplayOptions = {}): Promise<Exchange> {
  const ex = opts.from ? Exchange.restore(opts.from) : new Exchange();
  for await (const env of log) {
    if (env.seq <= ex.seq) continue;
    if (opts.toSeq !== undefined && env.seq > opts.toSeq) break;
    const r = ex.apply(env);
    opts.onApply?.(r, ex);
  }
  return ex;
}

/** Replay the same log twice from scratch and return both hashes (they must be equal). */
export function verifyDeterminism(log: CommandEnvelope[]): { first: string; second: string; equal: boolean } {
  const first = replay(log).stateHash();
  const second = replay(log).stateHash();
  return { first, second, equal: first === second };
}
