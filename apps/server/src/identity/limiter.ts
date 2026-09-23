/** Fixed-window rate limiter held in process memory (fits one instance; use a shared store for several). */
export class RateLimiter {
  enabled = true;
  private readonly hits = new Map<string, { n: number; reset: number }>();
  /** Returns true when the call is allowed. */
  allow(key: string, max: number, windowMs: number, now = Date.now()): boolean {
    if (!this.enabled) return true;
    if (this.hits.size > 20_000) for (const [k, v] of this.hits) if (v.reset <= now) this.hits.delete(k);
    const cur = this.hits.get(key);
    if (!cur || cur.reset <= now) {
      this.hits.set(key, { n: 1, reset: now + windowMs });
      return true;
    }
    cur.n++;
    return cur.n <= max;
  }
  clear(): void {
    this.hits.clear();
  }
}
