/**
 * API fuzzing: random and hostile order bodies (bad decimals, overflow-sized numbers, wrong types,
 * extra fields, huge strings) must never produce a 500, never break an invariant, and never
 * leave the projections disagreeing with the engine.
 */
import { checkInvariants } from "@counterpoint/engine";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { freshPool, newAccount, startApp } from "./helpers.js";

let pool: Pool;
let app: App;
let auth: Record<string, string>;

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool);
  auth = (await newAccount(app, "fuzz")).auth;
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

const decimalish = fc.oneof(
  fc.constantFrom("0", "0.0", "-1", "1e9", "NaN", "Infinity", "", " 1", "1.", ".5", "00001.00", "9".repeat(31), "9".repeat(60), "1.0000000000000000001", "100.00", "0.100", "1,5"),
  fc.float().map(String),
  fc.integer().map(String),
  fc.bigInt({ min: 0n, max: 10n ** 40n }).map((b) => `${b / 1000n}.${(b % 1000n).toString().padStart(3, "0")}`),
);
const anyValue = fc.oneof(fc.string({ maxLength: 80 }), fc.integer(), fc.boolean(), fc.constant(null), fc.object({ maxDepth: 1 }), decimalish);
const mostly = <T,>(good: fc.Arbitrary<T>, bad: fc.Arbitrary<unknown>) => fc.oneof({ weight: 5, arbitrary: good as fc.Arbitrary<unknown> }, { weight: 1, arbitrary: bad });
const body = fc.record(
  {
    symbol: mostly(fc.constantFrom("SIM-CRD", "ORB-CRD"), fc.oneof(fc.constantFrom("NOPE", "", "SIM-CRD; DROP TABLE orders"), anyValue)),
    clientOrderId: mostly(fc.uuid(), fc.oneof(fc.string({ maxLength: 100 }), anyValue)),
    side: mostly(fc.constantFrom("buy", "sell"), anyValue),
    type: mostly(fc.constantFrom("limit", "market"), anyValue),
    timeInForce: mostly(fc.constantFrom("GTC", "IOC"), anyValue),
    price: mostly(fc.integer({ min: 1, max: 20_000 }).map((n) => (n / 100).toFixed(2)), decimalish),
    quantity: mostly(fc.integer({ min: 1, max: 5000 }).map((n) => (n / 100).toFixed(3)), decimalish),
    extra: anyValue,
  },
  { requiredKeys: ["symbol", "clientOrderId", "side", "type", "quantity"] },
);

describe("API fuzz", () => {
  it("random order bodies never cause a 5xx or break invariants", async () => {
    const statuses = new Map<number, number>();
    await fc.assert(
      fc.asyncProperty(body, async (b) => {
        const r = await app.fastify.inject({ method: "POST", url: "/v1/orders", payload: b as object, headers: auth });
        statuses.set(r.statusCode, (statuses.get(r.statusCode) ?? 0) + 1);
        expect(r.statusCode).toBeLessThan(500);
        expect(() => r.json()).not.toThrow();
      }),
      { numRuns: 1500 },
    );
    // mostly rejected at the edge, but some valid orders got through to the engine
    expect([...statuses.keys()].some((s) => s === 201 || s === 422)).toBe(true);
    expect(await app.writer.atCommitted((ex) => checkInvariants(ex))).toEqual([]);
  });

  it("non-JSON bodies, oversized bodies and bad ids are handled as 4xx", async () => {
    const raw = await app.fastify.inject({ method: "POST", url: "/v1/orders", payload: "{not json", headers: { ...auth, "content-type": "application/json" } });
    expect(raw.statusCode).toBe(400);
    const big = await app.fastify.inject({ method: "POST", url: "/v1/orders", payload: { symbol: "x".repeat(40_000) }, headers: auth });
    expect(big.statusCode).toBe(413);
    for (const id of ["abc", "-1", "1e3", "99999999999999999999", "0"]) {
      const r = await app.fastify.inject({ method: "DELETE", url: `/v1/orders/${id}`, headers: auth });
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
      expect(r.statusCode).toBeLessThan(500);
    }
  });
});
