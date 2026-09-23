/**
 * Identity service: users, sessions, tokens, 2FA, API keys, billing (simulated), notifications, support.
 * Lives entirely outside the replayed event log. The only link to trading is users.account_id.
 */
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { KeyRing, hashKey, newApiKey, type Principal } from "../auth.js";
import { withTx } from "../db/pool.js";
import { cardBrand, hashPassword, luhn, newRecoveryCode, newTotpSecret, otpauthUrl, passwordProblem, randomCode, randomToken, safeStringEqual, Secrets, verifyPassword, verifyTotp, DUMMY_HASH } from "./crypto.js";
import { RateLimiter } from "./limiter.js";
import { PLANS, isPlanKey, type PlanKey } from "./plans.js";

export class FlowError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  email_verified_at: Date | null;
  status: "active" | "deactivated";
  organization: string;
  role: string;
  language: string;
  timezone: string;
  theme: string;
  default_market: string;
  notify_orders: boolean;
  notify_product: boolean;
  workspace_name: string;
  region: string;
  environment: string;
  account_id: string | null;
  onboarding_step: number;
  onboarded_at: Date | null;
  totp_secret_enc: string | null;
  totp_enabled: boolean;
  totp_last_step: string;
  email_otp_enabled: boolean;
  created_at: Date;
}

export interface Mailer {
  send(to: string, subject: string, body: string): Promise<void>;
}

export interface IdentityDeps {
  pool: pg.Pool;
  secrets: Secrets;
  limiter: RateLimiter;
  keys: KeyRing;
  mailer: Mailer;
  /** Creates the simulated trading account (a logged command) and returns its id. Provided by the app. */
  createTradingAccount(name: string): Promise<{ accountId: string }>;
}

const DAY = 86_400_000;
const SESSION_TTL = 30 * DAY;
const newId = (prefix: string): string => `${prefix}_${randomBytes(9).toString("base64url").replace(/[^A-Za-z0-9]/gu, "x")}`;
const normEmail = (e: string): string => e.trim().toLowerCase();

export class Identity {
  constructor(readonly d: IdentityDeps) {}

  // ------------------------------------------------------------ helpers

  limit(key: string, max: number, windowMs: number): void {
    if (!this.d.limiter.allow(key, max, windowMs)) throw new FlowError(429, "RATE_LIMITED", "Too many attempts. Try again later.");
  }

  async activity(userId: string, kind: string, detail = "", ip?: string): Promise<void> {
    await this.d.pool.query("INSERT INTO activity_events (user_id, kind, detail, ip) VALUES ($1,$2,$3,$4)", [userId, kind, detail, ip ?? null]);
  }
  async notify(userId: string, title: string, body = ""): Promise<void> {
    await this.d.pool.query("INSERT INTO notifications (user_id, title, body) VALUES ($1,$2,$3)", [userId, title, body]);
  }

  async userById(id: string): Promise<UserRow | null> {
    const r = await this.d.pool.query<UserRow>("SELECT * FROM users WHERE id = $1", [id]);
    return r.rows[0] ?? null;
  }
  async userByEmail(email: string): Promise<UserRow | null> {
    const r = await this.d.pool.query<UserRow>("SELECT * FROM users WHERE lower(email) = $1", [normEmail(email)]);
    return r.rows[0] ?? null;
  }

  // ------------------------------------------------------------ sessions

