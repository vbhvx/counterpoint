/**
 * Counterpoint (module 49): the double-entry ledger.
 *
 * Every balance is a ledger account. A user holds two per asset:
 *   acct:<id>:<asset>:available   and   acct:<id>:<asset>:reserved
 * System accounts are `sys:<name>:<asset>`. `sys:issuance` is the only account allowed to
 * go negative: it is the counter-entry for simulated deposits, so the sum of every
 * balance in an asset is always exactly zero (INV-1).
 *
 * Transactions are validated in full before any balance changes:
 *  - each transaction sums to zero per asset (INV-1)
 *  - no non-issuance account ends below zero (INV-2)
 */
import { InvariantViolation } from "./errors.js";
import type { Bucket, LedgerTransaction, Posting } from "./types.js";

export const ISSUANCE = "issuance";

export function userKey(accountId: string, asset: string, bucket: Bucket): string {
  return `acct:${accountId}:${asset}:${bucket}`;
}

export function systemKey(name: string, asset: string): string {
  return `sys:${name}:${asset}`;
}

export function userPosting(accountId: string, asset: string, bucket: Bucket, amount: bigint): Posting {
  return { ledgerAccount: userKey(accountId, asset, bucket), accountId, bucket, asset, amount };
}

export function systemPosting(name: string, asset: string, amount: bigint): Posting {
  return { ledgerAccount: systemKey(name, asset), accountId: null, bucket: null, asset, amount };
}

function minimumFor(ledgerAccount: string): bigint | null {
  // null = unbounded below. Only issuance may go negative.
  return ledgerAccount.startsWith(`sys:${ISSUANCE}:`) ? null : 0n;
}

export class Ledger {
  private readonly balances = new Map<string, bigint>();
  /** Running total of every posting ever made, per asset. Must stay 0 (INV-1). */
  private readonly assetTotals = new Map<string, bigint>();
  private nextTxId = 1;
  private txCount = 0;

  balance(key: string): bigint {
    return this.balances.get(key) ?? 0n;
  }

  available(accountId: string, asset: string): bigint {
    return this.balance(userKey(accountId, asset, "available"));
  }

  reserved(accountId: string, asset: string): bigint {
    return this.balance(userKey(accountId, asset, "reserved"));
  }

  /** Post a balanced transaction atomically. Throws InvariantViolation and changes nothing if invalid. */
  post(
    kind: string,
    ref: string,
    seq: number,
    ts: number,
    postings: Posting[],
    changed?: Set<string>,
  ): LedgerTransaction {
    const perAsset = new Map<string, bigint>();
    const next = new Map<string, bigint>();
    for (const p of postings) {
      if (p.amount === 0n) continue;
      perAsset.set(p.asset, (perAsset.get(p.asset) ?? 0n) + p.amount);
      const before = next.has(p.ledgerAccount) ? next.get(p.ledgerAccount)! : this.balance(p.ledgerAccount);
      next.set(p.ledgerAccount, before + p.amount);
    }
    for (const [asset, sum] of perAsset) {
      if (sum !== 0n) throw new InvariantViolation("INV-1", `transaction ${kind}/${ref} sums to ${sum} in ${asset}`);
    }
    for (const [key, value] of next) {
      const min = minimumFor(key);
      if (min !== null && value < min) {
        throw new InvariantViolation("INV-2", `${key} would be ${value} (< ${min}) in ${kind}/${ref}`);
      }
    }
    for (const [key, value] of next) {
      this.balances.set(key, value);
      changed?.add(key);
    }
    for (const p of postings) {
      if (p.amount !== 0n) this.assetTotals.set(p.asset, (this.assetTotals.get(p.asset) ?? 0n) + p.amount);
    }
    this.txCount++;
    return {
      id: this.nextTxId++,
      kind,
      ref,
      seq,
      ts,
      postings: postings.filter((p) => p.amount !== 0n),
    };
  }

  /** All non-zero-history balances, sorted by key (deterministic). */
  entries(): Array<[string, bigint]> {
    return [...this.balances.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  }

  totals(): Map<string, bigint> {
    return new Map(this.assetTotals);
  }

  get transactionCount(): number {
    return this.txCount;
  }

  get nextTransactionId(): number {
    return this.nextTxId;
  }

  // ---- snapshot support
  static restore(state: { balances: Array<[string, string]>; nextTxId: number; txCount: number }): Ledger {
    const l = new Ledger();
    for (const [k, v] of state.balances) {
      const value = BigInt(v);
      l.balances.set(k, value);
      const asset = assetOfKey(k);
      l.assetTotals.set(asset, (l.assetTotals.get(asset) ?? 0n) + value);
    }
    l.nextTxId = state.nextTxId;
    l.txCount = state.txCount;
    return l;
  }

  dump(): { balances: Array<[string, string]>; nextTxId: number; txCount: number } {
    return {
      balances: this.entries().map(([k, v]) => [k, v.toString()]),
      nextTxId: this.nextTxId,
      txCount: this.txCount,
    };
  }
}

/** Parse a ledger key back into its parts. */
export function parseKey(key: string): { owner: string; accountId: string | null; asset: string; bucket: Bucket | null } {
  const parts = key.split(":");
  if (parts[0] === "acct") {
    // acct:<id>:<asset>:<bucket>; ids may not contain ':' (validated on CreateAccount)
    return { owner: `acct:${parts[1]}`, accountId: parts[1] ?? null, asset: parts[2] ?? "", bucket: (parts[3] as Bucket) ?? null };
  }
  return { owner: `sys:${parts[1]}`, accountId: null, asset: parts[2] ?? "", bucket: null };
}

function assetOfKey(key: string): string {
  return parseKey(key).asset;
}
