/** HTTP routes for the user flow: /v1/auth/* (public) and /v1/user/* (session cookie). */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { z } from "zod";
import { FlowError, Identity, type UserRow } from "./service.js";
import { PLANS, PLAN_KEYS } from "./plans.js";

export const SESSION_COOKIE = "cp_session";

export function cookieValue(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** Same-origin check for state-changing requests that rely on the cookie (CSRF defence beside SameSite=Lax). */
export function sameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin ?? req.headers.referer;
  if (typeof origin !== "string") return false;
  const host = (req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

declare module "fastify" {
  interface FastifyRequest {
    user: UserRow | null;
    sessionId: string | null;
  }
}

const Email = z.string().trim().toLowerCase().email().max(254);
const Password = z.string().min(1).max(200);
const Name = z.string().trim().max(60);
const AcctName = z.string().trim().min(1).max(40).regex(/^[\w .-]+$/u, "letters, digits, space, . _ -");
const noteMax = (n: number) => z.string().trim().max(n);

export function registerIdentityRoutes(
  app: FastifyInstance,
  o: { id: Identity; pool: pg.Pool; devMail: boolean; baseUrl?: string; fail: (r: FastifyReply, status: number, code: string, message?: string, extra?: Record<string, unknown>) => unknown; accountBalances(accountId: string): Promise<unknown> },
): void {
  const { id, pool } = o;
  app.decorateRequest("user", null);
  app.decorateRequest("sessionId", null);

  const base = (req: FastifyRequest): string => o.baseUrl ?? `${(req.headers["x-forwarded-proto"] as string | undefined) ?? "http"}://${(req.headers["x-forwarded-host"] as string | undefined) ?? req.headers.host}`;
  const ua = (req: FastifyRequest) => String(req.headers["user-agent"] ?? "");

  const setCookie = (req: FastifyRequest, reply: FastifyReply, token: string, maxAge: number) => {
    const secure = process.env.NODE_ENV === "production" || req.headers["x-forwarded-proto"] === "https";
    reply.header("set-cookie", `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`);
  };
  const clearCookie = (reply: FastifyReply) => reply.header("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);

  /** Session required. Resolves the cookie to a user. */
  const requireUser = async (req: FastifyRequest, reply: FastifyReply) => {
    const s = await id.resolveSession(cookieValue(req.headers.cookie, SESSION_COOKIE));
    if (!s) return o.fail(reply, 401, "UNAUTHENTICATED", "Log in to continue.");
    req.user = s.user;
    req.sessionId = s.sessionId;
    return undefined;
  };
  const pre = { preHandler: requireUser };

  const userJson = async (u: UserRow) => {
    const sub = await id.plan(u.id);
    return {
      id: u.id,
      email: u.email,
      name: u.name,
      emailVerified: !!u.email_verified_at,
      organization: u.organization,
      role: u.role,
      language: u.language,
      timezone: u.timezone,
      theme: u.theme,
      defaultMarket: u.default_market,
      notifyOrders: u.notify_orders,
      notifyProduct: u.notify_product,
      workspaceName: u.workspace_name,
      region: u.region,
      environment: u.environment,
      accountId: u.account_id,
      onboarding: { step: u.onboarding_step, done: !!u.onboarded_at },
      twoFactor: { totp: u.totp_enabled, email: u.email_otp_enabled },
      plan: sub.plan,
      createdAt: u.created_at,
      simulation: true,
    };
  };

  const sessionReply = async (req: FastifyRequest, reply: FastifyReply, userId: string, session: { token: string; maxAge: number }, status = 200) => {
    setCookie(req, reply, session.token, session.maxAge);
    const u = (await id.userById(userId))!;
    return reply.code(status).send({ user: await userJson(u) });
  };

  // ------------------------------------------------------------ public auth

  app.post("/v1/auth/signup", async (req, reply) => {
    const b = z.object({ email: Email, password: Password, name: Name.default(""), plan: z.string().max(20).optional() }).strict().parse(req.body);
    const r = await id.signup(b, req.ip, ua(req), base(req));
    return sessionReply(req, reply, r.userId, r.session, 201);
  });

  app.post("/v1/auth/login", async (req, reply) => {
    const b = z.object({ email: Email, password: Password, reactivate: z.boolean().optional() }).strict().parse(req.body);
    const r = await id.login(b, req.ip, ua(req));
    if (r.twoFactor) return { twoFactor: true, challenge: r.challenge, methods: r.methods };
    return sessionReply(req, reply, r.userId, r.session);
  });

  app.post("/v1/auth/2fa", async (req, reply) => {
    const b = z.object({ challenge: z.string().min(1).max(100), code: z.string().min(1).max(40), method: z.enum(["totp", "email", "recovery"]) }).strict().parse(req.body);
    const r = await id.verifySecondFactor(b, req.ip, ua(req));
    return sessionReply(req, reply, r.userId, r.session);
  });
  app.post("/v1/auth/2fa/email", async (req) => {
    const b = z.object({ challenge: z.string().min(1).max(100) }).strict().parse(req.body);
    await id.sendLoginEmailCode(b.challenge);
    return { sent: true };
  });

  app.post("/v1/auth/verify-email", async (req) => {
    const b = z.object({ token: z.string().min(1).max(100) }).strict().parse(req.body);
    id.limit(`verify:${req.ip}`, 30, 3_600_000);
    await id.verifyEmail(b.token);
    return { verified: true };
  });

  app.post("/v1/auth/forgot", async (req) => {
    const b = z.object({ email: Email }).strict().parse(req.body);
    await id.forgotPassword(b.email, req.ip, base(req));
    return { sent: true, message: "If that email has an account, a reset link is on its way." };
  });
  app.post("/v1/auth/reset", async (req) => {
    const b = z.object({ token: z.string().min(1).max(100), password: Password }).strict().parse(req.body);
    await id.resetPassword(b.token, b.password, req.ip);
    return { reset: true };
  });

  app.post("/v1/auth/logout", async (req, reply) => {
    const s = await id.resolveSession(cookieValue(req.headers.cookie, SESSION_COOKIE));
    if (s) {
      await id.revokeSession(s.user.id, s.sessionId);
      await id.activity(s.user.id, "logout", "", req.ip);
    }
    clearCookie(reply);
    return { ok: true };
  });

  if (o.devMail) {
    // Development outbox: nothing is ever sent, mail is only recorded here.
    app.get<{ Querystring: { to?: string } }>("/v1/dev/mail", async (req) => {
      const to = z.string().max(254).optional().parse(req.query.to);
      const r = await pool.query("SELECT id, to_email AS \"to\", subject, body, created_at AS \"createdAt\" FROM dev_emails WHERE ($1::text IS NULL OR lower(to_email) = lower($1)) ORDER BY id DESC LIMIT 50", [to ?? null]);
      return { emails: r.rows };
    });
  }

  // ------------------------------------------------------------ user

  app.get("/v1/user", pre, async (req) => ({ user: await userJson(req.user!) }));

  app.post("/v1/user/resend-verification", pre, async (req) => {
    await id.resendVerification(req.user!, base(req));
    return { sent: true };
  });

  app.patch("/v1/user/profile", pre, async (req) => {
    const b = z
      .object({
        name: Name.optional(),
        organization: noteMax(80).optional(),
        role: noteMax(60).optional(),
        language: z.enum(["en", "de", "fr", "es"]).optional(),
        timezone: z.string().trim().min(1).max(60).optional(),
        theme: z.enum(["system", "light", "dark"]).optional(),
        defaultMarket: z.string().trim().max(48).optional(),
        notifyOrders: z.boolean().optional(),
        notifyProduct: z.boolean().optional(),
      })
      .strict()
      .parse(req.body);
    await id.updateProfile(req.user!.id, b);
    return { user: await userJson((await id.userById(req.user!.id))!) };
  });

  // Onboarding: steps 1 to 3 save data, step 4 is the checklist, "finish" ends it.
  app.post<{ Params: { step: string } }>("/v1/user/onboarding/:step", pre, async (req, reply) => {
    const u = req.user!;
    const step = Number(req.params.step);
    if (![1, 2, 3].includes(step)) return o.fail(reply, 400, "BAD_STEP", "Steps 1 to 3 take data.");
    if (step > u.onboarding_step) return o.fail(reply, 409, "STEP_LOCKED", "Finish the earlier steps first.");
    if (step === 1) {
      const b = z.object({ name: Name.min(1), organization: noteMax(80).default(""), role: noteMax(60).default("") }).strict().parse(req.body);
      await id.updateProfile(u.id, b);
    } else if (step === 2) {
      const b = z.object({ theme: z.enum(["system", "light", "dark"]), defaultMarket: z.string().trim().max(48), notifyOrders: z.boolean(), notifyProduct: z.boolean() }).strict().parse(req.body);
      await id.updateProfile(u.id, b);
    } else {
      const b = z.object({ workspaceName: AcctName, region: z.enum(["eu-west", "us-east", "ap-south"]), environment: z.enum(["sandbox", "paper-contest"]) }).strict().parse(req.body);
      await id.configureWorkspace(u, b);
    }
    await id.setOnboardingStep(u.id, step + 1);
    return { user: await userJson((await id.userById(u.id))!) };
  });
  app.post("/v1/user/onboarding/finish", pre, async (req) => {
    await id.finishOnboarding(req.user!);
    return { user: await userJson((await id.userById(req.user!.id))!) };
  });

  // ------------------------------------------------------------ dashboard, checklist, activity

  const checklist = async (u: UserRow) => {
    const one = async (sql: string, args: unknown[]) => ((await pool.query(sql, args)).rowCount ?? 0) > 0;
    return [
      { key: "workspace", label: "Create your trading desk", done: !!u.account_id, href: "/onboarding" },
      { key: "verify", label: "Verify your email", done: !!u.email_verified_at, href: "/settings" },
      { key: "faucet", label: "Top up from the simulated faucet", done: await one("SELECT 1 FROM usage_events WHERE user_id = $1 AND kind = 'faucet' LIMIT 1", [u.id]), href: "/account" },
      { key: "order", label: "Place your first order", done: u.account_id ? await one("SELECT 1 FROM orders WHERE account_id = $1 LIMIT 1", [u.account_id]) : false, href: "/trade" },
      { key: "apikey", label: "Create an API key", done: await one("SELECT 1 FROM user_api_keys WHERE user_id = $1 LIMIT 1", [u.id]), href: "/security" },
      { key: "replay", label: "Verify a replay", done: await one("SELECT 1 FROM activity_events WHERE user_id = $1 AND kind = 'replay_verified' LIMIT 1", [u.id]), href: "/replay" },
    ];
  };

  app.get("/v1/user/checklist", pre, async (req) => ({ items: await checklist(req.user!) }));

  app.get("/v1/user/dashboard", pre, async (req) => {
    const u = req.user!;
    const n = async (sql: string, args: unknown[]) => Number((await pool.query<{ n: string }>(sql, args)).rows[0]?.n ?? 0);
    const acct = u.account_id;
    const [openOrders, fills, unread, threads, keys, activity, usage] = await Promise.all([
      acct ? n("SELECT count(*)::text AS n FROM orders WHERE account_id = $1 AND state IN ('NEW','PARTIAL')", [acct]) : 0,
      acct ? n("SELECT count(*)::text AS n FROM trades WHERE buy_account_id = $1 OR sell_account_id = $1", [acct]) : 0,
      n("SELECT count(*)::text AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL", [u.id]),
      n("SELECT count(*)::text AS n FROM support_threads WHERE user_id = $1 AND status = 'open'", [u.id]),
      n("SELECT count(*)::text AS n FROM user_api_keys WHERE user_id = $1 AND revoked_at IS NULL", [u.id]),
      pool.query("SELECT kind, detail, created_at AS \"createdAt\" FROM activity_events WHERE user_id = $1 ORDER BY id DESC LIMIT 8", [u.id]),
      id.usage(u.id),
    ]);
    return {
      simulation: true,
      stats: { openOrders, fills, unreadNotifications: unread, openThreads: threads, apiKeys: keys },
      balances: acct ? await o.accountBalances(acct) : [],
      checklist: await checklist(u),
      usage,
      recentActivity: activity.rows,
    };
  });

  app.get("/v1/user/activity", pre, async (req) => {
    const r = await pool.query("SELECT kind, detail, ip, created_at AS \"createdAt\" FROM activity_events WHERE user_id = $1 ORDER BY id DESC LIMIT 100", [req.user!.id]);
    return { events: r.rows };
  });

  // ------------------------------------------------------------ notifications and support

  app.get("/v1/user/notifications", pre, async (req) => {
    const r = await pool.query("SELECT id::int, title, body, read_at IS NOT NULL AS read, created_at AS \"createdAt\" FROM notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 100", [req.user!.id]);
    return { notifications: r.rows };
  });
  app.post("/v1/user/notifications/read-all", pre, async (req) => {
    await pool.query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL", [req.user!.id]);
    return { ok: true };
  });

  app.get("/v1/user/threads", pre, async (req) => {
    const r = await pool.query("SELECT id::int, subject, status, updated_at AS \"updatedAt\" FROM support_threads WHERE user_id = $1 ORDER BY updated_at DESC", [req.user!.id]);
    return { threads: r.rows };
  });
  app.post("/v1/user/threads", pre, async (req, reply) => {
    const b = z.object({ subject: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(4000) }).strict().parse(req.body);
    const threadId = await id.createThread(req.user!, b.subject, b.body);
    return reply.code(201).send({ id: threadId });
  });
  const ownThread = async (userId: string, tid: number) => (await pool.query<{ status: string }>("SELECT status FROM support_threads WHERE id = $1 AND user_id = $2", [tid, userId])).rows[0];
  app.get<{ Params: { id: string } }>("/v1/user/threads/:id", pre, async (req, reply) => {
    const tid = z.coerce.number().int().positive().safe().parse(req.params.id);
    const t = (await pool.query("SELECT id::int, subject, status FROM support_threads WHERE id = $1 AND user_id = $2", [tid, req.user!.id])).rows[0];
    if (!t) return o.fail(reply, 404, "NOT_FOUND");
    const m = await pool.query("SELECT author, body, created_at AS \"createdAt\" FROM support_messages WHERE thread_id = $1 ORDER BY id", [tid]);
    return { thread: t, messages: m.rows };
  });
  app.post<{ Params: { id: string } }>("/v1/user/threads/:id/messages", pre, async (req, reply) => {
    const tid = z.coerce.number().int().positive().safe().parse(req.params.id);
    const b = z.object({ body: z.string().trim().min(1).max(4000) }).strict().parse(req.body);
    id.limit(`support:${req.user!.id}`, 30, 3_600_000);
    const t = await ownThread(req.user!.id, tid);
    if (!t) return o.fail(reply, 404, "NOT_FOUND");
    if (t.status === "closed") return o.fail(reply, 409, "THREAD_CLOSED", "Reopen the thread to reply.");
    await pool.query("INSERT INTO support_messages (thread_id, author, body) VALUES ($1,'user',$2)", [tid, b.body]);
    await pool.query("UPDATE support_threads SET updated_at = now() WHERE id = $1", [tid]);
    return reply.code(201).send({ ok: true });
  });
  for (const [verb, status] of [["close", "closed"], ["reopen", "open"]] as const) {
    app.post<{ Params: { id: string } }>(`/v1/user/threads/:id/${verb}`, pre, async (req, reply) => {
      const tid = z.coerce.number().int().positive().safe().parse(req.params.id);
      if (!(await ownThread(req.user!.id, tid))) return o.fail(reply, 404, "NOT_FOUND");
      if (status === "open") {
        const u = (await id.usage(req.user!.id)).meters.find((m) => m.key === "support")!;
        if (u.used >= u.limit) return o.fail(reply, 402, "PLAN_LIMIT", "Your plan allows no more open support threads.");
      }
      await pool.query("UPDATE support_threads SET status = $2, updated_at = now() WHERE id = $1", [tid, status]);
      return { ok: true };
    });
  }

  // ------------------------------------------------------------ security

  app.post("/v1/user/password", pre, async (req) => {
    const b = z.object({ current: Password, next: Password }).strict().parse(req.body);
    await id.changePassword(req.user!, b.current, b.next, req.sessionId!);
    return { ok: true };
  });
  app.get("/v1/user/security", pre, async (req) => {
    const u = req.user!;
    return { totp: u.totp_enabled, emailCodes: u.email_otp_enabled, recoveryCodesLeft: await id.recoveryRemaining(u.id), sessions: await id.sessions(u.id, req.sessionId!) };
  });
  app.delete<{ Params: { id: string } }>("/v1/user/sessions/:id", pre, async (req, reply) => {
    const ok = await id.revokeSession(req.user!.id, req.params.id);
    if (!ok) return o.fail(reply, 404, "NOT_FOUND");
    if (req.params.id === req.sessionId) clearCookie(reply);
    return { ok: true };
  });
  app.post("/v1/user/sessions/revoke-others", pre, async (req) => {
    await id.revokeAllSessions(req.user!.id, req.sessionId!);
    return { ok: true };
  });
  app.post("/v1/user/2fa/totp/setup", pre, async (req) => id.totpSetup(req.user!));
  app.post("/v1/user/2fa/totp/enable", pre, async (req) => {
    const b = z.object({ code: z.string().min(1).max(20) }).strict().parse(req.body);
    return { recoveryCodes: await id.totpEnable(req.user!, b.code) };
  });
  app.post("/v1/user/2fa/totp/disable", pre, async (req) => {
    const b = z.object({ password: Password }).strict().parse(req.body);
    await id.totpDisable(req.user!, b.password);
    return { ok: true };
  });
  app.post("/v1/user/2fa/email", pre, async (req) => {
    const b = z.object({ enabled: z.boolean(), password: Password }).strict().parse(req.body);
    await id.setEmailOtp(req.user!, b.enabled, b.password);
    return { ok: true };
  });
  app.post("/v1/user/2fa/recovery-codes", pre, async (req) => {
    const b = z.object({ password: Password }).strict().parse(req.body);
    await id.confirmPassword(req.user!, b.password);
    if (!req.user!.totp_enabled) throw new FlowError(409, "NOT_ENABLED", "Turn on the authenticator first.");
    return { recoveryCodes: await id.regenerateRecovery(req.user!.id) };
  });

  app.get("/v1/user/api-keys", pre, async (req) => ({ keys: await id.listApiKeys(req.user!.id), usage: (await id.usage(req.user!.id)).meters.find((m) => m.key === "apiKeys") }));
  app.post("/v1/user/api-keys", pre, async (req, reply) => {
    const b = z.object({ name: z.string().trim().min(1).max(40) }).strict().parse(req.body);
    const k = await id.createApiKey(req.user!, b.name);
    return reply.code(201).send({ id: k.id, apiKey: k.key, note: "Shown once. It trades on your simulated account only." });
  });
  app.delete<{ Params: { id: string } }>("/v1/user/api-keys/:id", pre, async (req, reply) => {
    if (!(await id.revokeApiKey(req.user!.id, req.params.id))) return o.fail(reply, 404, "NOT_FOUND");
    return { ok: true };
  });

  // ------------------------------------------------------------ billing (simulated, never touches the ledger)

  app.get("/v1/user/billing", pre, async (req) => id.billing(req.user!.id));
  app.post("/v1/user/billing/plan", pre, async (req) => {
    const b = z.object({ plan: z.enum(PLAN_KEYS as [string, ...string[]]) }).strict().parse(req.body);
    await id.changePlan(req.user!.id, b.plan as keyof typeof PLANS);
    return id.billing(req.user!.id);
  });
  app.post("/v1/user/billing/cancel", pre, async (req) => {
    await id.cancelPlan(req.user!.id, true);
    return id.billing(req.user!.id);
  });
  app.post("/v1/user/billing/resume", pre, async (req) => {
    await id.cancelPlan(req.user!.id, false);
    return id.billing(req.user!.id);
  });
  app.post("/v1/user/billing/cards", pre, async (req, reply) => {
    const b = z.object({ number: z.string().min(12).max(30), expMonth: z.coerce.number().int(), expYear: z.coerce.number().int() }).strict().parse(req.body);
    await id.addCard(req.user!.id, b);
    return reply.code(201).send(await id.billing(req.user!.id));
  });
  app.delete<{ Params: { id: string } }>("/v1/user/billing/cards/:id", pre, async (req, reply) => {
    if (!(await id.removeCard(req.user!.id, req.params.id))) return o.fail(reply, 404, "NOT_FOUND");
    return id.billing(req.user!.id);
  });

  // ------------------------------------------------------------ lifecycle

  app.post("/v1/user/deactivate", pre, async (req, reply) => {
    const b = z.object({ password: Password }).strict().parse(req.body);
    await id.deactivate(req.user!, b.password);
    clearCookie(reply);
    return { ok: true };
  });
  app.delete("/v1/user", pre, async (req, reply) => {
    const b = z.object({ password: Password }).strict().parse(req.body);
    await id.deleteUser(req.user!, b.password);
    clearCookie(reply);
    return { deleted: true };
  });
}
