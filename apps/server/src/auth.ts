/**
 * API-key auth. Keys are 32 random bytes, shown once, stored only as SHA-256 digests.
 * Keys are prefixed `cpsim_` so a leaked one is recognisable as a simulation credential.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";

export const newApiKey = (): string => `cpsim_${randomBytes(32).toString("base64url")}`;
export const hashKey = (key: string): string => createHash("sha256").update(key).digest("hex");
export const newAccountId = (): string => `acc_${randomBytes(9).toString("base64url").replace(/[^A-Za-z0-9]/g, "x")}`;

export interface Principal {
  accountId: string;
  name: string;
  kind: string;
  /** Set when the key belongs to an email user (extra keys and the session principal). */
  userId?: string;
}

/** In-memory cache of key digest -> principal, backed by the accounts table. */
export class KeyRing {
  private readonly byHash = new Map<string, Principal>();
  constructor(private readonly pool: pg.Pool) {}

  async load(): Promise<void> {
    const r = await this.pool.query<{ id: string; name: string; kind: string; api_key_hash: string }>(
      "SELECT id, name, kind, api_key_hash FROM accounts WHERE api_key_hash IS NOT NULL",
    );
    for (const row of r.rows) this.byHash.set(row.api_key_hash, { accountId: row.id, name: row.name, kind: row.kind });
  }

  add(hash: string, p: Principal): void {
    this.byHash.set(hash, p);
  }

  remove(hash: string): void {
    this.byHash.delete(hash);
  }

  resolve(key: string | undefined): Principal | null {
    if (!key || !key.startsWith("cpsim_") || key.length > 100) return null;
    return this.byHash.get(hashKey(key)) ?? null;
  }
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