  async createSession(userId: string, ip: string, ua: string): Promise<{ token: string; maxAge: number }> {
    const token = randomToken();
    await this.d.pool.query("INSERT INTO user_sessions (id, user_id, token_hash, ip, user_agent, expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [
      newId("ses"),
      userId,
      this.d.secrets.hash(token),
      ip,
      ua.slice(0, 200),
      new Date(Date.now() + SESSION_TTL),
    ]);
    return { token, maxAge: SESSION_TTL / 1000 };
  }

  /** Resolve a session token to its (active) user and session id. */
  async resolveSession(token: string | undefined): Promise<{ user: UserRow; sessionId: string } | null> {
    if (!token || token.length > 100) return null;
    const r = await this.d.pool.query<UserRow & { session_id: string; last_seen: Date }>(
      `SELECT u.*, s.id AS session_id, s.last_seen FROM user_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.status = 'active'`,
      [this.d.secrets.hash(token)],
    );
    const row = r.rows[0];
    if (!row) return null;
    if (Date.now() - row.last_seen.getTime() > 60_000) void this.d.pool.query("UPDATE user_sessions SET last_seen = now() WHERE id = $1", [row.session_id]).catch(() => undefined);
    return { user: row, sessionId: row.session_id };
  }

  async revokeSession(userId: string, sessionId: string): Promise<boolean> {
    const r = await this.d.pool.query("UPDATE user_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL", [sessionId, userId]);
    return (r.rowCount ?? 0) > 0;
  }
  async revokeAllSessions(userId: string, exceptId?: string): Promise<void> {
    await this.d.pool.query("UPDATE user_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR id <> $2)", [userId, exceptId ?? null]);
  }
  async sessions(userId: string, currentId: string) {
    const r = await this.d.pool.query<{ id: string; ip: string | null; user_agent: string | null; created_at: Date; last_seen: Date }>(
      "SELECT id, ip, user_agent, created_at, last_seen FROM user_sessions WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_seen DESC",
      [userId],
    );
    return r.rows.map((s) => ({ id: s.id, ip: s.ip, userAgent: s.user_agent, createdAt: s.created_at, lastSeen: s.last_seen, current: s.id === currentId }));
  }

  // ------------------------------------------------------------ tokens

  private async issueToken(userId: string, kind: string, ttlMs: number, token = randomToken(), meta: object = {}): Promise<string> {
    await this.d.pool.query("UPDATE auth_tokens SET used_at = now() WHERE user_id = $1 AND kind = $2 AND used_at IS NULL AND kind IN ('verify_email','reset_password','email_otp')", [userId, kind]);
    await this.d.pool.query("INSERT INTO auth_tokens (user_id, kind, token_hash, meta, expires_at) VALUES ($1,$2,$3,$4,$5)", [userId, kind, this.d.secrets.hash(token), JSON.stringify(meta), new Date(Date.now() + ttlMs)]);
    return token;
  }
  private async consumeToken(kind: string, token: string): Promise<{ id: string; userId: string; meta: Record<string, unknown> } | null> {
    const r = await this.d.pool.query<{ id: string; user_id: string; meta: Record<string, unknown> }>(
      "UPDATE auth_tokens SET used_at = now() WHERE kind = $1 AND token_hash = $2 AND used_at IS NULL AND expires_at > now() RETURNING id::text, user_id, meta",
      [kind, this.d.secrets.hash(token)],
    );
    const row = r.rows[0];
    return row ? { id: row.id, userId: row.user_id, meta: row.meta } : null;
  }

  // ------------------------------------------------------------ signup, verification

  async signup(input: { email: string; password: string; name: string; plan?: string }, ip: string, ua: string, baseUrl: string) {
    this.limit(`signup:${ip}`, 10, 3_600_000);
    const email = normEmail(input.email);
    const problem = passwordProblem(input.password);
    if (problem) throw new FlowError(400, "WEAK_PASSWORD", problem);
    if (await this.userByEmail(email)) throw new FlowError(409, "EMAIL_TAKEN", "An account with that email already exists. Log in instead.");
    const id = newId("usr");
    const plan: PlanKey = isPlanKey(input.plan) ? input.plan : "free";
    const hash = await hashPassword(input.password);
    try {
      await withTx(this.d.pool, async (c) => {
        await c.query("INSERT INTO users (id, email, name, password_hash) VALUES ($1,$2,$3,$4)", [id, email, input.name, hash]);
        await c.query("INSERT INTO subscriptions (user_id, plan) VALUES ($1, 'free')", [id]);
      });
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new FlowError(409, "EMAIL_TAKEN", "An account with that email already exists. Log in instead.");
      throw e;
    }
    if (plan !== "free") {
      // A paid plan chosen on Pricing starts on a simulated card; nothing is charged.
      await this.addCard(id, { number: "4242424242424242", expMonth: 12, expYear: new Date().getFullYear() + 3 });
      await this.changePlan(id, plan);
    }
    await this.sendVerification(id, email, baseUrl);
    await this.notify(id, "Welcome to Counterpoint", "This is a simulation: balances, orders and billing here are not real.");
    await this.activity(id, "signup", `plan ${plan}`, ip);
    const session = await this.createSession(id, ip, ua);
    return { userId: id, session };
  }

  async sendVerification(userId: string, email: string, baseUrl: string): Promise<void> {
    const token = await this.issueToken(userId, "verify_email", DAY);
    await this.d.mailer.send(email, "Verify your email", `Open this link to verify your email (valid 24 hours):\n${baseUrl}/verify-email?token=${token}\n\nCounterpoint is a simulator. No real funds are involved.`);
  }
  async resendVerification(user: UserRow, baseUrl: string): Promise<void> {
    if (user.email_verified_at) throw new FlowError(409, "ALREADY_VERIFIED", "Your email is already verified.");
    this.limit(`resend:${user.id}`, 5, 3_600_000);
    await this.sendVerification(user.id, user.email, baseUrl);
  }
  async verifyEmail(token: string): Promise<void> {
    const t = await this.consumeToken("verify_email", token);
    if (!t) throw new FlowError(400, "INVALID_TOKEN", "This verification link is invalid or has expired.");
    await this.d.pool.query("UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1", [t.userId]);
    await this.activity(t.userId, "email_verified");
    await this.notify(t.userId, "Email verified", "You can now create API keys.");
  }
  requireVerified(user: UserRow): void {
    if (!user.email_verified_at) throw new FlowError(403, "EMAIL_NOT_VERIFIED", "Verify your email first.");
  }

  // ------------------------------------------------------------ login and 2FA

  async login(input: { email: string; password: string; reactivate?: boolean }, ip: string, ua: string) {
    const email = normEmail(input.email);
    this.limit(`login-ip:${ip}`, 30, 600_000);
    this.limit(`login-email:${email}`, 10, 600_000);
    const user = await this.userByEmail(email);
    const ok = await verifyPassword(input.password, user?.password_hash ?? DUMMY_HASH);
    if (!user || !ok) throw new FlowError(401, "INVALID_CREDENTIALS", "Email or password is incorrect.");
    if (user.status === "deactivated" && !input.reactivate) throw new FlowError(403, "DEACTIVATED", "This account is deactivated.", { deactivated: true });
    if (user.totp_enabled || user.email_otp_enabled) {
      const challenge = await this.issueToken(user.id, "login_challenge", 5 * 60_000, randomToken(), { reactivate: user.status === "deactivated" });
      return { twoFactor: true as const, challenge, methods: { totp: user.totp_enabled, email: user.email_otp_enabled && !!user.email_verified_at, recovery: user.totp_enabled } };
    }
    return { twoFactor: false as const, ...(await this.finishLogin(user, ip, ua)) };
  }

  private async finishLogin(user: UserRow, ip: string, ua: string, reactivate = user.status === "deactivated") {
    if (reactivate && user.status === "deactivated") await this.setActive(user.id, true);
    const session = await this.createSession(user.id, ip, ua);
    await this.activity(user.id, "login", "", ip);
    return { userId: user.id, session };
  }

  async sendLoginEmailCode(challenge: string): Promise<void> {
    const row = await this.peekChallenge(challenge);
    const user = await this.userById(row.userId);
    if (!user || !user.email_otp_enabled || !user.email_verified_at) throw new FlowError(400, "METHOD_UNAVAILABLE", "Emailed codes are not turned on for this account.");
    this.limit(`otp-send:${user.id}`, 5, 3_600_000);
    const code = randomCode();
    await this.issueToken(user.id, "email_otp", 10 * 60_000, code, {});
    await this.d.mailer.send(user.email, "Your login code", `Your Counterpoint login code is ${code}. It expires in 10 minutes.`);
  }

  private async peekChallenge(challenge: string): Promise<{ id: string; userId: string; meta: Record<string, unknown> }> {
    const r = await this.d.pool.query<{ id: string; user_id: string; meta: Record<string, unknown> }>(
      "SELECT id::text, user_id, meta FROM auth_tokens WHERE kind = 'login_challenge' AND token_hash = $1 AND used_at IS NULL AND expires_at > now()",
      [this.d.secrets.hash(challenge)],
    );
    const row = r.rows[0];
    if (!row) throw new FlowError(401, "INVALID_CHALLENGE", "This login attempt expired. Log in again.");
    return { id: row.id, userId: row.user_id, meta: row.meta };
  }

  async verifySecondFactor(input: { challenge: string; code: string; method: "totp" | "email" | "recovery" }, ip: string, ua: string) {
    const ch = await this.peekChallenge(input.challenge);
    this.limit(`2fa:${ch.userId}`, 5, 600_000);
    const user = await this.userById(ch.userId);
    if (!user) throw new FlowError(401, "INVALID_CHALLENGE", "This login attempt expired. Log in again.");
    const ok = await this.checkFactor(user, input.method, input.code);
    if (!ok) throw new FlowError(401, "INVALID_CODE", "That code is not valid.");
    await this.d.pool.query("UPDATE auth_tokens SET used_at = now() WHERE id = $1", [ch.id]);
    return this.finishLogin(user, ip, ua, ch.meta.reactivate === true);
  }

  /** Check an authenticator, emailed or recovery code. Single use for emailed and recovery codes and for TOTP steps. */
  private async checkFactor(user: UserRow, method: "totp" | "email" | "recovery", code: string): Promise<boolean> {
    const c = code.trim();
    if (method === "totp") {
      if (!user.totp_enabled || !user.totp_secret_enc) return false;
      const step = verifyTotp(this.d.secrets.decrypt(user.totp_secret_enc), c);
      if (step === null || step <= Number(user.totp_last_step)) return false;
      const r = await this.d.pool.query("UPDATE users SET totp_last_step = $2 WHERE id = $1 AND totp_last_step < $2", [user.id, step]);
      return (r.rowCount ?? 0) > 0;
    }
    if (method === "email") {
      if (!user.email_otp_enabled) return false;
      const r = await this.d.pool.query<{ id: string; token_hash: string }>(
        "SELECT id::text, token_hash FROM auth_tokens WHERE user_id = $1 AND kind = 'email_otp' AND used_at IS NULL AND expires_at > now() ORDER BY id DESC LIMIT 1",
        [user.id],
      );
      const row = r.rows[0];
      if (!row || !safeStringEqual(row.token_hash, this.d.secrets.hash(c))) return false;
      await this.d.pool.query("UPDATE auth_tokens SET used_at = now() WHERE id = $1", [row.id]);
      return true;
    }
    if (!user.totp_enabled) return false;
    const r = await this.d.pool.query("UPDATE recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL", [user.id, this.d.secrets.hash(c.toLowerCase())]);
    return (r.rowCount ?? 0) > 0;
  }

  // ------------------------------------------------------------ password recovery

  async forgotPassword(email: string, ip: string, baseUrl: string): Promise<void> {
    this.limit(`forgot-ip:${ip}`, 10, 3_600_000);
    this.limit(`forgot-email:${normEmail(email)}`, 5, 3_600_000);
    const user = await this.userByEmail(email);
    if (!user) return; // same response either way
    const token = await this.issueToken(user.id, "reset_password", 3_600_000);
    await this.d.mailer.send(user.email, "Reset your password", `Open this link to choose a new password (valid 1 hour):\n${baseUrl}/reset-password?token=${token}\n\nIf you did not ask for this, ignore this email.`);
  }
  async resetPassword(token: string, password: string, ip: string): Promise<void> {
    this.limit(`reset:${ip}`, 10, 3_600_000);
    const problem = passwordProblem(password);
    if (problem) throw new FlowError(400, "WEAK_PASSWORD", problem);
    const t = await this.consumeToken("reset_password", token);
    if (!t) throw new FlowError(400, "INVALID_TOKEN", "This reset link is invalid or has expired.");
    await this.d.pool.query("UPDATE users SET password_hash = $2 WHERE id = $1", [t.userId, await hashPassword(password)]);
    await this.revokeAllSessions(t.userId);
    await this.activity(t.userId, "password_reset", "", ip);
  }

  /** Re-enter the password before a destructive or sensitive action. */
  async confirmPassword(user: UserRow, password: string | undefined): Promise<void> {
    this.limit(`confirm:${user.id}`, 10, 600_000);
    if (!password || !(await verifyPassword(password, user.password_hash))) throw new FlowError(403, "PASSWORD_REQUIRED", "Enter your current password to confirm.");
  }

  async changePassword(user: UserRow, current: string, next: string, sessionId: string): Promise<void> {
    await this.confirmPassword(user, current);
    const problem = passwordProblem(next);
    if (problem) throw new FlowError(400, "WEAK_PASSWORD", problem);
    await this.d.pool.query("UPDATE users SET password_hash = $2 WHERE id = $1", [user.id, await hashPassword(next)]);
    await this.revokeAllSessions(user.id, sessionId);
    await this.activity(user.id, "password_changed");
    await this.notify(user.id, "Password changed", "Other sessions were signed out.");
  }

  // ------------------------------------------------------------ two-factor setup

  async totpSetup(user: UserRow) {
    if (user.totp_enabled) throw new FlowError(409, "ALREADY_ENABLED", "Authenticator 2FA is already on.");
    const secret = newTotpSecret();
    await this.d.pool.query("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [user.id, this.d.secrets.encrypt(secret)]);
    return { secret, otpauth: otpauthUrl(secret, user.email) };
  }
  async totpEnable(user: UserRow, code: string): Promise<string[]> {
    this.limit(`2fa-setup:${user.id}`, 10, 600_000);
    if (user.totp_enabled || !user.totp_secret_enc) throw new FlowError(409, "NOT_SETTING_UP", "Start the authenticator setup first.");
    const step = verifyTotp(this.d.secrets.decrypt(user.totp_secret_enc), code.trim());
    if (step === null) throw new FlowError(400, "INVALID_CODE", "That code is not valid.");
    await this.d.pool.query("UPDATE users SET totp_enabled = true, totp_last_step = $2 WHERE id = $1", [user.id, step]);
    await this.activity(user.id, "2fa_enabled", "authenticator");
    return this.regenerateRecovery(user.id);
  }
  async totpDisable(user: UserRow, password: string): Promise<void> {
    await this.confirmPassword(user, password);
    await this.d.pool.query("UPDATE users SET totp_enabled = false, totp_secret_enc = NULL WHERE id = $1", [user.id]);
    await this.d.pool.query("DELETE FROM recovery_codes WHERE user_id = $1", [user.id]);
    await this.activity(user.id, "2fa_disabled", "authenticator");
  }
  async setEmailOtp(user: UserRow, enabled: boolean, password: string): Promise<void> {
    await this.confirmPassword(user, password);
    if (enabled) this.requireVerified(user);
    await this.d.pool.query("UPDATE users SET email_otp_enabled = $2 WHERE id = $1", [user.id, enabled]);
    await this.activity(user.id, enabled ? "2fa_enabled" : "2fa_disabled", "emailed code");
  }
  async regenerateRecovery(userId: string): Promise<string[]> {
    const codes = Array.from({ length: 8 }, () => newRecoveryCode());
    await withTx(this.d.pool, async (c) => {
      await c.query("DELETE FROM recovery_codes WHERE user_id = $1", [userId]);
      for (const code of codes) await c.query("INSERT INTO recovery_codes (user_id, code_hash) VALUES ($1,$2)", [userId, this.d.secrets.hash(code)]);
    });
    return codes;
  }
  async recoveryRemaining(userId: string): Promise<number> {
    const r = await this.d.pool.query<{ n: string }>("SELECT count(*)::text AS n FROM recovery_codes WHERE user_id = $1 AND used_at IS NULL", [userId]);
    return Number(r.rows[0]?.n ?? 0);
  }

  // ------------------------------------------------------------ profile and onboarding

  async updateProfile(userId: string, p: Partial<{ name: string; organization: string; role: string; language: string; timezone: string; theme: string; defaultMarket: string; notifyOrders: boolean; notifyProduct: boolean }>): Promise<void> {
    const map: Record<string, unknown> = {
      name: p.name,
      organization: p.organization,
      role: p.role,
      language: p.language,
      timezone: p.timezone,
      theme: p.theme,
      default_market: p.defaultMarket,
      notify_orders: p.notifyOrders,
      notify_product: p.notifyProduct,
    };
    const cols = Object.entries(map).filter(([, v]) => v !== undefined);
    if (!cols.length) return;
    await this.d.pool.query(`UPDATE users SET ${cols.map(([k], i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`, [userId, ...cols.map(([, v]) => v)]);
  }

  /** Step 3 creates the simulated trading account (a logged command with starting funds), once. */
  async configureWorkspace(user: UserRow, w: { workspaceName: string; region: string; environment: string }): Promise<string> {
    let accountId = user.account_id;
    if (!accountId) {
      const created = await this.d.createTradingAccount(w.workspaceName);
      accountId = created.accountId;
    }
    await this.d.pool.query("UPDATE users SET workspace_name = $2, region = $3, environment = $4, account_id = $5 WHERE id = $1", [user.id, w.workspaceName, w.region, w.environment, accountId]);
    // Keys created earlier cannot exist without an account, but make sure the ring knows this user's keys.
    await this.loadUserKeys(user.id);
    return accountId;
  }

  async setOnboardingStep(userId: string, step: number): Promise<void> {
    await this.d.pool.query("UPDATE users SET onboarding_step = GREATEST(onboarding_step, $2) WHERE id = $1", [userId, step]);
  }
  async finishOnboarding(user: UserRow): Promise<void> {
    if (!user.account_id) throw new FlowError(409, "STEP_INCOMPLETE", "Finish the initial configuration step first.");
    await this.d.pool.query("UPDATE users SET onboarded_at = COALESCE(onboarded_at, now()), onboarding_step = 4 WHERE id = $1", [user.id]);
    await this.activity(user.id, "onboarding_done");
  }

  // ------------------------------------------------------------ API keys (linked to the trading account)

  principalFor(user: UserRow, accountName: string): Principal {
    return { accountId: user.account_id!, name: accountName, kind: "human", userId: user.id };
  }

  async loadUserKeys(userId?: string): Promise<void> {
    const r = await this.d.pool.query<{ key_hash: string; user_id: string; account_id: string; name: string }>(
      `SELECT k.key_hash, k.user_id, k.account_id, a.name FROM user_api_keys k
         JOIN users u ON u.id = k.user_id AND u.status = 'active' JOIN accounts a ON a.id = k.account_id
        WHERE k.revoked_at IS NULL AND ($1::text IS NULL OR k.user_id = $1)`,
      [userId ?? null],
    );
    for (const k of r.rows) this.d.keys.add(k.key_hash, { accountId: k.account_id, name: k.name, kind: "human", userId: k.user_id });
  }

  async plan(userId: string): Promise<{ plan: PlanKey; periodEnd: Date; cancelAtPeriodEnd: boolean; periodStart: Date }> {
    const r = await this.d.pool.query<{ plan: PlanKey; period_start: Date; period_end: Date; cancel_at_period_end: boolean }>("SELECT * FROM subscriptions WHERE user_id = $1", [userId]);
    let s = r.rows[0];
    if (!s) {
      await this.d.pool.query("INSERT INTO subscriptions (user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
      s = (await this.d.pool.query("SELECT * FROM subscriptions WHERE user_id = $1", [userId])).rows[0];
    }
    if (s!.cancel_at_period_end && s!.period_end.getTime() <= Date.now()) {
      await this.d.pool.query("UPDATE subscriptions SET plan = 'free', cancel_at_period_end = false, period_start = now(), period_end = now() + interval '30 days' WHERE user_id = $1", [userId]);
      s = (await this.d.pool.query("SELECT * FROM subscriptions WHERE user_id = $1", [userId])).rows[0];
    }
    return { plan: s!.plan, periodEnd: s!.period_end, periodStart: s!.period_start, cancelAtPeriodEnd: s!.cancel_at_period_end };
  }

  async usage(userId: string) {
    const sub = await this.plan(userId);
    const limits = PLANS[sub.plan];
    const keys = await this.d.pool.query<{ n: string }>("SELECT count(*)::text AS n FROM user_api_keys WHERE user_id = $1 AND revoked_at IS NULL", [userId]);
    const faucet = await this.d.pool.query<{ n: string }>("SELECT count(*)::text AS n FROM usage_events WHERE user_id = $1 AND kind = 'faucet' AND created_at > now() - interval '1 day'", [userId]);
    const threads = await this.d.pool.query<{ n: string }>("SELECT count(*)::text AS n FROM support_threads WHERE user_id = $1 AND status = 'open'", [userId]);
    return {
      plan: sub.plan,
      meters: [
        { key: "apiKeys", label: "API keys", used: Number(keys.rows[0]!.n), limit: limits.apiKeys },
        { key: "faucet", label: "Faucet top-ups (24 h)", used: Number(faucet.rows[0]!.n), limit: limits.faucetPerDay },
        { key: "support", label: "Open support threads", used: Number(threads.rows[0]!.n), limit: limits.supportThreads },
      ],
    };
  }

  /** Called before a faucet top-up by a user-linked principal. Records the use. */
  async consumeFaucet(userId: string): Promise<void> {
    const u = await this.usage(userId);
    const m = u.meters.find((x) => x.key === "faucet")!;
    if (m.used >= m.limit) throw new FlowError(429, "PLAN_LIMIT", `Your ${PLANS[u.plan].name} plan allows ${m.limit} faucet top-ups per 24 hours.`);
    await this.d.pool.query("INSERT INTO usage_events (user_id, kind) VALUES ($1,'faucet')", [userId]);
  }

  async createApiKey(user: UserRow, name: string): Promise<{ id: string; key: string }> {
    this.requireVerified(user);
    if (!user.account_id) throw new FlowError(409, "NO_TRADING_ACCOUNT", "Finish onboarding step 3 first: the key belongs to your trading account.");
    const u = await this.usage(user.id);
    const m = u.meters.find((x) => x.key === "apiKeys")!;
    if (m.used >= m.limit) throw new FlowError(402, "PLAN_LIMIT", `Your ${PLANS[u.plan].name} plan allows ${m.limit} API key${m.limit === 1 ? "" : "s"}. Revoke one or change plan.`);
    const key = newApiKey();
    const id = newId("key");
    const acct = await this.d.pool.query<{ name: string }>("SELECT name FROM accounts WHERE id = $1", [user.account_id]);
    await this.d.pool.query("INSERT INTO user_api_keys (id, user_id, account_id, name, key_hash, prefix) VALUES ($1,$2,$3,$4,$5,$6)", [id, user.id, user.account_id, name, hashKey(key), key.slice(0, 12)]);
    this.d.keys.add(hashKey(key), { accountId: user.account_id, name: acct.rows[0]?.name ?? "account", kind: "human", userId: user.id });
    await this.activity(user.id, "key_created", name);
    await this.notify(user.id, "API key created", `Key "${name}" can trade on your simulated account.`);
    return { id, key };
  }
  async listApiKeys(userId: string) {
    const r = await this.d.pool.query<{ id: string; name: string; prefix: string; created_at: Date; revoked_at: Date | null }>("SELECT id, name, prefix, created_at, revoked_at FROM user_api_keys WHERE user_id = $1 ORDER BY created_at DESC", [userId]);
    return r.rows.map((k) => ({ id: k.id, name: k.name, prefix: k.prefix, createdAt: k.created_at, revokedAt: k.revoked_at }));
  }
  async revokeApiKey(userId: string, id: string): Promise<boolean> {
    const r = await this.d.pool.query<{ key_hash: string }>("UPDATE user_api_keys SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING key_hash", [id, userId]);
    const row = r.rows[0];
    if (!row) return false;
    this.d.keys.remove(row.key_hash);
    await this.activity(userId, "key_revoked", id);
    return true;
  }

  // ------------------------------------------------------------ lifecycle

  async setActive(userId: string, active: boolean): Promise<void> {
    await this.d.pool.query("UPDATE users SET status = $2 WHERE id = $1", [userId, active ? "active" : "deactivated"]);
    if (active) await this.loadUserKeys(userId);
    else {
      const r = await this.d.pool.query<{ key_hash: string }>("SELECT key_hash FROM user_api_keys WHERE user_id = $1", [userId]);
      for (const k of r.rows) this.d.keys.remove(k.key_hash);
    }
    await this.activity(userId, active ? "reactivated" : "deactivated");
  }
  async deactivate(user: UserRow, password: string): Promise<void> {
    await this.confirmPassword(user, password);
    await this.revokeAllSessions(user.id);
    await this.setActive(user.id, false);
  }
  /**
   * Permanent. Removes the user, sessions, keys, billing and support rows. The simulated trading account
   * and its logged commands stay (the log is append-only and replayable); they are no longer linked to anyone.
   */
  async deleteUser(user: UserRow, password: string): Promise<void> {
    await this.confirmPassword(user, password);
    const keys = await this.d.pool.query<{ key_hash: string }>("SELECT key_hash FROM user_api_keys WHERE user_id = $1", [user.id]);
    for (const k of keys.rows) this.d.keys.remove(k.key_hash);
    await this.d.pool.query("DELETE FROM dev_emails WHERE lower(to_email) = $1", [user.email.toLowerCase()]);
    await this.d.pool.query("DELETE FROM users WHERE id = $1", [user.id]);
  }

  // ------------------------------------------------------------ billing (simulated)

  async addCard(userId: string, c: { number: string; expMonth: number; expYear: number }) {
    const num = c.number.replace(/[\s-]/gu, "");
    if (!luhn(num)) throw new FlowError(400, "INVALID_CARD", "That card number is not valid.");
    const now = new Date();
    if (c.expMonth < 1 || c.expMonth > 12 || c.expYear < now.getFullYear() || (c.expYear === now.getFullYear() && c.expMonth < now.getMonth() + 1)) throw new FlowError(400, "INVALID_CARD", "That card has expired.");
    const existing = await this.d.pool.query<{ n: string }>("SELECT count(*)::text AS n FROM payment_cards WHERE user_id = $1", [userId]);
    if (Number(existing.rows[0]!.n) >= 5) throw new FlowError(409, "TOO_MANY_CARDS", "At most 5 simulated cards.");
    const id = newId("card");
    // The number is checked and discarded. Only brand, last four and expiry are kept.
    await this.d.pool.query("INSERT INTO payment_cards (id, user_id, brand, last4, exp_month, exp_year, is_default) VALUES ($1,$2,$3,$4,$5,$6,$7)", [
      id,
      userId,
      cardBrand(num),
      num.slice(-4),
      c.expMonth,
      c.expYear,
      existing.rows[0]!.n === "0",
    ]);
    return id;
  }
  async removeCard(userId: string, id: string): Promise<boolean> {
    const sub = await this.plan(userId);
    const cards = await this.d.pool.query<{ id: string }>("SELECT id FROM payment_cards WHERE user_id = $1", [userId]);
    if (sub.plan !== "free" && cards.rows.length <= 1 && cards.rows[0]?.id === id) throw new FlowError(409, "CARD_IN_USE", "Switch to the Free plan before removing your only card.");
    const r = await this.d.pool.query("DELETE FROM payment_cards WHERE id = $1 AND user_id = $2", [id, userId]);
    if ((r.rowCount ?? 0) > 0) await this.d.pool.query("UPDATE payment_cards SET is_default = true WHERE id = (SELECT id FROM payment_cards WHERE user_id = $1 ORDER BY created_at LIMIT 1) AND NOT EXISTS (SELECT 1 FROM payment_cards WHERE user_id = $1 AND is_default)", [userId]);
    return (r.rowCount ?? 0) > 0;
  }
  async changePlan(userId: string, plan: PlanKey): Promise<void> {
    const cur = await this.plan(userId);
    const target = PLANS[plan];
    if (cur.plan === plan) {
      await this.d.pool.query("UPDATE subscriptions SET cancel_at_period_end = false WHERE user_id = $1", [userId]);
      return;
    }
    const u = await this.usage(userId);
    for (const m of u.meters) {
      const lim = m.key === "apiKeys" ? target.apiKeys : m.key === "support" ? target.supportThreads : null;
      if (lim !== null && m.used > lim) throw new FlowError(409, "OVER_LIMIT", `You use ${m.used} ${m.label.toLowerCase()}; ${target.name} allows ${lim}. Reduce usage first.`);
    }
    if (target.priceCents > 0) {
      const cards = await this.d.pool.query("SELECT 1 FROM payment_cards WHERE user_id = $1 LIMIT 1", [userId]);
      if (!cards.rowCount) throw new FlowError(402, "CARD_REQUIRED", "Add a (simulated) card first.");
    }
    await this.d.pool.query("UPDATE subscriptions SET plan = $2, period_start = now(), period_end = now() + interval '30 days', cancel_at_period_end = false WHERE user_id = $1", [userId, plan]);
    if (target.priceCents > 0) {
      const n = await this.d.pool.query<{ n: string }>("SELECT count(*)::text AS n FROM invoices WHERE user_id = $1", [userId]);
      await this.d.pool.query("INSERT INTO invoices (user_id, number, plan, amount_cents) VALUES ($1,$2,$3,$4)", [userId, `SIM-${userId.slice(4, 10).toUpperCase()}-${String(Number(n.rows[0]!.n) + 1).padStart(4, "0")}`, plan, target.priceCents]);
    }
    await this.activity(userId, "plan_changed", plan);
    await this.notify(userId, `Plan changed to ${target.name}`, "Simulated billing: no money moved.");
  }
  async cancelPlan(userId: string, cancel: boolean): Promise<void> {
    const cur = await this.plan(userId);
    if (cur.plan === "free") throw new FlowError(409, "NOTHING_TO_CANCEL", "You are on the Free plan.");
    await this.d.pool.query("UPDATE subscriptions SET cancel_at_period_end = $2 WHERE user_id = $1", [userId, cancel]);
  }
  async billing(userId: string) {
    const sub = await this.plan(userId);
    const cards = await this.d.pool.query("SELECT id, brand, last4, exp_month AS \"expMonth\", exp_year AS \"expYear\", is_default AS \"isDefault\" FROM payment_cards WHERE user_id = $1 ORDER BY created_at", [userId]);
    const invoices = await this.d.pool.query("SELECT number, plan, amount_cents AS \"amountCents\", status, created_at AS \"createdAt\" FROM invoices WHERE user_id = $1 ORDER BY id DESC", [userId]);
    return { simulated: true, plan: sub.plan, planName: PLANS[sub.plan].name, periodEnd: sub.periodEnd, cancelAtPeriodEnd: sub.cancelAtPeriodEnd, cards: cards.rows, invoices: invoices.rows, plans: Object.values(PLANS), usage: (await this.usage(userId)).meters };
  }

  // ------------------------------------------------------------ support

  async createThread(user: UserRow, subject: string, body: string): Promise<number> {
    this.limit(`support:${user.id}`, 10, 3_600_000);
    const u = await this.usage(user.id);
    const m = u.meters.find((x) => x.key === "support")!;
    if (m.used >= m.limit) throw new FlowError(402, "PLAN_LIMIT", `Your plan allows ${m.limit} open support threads. Close one first.`);
    const t = await this.d.pool.query<{ id: string }>("INSERT INTO support_threads (user_id, subject) VALUES ($1,$2) RETURNING id::text", [user.id, subject]);
    const id = Number(t.rows[0]!.id);
    await this.d.pool.query("INSERT INTO support_messages (thread_id, author, body) VALUES ($1,'user',$2)", [id, body]);
    await this.d.pool.query("INSERT INTO support_messages (thread_id, author, body) VALUES ($1,'support',$2)", [id, "Thanks for writing. This is a simulated support desk for a portfolio project, so no one is reading this thread. The help articles cover the common questions."]);
    return id;
  }
}
