/**
 * The email-account flow (apps/server/src/identity): signup, verification, 2FA, recovery, onboarding,
 * sessions, API keys, simulated billing, lifecycle and the rules that tie them together.
 * Identity data lives outside the replayed log, which these tests also check.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { totpAt } from "../src/identity/crypto.js";
import type { Pool } from "../src/db/pool.js";
import type { App } from "../src/http/app.js";
import { WebSocket } from "ws";
import { WsClient, freshPool, listen, order, startApp } from "./helpers.js";

let pool: Pool;
let app: App;
const ORIGIN = { origin: "http://localhost", host: "localhost" };
const PASSWORD = "correct horse battery";
let n = 0;

beforeAll(async () => {
  pool = await freshPool();
  app = await startApp(pool);
  app.limiter.enabled = false; // the rate-limit test switches it back on
});
afterAll(async () => {
  await app.close();
  await pool.end();
});

type H = Record<string, string>;
const call = (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown, headers: H = {}) =>
  app.fastify.inject({ method, url, payload: payload as object | undefined, headers: { ...ORIGIN, ...headers } });
const cookieOf = (r: { headers: Record<string, unknown> }): string | null => {
  const sc = r.headers["set-cookie"];
  const v = Array.isArray(sc) ? sc[0] : sc;
  return typeof v === "string" ? (v.split(";")[0] ?? null) : null;
};
const mailTo = async (email: string): Promise<string> => {
  const r = await pool.query<{ body: string }>("SELECT body FROM dev_emails WHERE lower(to_email) = $1 ORDER BY id DESC LIMIT 1", [email.toLowerCase()]);
  return r.rows[0]?.body ?? "";
};
const tokenFromMail = async (email: string) => /token=([A-Za-z0-9_-]+)/u.exec(await mailTo(email))?.[1] ?? "";

interface U {
  email: string;
  cookie: string;
  h: H;
}
async function signup(extra: Record<string, unknown> = {}): Promise<U> {
  const email = `user${++n}-${process.pid}@example.com`;
  const r = await call("POST", "/v1/auth/signup", { email, password: PASSWORD, name: "Test User", ...extra });
  expect(r.statusCode).toBe(201);
  const cookie = cookieOf(r)!;
  return { email, cookie, h: { cookie } };
}
async function verify(u: U): Promise<void> {
  const r = await call("POST", "/v1/auth/verify-email", { token: await tokenFromMail(u.email) });
  expect(r.statusCode).toBe(200);
}
/** Walk onboarding to the end. */
async function onboard(u: U, desk = "Desk One"): Promise<void> {
  expect((await call("POST", "/v1/user/onboarding/1", { name: "Test User", organization: "Acme", role: "trader" }, u.h)).statusCode).toBe(200);
  expect((await call("POST", "/v1/user/onboarding/2", { theme: "dark", defaultMarket: "SIM-CRD", notifyOrders: true, notifyProduct: false }, u.h)).statusCode).toBe(200);
  expect((await call("POST", "/v1/user/onboarding/3", { workspaceName: desk, region: "eu-west", environment: "sandbox" }, u.h)).statusCode).toBe(200);
  expect((await call("POST", "/v1/user/onboarding/finish", {}, u.h)).statusCode).toBe(200);
}
async function login(u: U, extra: Record<string, unknown> = {}) {
  return call("POST", "/v1/auth/login", { email: u.email, password: PASSWORD, ...extra });
}

