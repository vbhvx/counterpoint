/** The route rules of the web app (apps/web/src/guards.ts) and the server's SPA fallback. */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { classify, redirectFor, safeNext } from "../../web/src/guards.js";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { freshPool, startApp } from "./helpers.js";

const out = { signedIn: false, onboarded: false };
const fresh = { signedIn: true, onboarded: false };
const done = { signedIn: true, onboarded: true };

describe("route rules", () => {
  it("logged-out user on a protected page goes to login and comes back", () => {
    expect(redirectFor("/dashboard", "", out)).toBe("/login?next=%2Fdashboard");
    expect(redirectFor("/settings", "?tab=x", out)).toBe("/login?next=%2Fsettings%3Ftab%3Dx");
    expect(redirectFor("/onboarding", "", out)).toBe("/login?next=%2Fonboarding");
  });
  it("only same-site paths are used after login", () => {
    expect(safeNext("/orders")).toBe("/orders");
    expect(safeNext("https://evil.example")).toBeNull();
    expect(safeNext("//evil.example")).toBeNull();
    expect(safeNext("/\\evil")).toBeNull();
    expect(safeNext(null)).toBeNull();
  });
  it("unfinished onboarding redirects every app page", () => {
    for (const p of ["/dashboard", "/orders", "/portfolio", "/ledger", "/settings", "/billing", "/security", "/trade", "/replay", "/messages"]) expect(redirectFor(p, "", fresh)).toBe("/onboarding");
    expect(redirectFor("/onboarding", "", fresh)).toBeNull();
    expect(redirectFor("/pricing", "", fresh)).toBeNull(); // public pages stay public
    expect(redirectFor("/verify-email", "?token=x", fresh)).toBeNull();
    expect(redirectFor("/onboarding", "", done)).toBe("/dashboard");
  });
  it("logged-in user on login or signup goes to the dashboard", () => {
    for (const p of ["/login", "/signup", "/forgot-password", "/reset-password", "/verify-otp"]) {
      expect(redirectFor(p, "", done)).toBe("/dashboard");
      expect(redirectFor(p, "", out)).toBeNull();
    }
  });
  it("unknown addresses go to the dashboard (in) or login (out)", () => {
    expect(classify("/nope")).toBe("unknown");
    expect(redirectFor("/nope", "", done)).toBe("/dashboard");
    expect(redirectFor("/nope/deeper", "", out)).toBe("/login");
  });
  it("the trading demo stays readable while logged out", () => {
    expect(redirectFor("/trade", "", out)).toBeNull();
    expect(redirectFor("/replay", "", out)).toBeNull();
    expect(redirectFor("/dashboard", "", done)).toBeNull();
  });
});

describe("server fallback for the app", () => {
  let pool: Pool;
  let app: App;
  beforeAll(async () => {
    const root = mkdtempSync(join(tmpdir(), "cpweb-"));
    writeFileSync(join(root, "index.html"), "<html>landing</html>");
    writeFileSync(join(root, "app.html"), "<html>app shell</html>");
    writeFileSync(join(root, "404.html"), "<html>missing</html>");
    pool = await freshPool();
    app = await startApp(pool, { webRoot: root });
    app.limiter.enabled = false;
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it("serves the app for known and unknown extensionless addresses, 404 for files and API paths", async () => {
    for (const p of ["/dashboard", "/pricing", "/login", "/something/else"]) {
      const r = await app.fastify.inject({ method: "GET", url: p });
      expect(r.statusCode).toBe(200);
      expect(r.body).toContain("app shell");
    }
    expect((await app.fastify.inject({ method: "GET", url: "/missing.js" })).statusCode).toBe(404);
    const api = await app.fastify.inject({ method: "GET", url: "/v1/nope" });
    expect(api.statusCode).toBe(404);
    expect(api.json().error.code).toBe("NOT_FOUND");
  });

  it("sends signed-in visitors from the landing page to the dashboard", async () => {
    expect((await app.fastify.inject({ method: "GET", url: "/" })).body).toContain("landing");
    const s = await app.fastify.inject({ method: "POST", url: "/v1/auth/signup", payload: { email: "landing@example.com", password: "a long enough password" }, headers: { origin: "http://localhost", host: "localhost" } });
    const cookie = String(s.headers["set-cookie"]).split(";")[0]!;
    const r = await app.fastify.inject({ method: "GET", url: "/", headers: { cookie } });
    expect(r.statusCode).toBe(302);
    expect(r.headers.location).toBe("/dashboard");
  });
});