describe("signup, verification and login", () => {
  it("signs up, logs in at once, sends a verification mail, and stores nothing in clear", async () => {
    const u = await signup();
    const me = await call("GET", "/v1/user", undefined, u.h);
    expect(me.statusCode).toBe(200);
    expect(me.json().user).toMatchObject({ email: u.email, emailVerified: false, plan: "free", onboarding: { step: 1, done: false } });
    expect(await mailTo(u.email)).toContain("/verify-email?token=");
    const raw = u.cookie.split("=")[1]!;
    const sess = await pool.query("SELECT token_hash FROM user_sessions");
    expect(sess.rows.some((s) => s.token_hash === raw)).toBe(false); // session token hashed at rest
    const tok = await tokenFromMail(u.email);
    const toks = await pool.query("SELECT token_hash FROM auth_tokens WHERE kind = 'verify_email'");
    expect(toks.rows.some((t) => t.token_hash === tok)).toBe(false); // verification token hashed at rest
    const pw = await pool.query("SELECT password_hash FROM users WHERE email = $1", [u.email]);
    expect(pw.rows[0].password_hash).toMatch(/^scrypt\$/u);
  });

  it("sets an HttpOnly SameSite=Lax cookie", async () => {
    const r = await call("POST", "/v1/auth/signup", { email: `c${++n}-${process.pid}@example.com`, password: PASSWORD });
    const sc = String(r.headers["set-cookie"]);
    expect(sc).toMatch(/HttpOnly/u);
    expect(sc).toMatch(/SameSite=Lax/u);
  });

  it("rejects duplicates and weak passwords", async () => {
    const u = await signup();
    expect((await call("POST", "/v1/auth/signup", { email: u.email.toUpperCase(), password: PASSWORD })).statusCode).toBe(409);
    expect((await call("POST", "/v1/auth/signup", { email: `w${++n}@example.com`, password: "short" })).json().error.code).toBe("WEAK_PASSWORD");
    expect((await call("POST", "/v1/auth/signup", { email: `w${++n}@example.com`, password: "password123" })).json().error.code).toBe("WEAK_PASSWORD");
  });

  it("answers wrong password and unknown email identically (no enumeration)", async () => {
    const u = await signup();
    const wrong = await call("POST", "/v1/auth/login", { email: u.email, password: "not the password" });
    const unknown = await call("POST", "/v1/auth/login", { email: "nobody@example.com", password: "not the password" });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual(unknown.json());
  });

  it("verifies the email with a single-use link and lets the user resend", async () => {
    const u = await signup();
    expect((await call("POST", "/v1/user/resend-verification", {}, u.h)).statusCode).toBe(200);
    const t = await tokenFromMail(u.email);
    expect((await call("POST", "/v1/auth/verify-email", { token: "nope" })).statusCode).toBe(400);
    expect((await call("POST", "/v1/auth/verify-email", { token: t })).statusCode).toBe(200);
    expect((await call("POST", "/v1/auth/verify-email", { token: t })).statusCode).toBe(400); // single use
    expect((await call("GET", "/v1/user", undefined, u.h)).json().user.emailVerified).toBe(true);
    expect((await call("POST", "/v1/user/resend-verification", {}, u.h)).statusCode).toBe(409);
  });

  it("logs in and out; logout revokes the session on the server", async () => {
    const u = await signup();
    const r = await login(u);
    expect(r.statusCode).toBe(200);
    const c = cookieOf(r)!;
    expect((await call("GET", "/v1/user", undefined, { cookie: c })).statusCode).toBe(200);
    expect((await call("POST", "/v1/auth/logout", {}, { cookie: c })).statusCode).toBe(200);
    expect((await call("GET", "/v1/user", undefined, { cookie: c })).statusCode).toBe(401);
  });
});

describe("onboarding", () => {
  it("locks later steps, creates the trading account at step 3 and finishes", async () => {
    const u = await signup();
    expect((await call("POST", "/v1/user/onboarding/3", { workspaceName: "X", region: "eu-west", environment: "sandbox" }, u.h)).statusCode).toBe(409);
    expect((await call("POST", "/v1/user/onboarding/finish", {}, u.h)).statusCode).toBe(409);
    await onboard(u, "Alpha Desk");
    const me = (await call("GET", "/v1/user", undefined, u.h)).json().user;
    expect(me.onboarding.done).toBe(true);
    expect(me.accountId).toMatch(/^acc_/u);
    const dash = (await call("GET", "/v1/user/dashboard", undefined, u.h)).json();
    expect(dash.balances).toEqual([
      { asset: "CRD", available: "100000.00", reserved: "0.00" },
      { asset: "ORB", available: "5000.00", reserved: "0.00" },
      { asset: "SIM", available: "100.000", reserved: "0.000" },
    ]);
    expect(dash.checklist.map((c: { key: string; done: boolean }) => [c.key, c.done])).toEqual([
      ["workspace", true],
      ["verify", false],
      ["faucet", false],
      ["order", false],
      ["apikey", false],
      ["replay", false],
    ]);
  });
});

describe("trading with the session cookie", () => {
  it("places and reads orders as the linked account, and refuses cross-site posts", async () => {
    const u = await signup();
    await onboard(u, "Cookie Desk");
    const o = order("SIM-CRD", "buy", "10.00", "1.000");
    expect((await call("POST", "/v1/orders", o, { cookie: u.cookie, origin: "http://evil.example" })).statusCode).toBe(403);
    expect((await app.fastify.inject({ method: "POST", url: "/v1/orders", payload: o, headers: { cookie: u.cookie, host: "localhost" } })).statusCode).toBe(403); // no Origin
    const ok = await call("POST", "/v1/orders", o, u.h);
    expect(ok.statusCode).toBe(201);
    expect((await call("GET", "/v1/orders?status=open", undefined, u.h)).json().orders).toHaveLength(1);
    const checklist = (await call("GET", "/v1/user/checklist", undefined, u.h)).json().items;
    expect(checklist.find((c: { key: string }) => c.key === "order").done).toBe(true);
  });

  it("keeps the open key flow working beside email accounts", async () => {
    const r = await app.fastify.inject({ method: "POST", url: "/v1/accounts", payload: { name: "bot-1", kind: "bot" } });
    expect(r.statusCode).toBe(201);
    const key = r.json().apiKey as string;
    const bal = await app.fastify.inject({ method: "GET", url: "/v1/balances", headers: { authorization: `Bearer ${key}` } });
    expect(bal.statusCode).toBe(200);
    // Bearer calls are exempt from the same-origin check (no ambient credentials)
    const ord = await app.fastify.inject({ method: "POST", url: "/v1/orders", payload: order("SIM-CRD", "buy", "9.00", "1.000"), headers: { authorization: `Bearer ${key}`, origin: "http://other.example" } });
    expect(ord.statusCode).toBe(201);
  });
});

describe("private WebSocket channel with the session cookie", () => {
  it("authenticates from the cookie on a same-origin upgrade, and refuses a foreign origin", async () => {
    const u = await signup();
    await onboard(u, "Socket Desk");
    const host = await listen(app);
    const open = async (origin: string) => {
      const c = new WsClient(new WebSocket(`ws://${host}/v1/ws`, { headers: { cookie: u.cookie, origin } }));
      await new Promise<void>((res, rej) => (c.ws.once("open", () => res()), c.ws.once("error", rej)));
      await c.next((m) => m.type === "hello");
      c.send({ op: "auth", session: true });
      return c;
    };
    const good = await open(`http://${host}`);
    expect((await good.next((m) => m.type === "authenticated")).accountId).toMatch(/^acc_/u);
    good.close();
    const bad = await open("http://evil.example");
    expect((await bad.next((m) => m.type === "error")).code).toBe("UNAUTHORIZED");
    bad.close();
  });
});

describe("API keys", () => {
  it("need a verified email, belong to the linked account, respect the plan limit and can be revoked", async () => {
    const u = await signup();
    await onboard(u, "Key Desk");
    const blocked = await call("POST", "/v1/user/api-keys", { name: "bot" }, u.h);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("EMAIL_NOT_VERIFIED");
    await verify(u);
    const k = await call("POST", "/v1/user/api-keys", { name: "bot" }, u.h);
    expect(k.statusCode).toBe(201);
    const key = k.json().apiKey as string;
    const bearer = { authorization: `Bearer ${key}` };
    expect((await app.fastify.inject({ method: "GET", url: "/v1/me", headers: bearer })).json().name).toBe("Key Desk");
    const row = await pool.query("SELECT key_hash FROM user_api_keys WHERE user_id = (SELECT id FROM users WHERE email = $1)", [u.email]);
    expect(row.rows[0].key_hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(row.rows[0].key_hash).not.toContain(key);
    // Free plan allows one key
    expect((await call("POST", "/v1/user/api-keys", { name: "second" }, u.h)).statusCode).toBe(402);
    const list = (await call("GET", "/v1/user/api-keys", undefined, u.h)).json();
    expect(list.keys).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(key);
    expect((await call("DELETE", `/v1/user/api-keys/${k.json().id}`, undefined, u.h)).statusCode).toBe(200);
    expect((await app.fastify.inject({ method: "GET", url: "/v1/me", headers: bearer })).statusCode).toBe(401);
  });
});

describe("two-factor authentication", () => {
  it("authenticator codes, recovery codes (single use) and emailed codes", async () => {
    const u = await signup();
    await verify(u);
    await onboard(u, "Safe Desk");
    const setup = (await call("POST", "/v1/user/2fa/totp/setup", {}, u.h)).json();
    expect(setup.otpauth).toContain("otpauth://totp/");
    expect((await call("POST", "/v1/user/2fa/totp/enable", { code: "000000" }, u.h)).statusCode).toBe(400);
    const enable = await call("POST", "/v1/user/2fa/totp/enable", { code: totpAt(setup.secret, Math.floor(Date.now() / 30_000)) }, u.h);
    expect(enable.statusCode).toBe(200);
    const recovery = enable.json().recoveryCodes as string[];
    expect(recovery).toHaveLength(8);
    const stored = await pool.query("SELECT code_hash FROM recovery_codes");
    expect(stored.rows.some((r) => recovery.includes(r.code_hash))).toBe(false); // hashed at rest
    const enc = await pool.query("SELECT totp_secret_enc FROM users WHERE email = $1", [u.email]);
    expect(enc.rows[0].totp_secret_enc).not.toContain(setup.secret); // encrypted at rest

    // password alone no longer gives a session
    const first = await login(u);
    expect(first.json().twoFactor).toBe(true);
    expect(first.headers["set-cookie"]).toBeUndefined();
    const challenge = first.json().challenge as string;
    expect((await call("POST", "/v1/auth/2fa", { challenge, method: "totp", code: "123456" })).statusCode).toBe(401);
    // recovery code works once
    const rc = await call("POST", "/v1/auth/2fa", { challenge, method: "recovery", code: recovery[0] });
    expect(rc.statusCode).toBe(200);
    expect(cookieOf(rc)).toBeTruthy();
    const second = (await login(u)).json().challenge as string;
    expect((await call("POST", "/v1/auth/2fa", { challenge: second, method: "recovery", code: recovery[0] })).statusCode).toBe(401);
    // an authenticator code is accepted once per time step
    const step = Math.floor(Date.now() / 30_000);
    const good = totpAt(setup.secret, step);
    const third = (await login(u)).json().challenge as string;
    const okTotp = await call("POST", "/v1/auth/2fa", { challenge: third, method: "totp", code: good });
    if (okTotp.statusCode === 200) {
      const fourth = (await login(u)).json().challenge as string;
      expect((await call("POST", "/v1/auth/2fa", { challenge: fourth, method: "totp", code: good })).statusCode).toBe(401); // replayed code
    }

    // emailed codes need the password to turn on
    expect((await call("POST", "/v1/user/2fa/email", { enabled: true, password: "wrong wrong" }, u.h)).statusCode).toBe(403);
    expect((await call("POST", "/v1/user/2fa/email", { enabled: true, password: PASSWORD }, u.h)).statusCode).toBe(200);
    const ch = (await login(u)).json().challenge as string;
    expect((await call("POST", "/v1/auth/2fa/email", { challenge: ch })).statusCode).toBe(200);
    const code = /code is (\d{6})/u.exec(await mailTo(u.email))![1]!;
    const viaMail = await call("POST", "/v1/auth/2fa", { challenge: ch, method: "email", code });
    expect(viaMail.statusCode).toBe(200);
    expect((await call("POST", "/v1/auth/2fa", { challenge: ch, method: "email", code })).statusCode).toBe(401); // challenge and code are spent

    // turning authenticator 2FA off needs the password
    expect((await call("POST", "/v1/user/2fa/totp/disable", { password: "nope nope" }, u.h)).statusCode).toBe(403);
    expect((await call("POST", "/v1/user/2fa/totp/disable", { password: PASSWORD }, u.h)).statusCode).toBe(200);
  });

  it("emailed codes cannot be turned on before the email is verified", async () => {
    const u = await signup();
    const r = await call("POST", "/v1/user/2fa/email", { enabled: true, password: PASSWORD }, u.h);
    expect(r.json().error.code).toBe("EMAIL_NOT_VERIFIED");
  });
});

describe("password recovery and change", () => {
  it("gives the same answer for unknown emails, resets once and signs out everywhere", async () => {
    const u = await signup();
    const known = await call("POST", "/v1/auth/forgot", { email: u.email });
    const unknown = await call("POST", "/v1/auth/forgot", { email: "ghost@example.com" });
    expect(known.json()).toEqual(unknown.json());
    expect(await mailTo("ghost@example.com")).toBe("");
    const t = await tokenFromMail(u.email);
    expect((await call("POST", "/v1/auth/reset", { token: t, password: "a brand new password" })).statusCode).toBe(200);
    expect((await call("POST", "/v1/auth/reset", { token: t, password: "another new password" })).statusCode).toBe(400); // single use
    expect((await call("GET", "/v1/user", undefined, u.h)).statusCode).toBe(401); // old session gone
    expect((await login(u)).statusCode).toBe(401);
    expect((await call("POST", "/v1/auth/login", { email: u.email, password: "a brand new password" })).statusCode).toBe(200);
  });

  it("changing the password needs the current one and ends other sessions", async () => {
    const u = await signup();
    const other = cookieOf(await login(u))!;
    expect((await call("POST", "/v1/user/password", { current: "wrong wrong", next: "yet another password" }, u.h)).statusCode).toBe(403);
    expect((await call("POST", "/v1/user/password", { current: PASSWORD, next: "yet another password" }, u.h)).statusCode).toBe(200);
    expect((await call("GET", "/v1/user", undefined, u.h)).statusCode).toBe(200); // this session stays
    expect((await call("GET", "/v1/user", undefined, { cookie: other })).statusCode).toBe(401);
  });
});

describe("sessions", () => {
  it("lists sessions and revokes one", async () => {
    const u = await signup();
    const other = cookieOf(await login(u))!;
    const sec = (await call("GET", "/v1/user/security", undefined, u.h)).json();
    expect(sec.sessions.length).toBeGreaterThanOrEqual(2);
    expect(sec.sessions.filter((s: { current: boolean }) => s.current)).toHaveLength(1);
    const target = (await pool.query<{ id: string }>("SELECT s.id FROM user_sessions s WHERE s.token_hash = $1", [app.identity.d.secrets.hash(other.split("=")[1]!)])).rows[0]!.id;
    expect((await call("DELETE", `/v1/user/sessions/${target}`, undefined, u.h)).statusCode).toBe(200);
    expect((await call("GET", "/v1/user", undefined, { cookie: other })).statusCode).toBe(401);
  });
});

describe("simulated billing never touches the ledger or the log", () => {
  it("changes plans with a card, issues invoices, enforces limits and leaves the log unchanged", async () => {
    const u = await signup();
    await verify(u);
    await onboard(u, "Billing Desk");
    const before = {
      commands: (await pool.query("SELECT count(*)::int AS n FROM commands")).rows[0].n,
      tx: (await pool.query("SELECT count(*)::int AS n FROM ledger_transactions")).rows[0].n,
      entries: (await pool.query("SELECT count(*)::int AS n FROM ledger_entries")).rows[0].n,
      seq: app.writer.exchange.seq,
      hash: app.writer.exchange.stateHash(),
    };
    expect((await call("POST", "/v1/user/billing/plan", { plan: "trader" }, u.h)).statusCode).toBe(402); // needs a card
    expect((await call("POST", "/v1/user/billing/cards", { number: "4242 4242 4242 4241", expMonth: 12, expYear: 2040 }, u.h)).statusCode).toBe(400); // Luhn
    const add = await call("POST", "/v1/user/billing/cards", { number: "4242 4242 4242 4242", expMonth: 12, expYear: 2040 }, u.h);
    expect(add.statusCode).toBe(201);
    expect(add.json().cards[0]).toMatchObject({ brand: "Visa", last4: "4242" });
    const cardRows = await pool.query("SELECT * FROM payment_cards");
    expect(JSON.stringify(cardRows.rows)).not.toContain("4242424242424242");
    const up = await call("POST", "/v1/user/billing/plan", { plan: "trader" }, u.h);
    expect(up.json()).toMatchObject({ plan: "trader", simulated: true });
    expect(up.json().invoices[0]).toMatchObject({ plan: "trader", amountCents: 900, status: "paid (simulated)" });
    // plan limits are usage limits: Trader allows 5 keys
    for (let i = 0; i < 2; i++) expect((await call("POST", "/v1/user/api-keys", { name: `k${i}` }, u.h)).statusCode).toBe(201);
    expect((await call("POST", "/v1/user/billing/plan", { plan: "free" }, u.h)).statusCode).toBe(409); // 2 keys exceed Free
    const cancel = await call("POST", "/v1/user/billing/cancel", {}, u.h);
    expect(cancel.json().cancelAtPeriodEnd).toBe(true);
    expect((await call("POST", "/v1/user/billing/resume", {}, u.h)).json().cancelAtPeriodEnd).toBe(false);
    // a cancelled plan drops to Free once the period ends
    await call("POST", "/v1/user/billing/cancel", {}, u.h);
    await pool.query("UPDATE subscriptions SET period_end = now() - interval '1 minute' WHERE user_id = (SELECT id FROM users WHERE email = $1)", [u.email]);
    expect((await call("GET", "/v1/user/billing", undefined, u.h)).json().plan).toBe("free");

    const after = {
      commands: (await pool.query("SELECT count(*)::int AS n FROM commands")).rows[0].n,
      tx: (await pool.query("SELECT count(*)::int AS n FROM ledger_transactions")).rows[0].n,
      entries: (await pool.query("SELECT count(*)::int AS n FROM ledger_entries")).rows[0].n,
      seq: app.writer.exchange.seq,
      hash: app.writer.exchange.stateHash(),
    };
    expect(after).toEqual(before);
  });

  it("the faucet respects the plan's usage limit for linked users", async () => {
    const u = await signup();
    await onboard(u, "Faucet Desk");
    const res: number[] = [];
    // Free allows 3 per day; each top-up tops up only while below the cap, so use a small holder
    for (let i = 0; i < 4; i++) res.push((await call("POST", "/v1/faucet", { asset: "SIM" }, u.h)).statusCode);
    expect(res.filter((s) => s === 429)).toHaveLength(res.length >= 4 ? 1 : 0);
  });
});

describe("support, notifications, profile", () => {
  it("opens, replies to, closes and reopens a thread; only the owner can see it", async () => {
    const u = await signup();
    const v = await signup();
    const t = await call("POST", "/v1/user/threads", { subject: "Question", body: "How do I replay?" }, u.h);
    expect(t.statusCode).toBe(201);
    const id = t.json().id;
    expect((await call("GET", `/v1/user/threads/${id}`, undefined, v.h)).statusCode).toBe(404);
    expect((await call("POST", `/v1/user/threads/${id}/messages`, { body: "thanks" }, u.h)).statusCode).toBe(201);
    expect((await call("GET", `/v1/user/threads/${id}`, undefined, u.h)).json().messages.length).toBeGreaterThanOrEqual(3);
    expect((await call("POST", `/v1/user/threads/${id}/close`, {}, u.h)).statusCode).toBe(200);
    expect((await call("POST", `/v1/user/threads/${id}/messages`, { body: "late" }, u.h)).statusCode).toBe(409);
    expect((await call("POST", `/v1/user/threads/${id}/reopen`, {}, u.h)).statusCode).toBe(200);
  });

  it("lists and marks notifications, updates the profile", async () => {
    const u = await signup();
    const list = (await call("GET", "/v1/user/notifications", undefined, u.h)).json().notifications;
    expect(list.length).toBeGreaterThan(0);
    expect(list.every((x: { read: boolean }) => !x.read)).toBe(true);
    await call("POST", "/v1/user/notifications/read-all", {}, u.h);
    expect((await call("GET", "/v1/user/notifications", undefined, u.h)).json().notifications.every((x: { read: boolean }) => x.read)).toBe(true);
    const p = await call("PATCH", "/v1/user/profile", { name: "New Name", theme: "light", language: "de" }, u.h);
    expect(p.json().user).toMatchObject({ name: "New Name", theme: "light", language: "de" });
  });

  it("starts a chosen paid plan from signup on a simulated card", async () => {
    const u = await signup({ plan: "desk" });
    const b = (await call("GET", "/v1/user/billing", undefined, u.h)).json();
    expect(b.plan).toBe("desk");
    expect(b.cards).toHaveLength(1);
  });
});

describe("deactivation and deletion", () => {
  it("deactivation needs the password, signs out everywhere, stops keys, keeps data and offers reactivation", async () => {
    const u = await signup();
    await verify(u);
    await onboard(u, "Pause Desk");
    const key = (await call("POST", "/v1/user/api-keys", { name: "k" }, u.h)).json().apiKey as string;
    const bearer = { authorization: `Bearer ${key}` };
    expect((await call("POST", "/v1/user/deactivate", { password: "wrong wrong" }, u.h)).statusCode).toBe(403);
    expect((await call("POST", "/v1/user/deactivate", { password: PASSWORD }, u.h)).statusCode).toBe(200);
    expect((await call("GET", "/v1/user", undefined, u.h)).statusCode).toBe(401);
    expect((await app.fastify.inject({ method: "GET", url: "/v1/me", headers: bearer })).statusCode).toBe(401);
    const blocked = await login(u);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().deactivated).toBe(true);
    expect((await call("POST", "/v1/auth/login", { email: u.email, password: "wrong wrong" })).statusCode).toBe(401); // no hint without the password
    const back = await login(u, { reactivate: true });
    expect(back.statusCode).toBe(200);
    expect((await app.fastify.inject({ method: "GET", url: "/v1/me", headers: bearer })).statusCode).toBe(200);
    expect((await call("GET", "/v1/user", undefined, { cookie: cookieOf(back)! })).json().user.accountId).toMatch(/^acc_/u);
  });

  it("deletion needs the password, removes the user and keys, and leaves the replayable log intact", async () => {
    const u = await signup();
    await verify(u);
    await onboard(u, "Gone Desk");
    const key = (await call("POST", "/v1/user/api-keys", { name: "k" }, u.h)).json().apiKey as string;
    const accountId = (await call("GET", "/v1/user", undefined, u.h)).json().user.accountId as string;
    const cmds = (await pool.query("SELECT count(*)::int AS n FROM commands")).rows[0].n;
    expect((await call("DELETE", "/v1/user", { password: "wrong wrong" }, u.h)).statusCode).toBe(403);
    expect((await call("DELETE", "/v1/user", { password: PASSWORD }, u.h)).statusCode).toBe(200);
    expect((await pool.query("SELECT 1 FROM users WHERE email = $1", [u.email])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM user_api_keys WHERE account_id = $1", [accountId])).rowCount).toBe(0);
    expect((await app.fastify.inject({ method: "GET", url: "/v1/me", headers: { authorization: `Bearer ${key}` } })).statusCode).toBe(401);
    expect((await login(u)).statusCode).toBe(401);
    expect((await pool.query("SELECT count(*)::int AS n FROM commands")).rows[0].n).toBe(cmds); // the log is append-only
    const v = await app.fastify.inject({ method: "POST", url: "/v1/replay/verify" });
    expect(v.json().equal).toBe(true);
  });
});

describe("determinism is untouched", () => {
  it("replay verification still reproduces the live state hash after all of the above", async () => {
    const r = await app.fastify.inject({ method: "POST", url: "/v1/replay/verify" });
    expect(r.statusCode).toBe(200);
    expect(r.json().equal).toBe(true);
    expect(r.json().invariantViolations).toEqual(0);
  });

  it("records a verified replay on the signed-in user's checklist", async () => {
    const u = await signup();
    await onboard(u, "Replay Desk");
    const r = await call("POST", "/v1/replay/verify", {}, u.h);
    expect(r.statusCode).toBe(200);
    const items = (await call("GET", "/v1/user/checklist", undefined, u.h)).json().items;
    expect(items.find((c: { key: string }) => c.key === "replay").done).toBe(true);
  });
});

describe("rate limits", () => {
  it("limits login attempts per email and keeps answering generically", async () => {
    app.limiter.enabled = true;
    app.limiter.clear();
    try {
      const codes: number[] = [];
      for (let i = 0; i < 12; i++) codes.push((await call("POST", "/v1/auth/login", { email: "limit@example.com", password: "whatever pw" })).statusCode);
      expect(codes.slice(0, 10).every((c) => c === 401)).toBe(true);
      expect(codes.slice(10)).toEqual([429, 429]);
      const forgot: number[] = [];
      for (let i = 0; i < 7; i++) forgot.push((await call("POST", "/v1/auth/forgot", { email: "limit2@example.com" })).statusCode);
      expect(forgot.slice(0, 5).every((c) => c === 200)).toBe(true);
      expect(forgot[6]).toBe(429);
    } finally {
      app.limiter.enabled = false;
      app.limiter.clear();
    }
  });
});
