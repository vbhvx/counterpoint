/** Sign up, log in, two-factor, verification and password recovery. */
import { useEffect, useState } from "react";
import { api, ApiError } from "../api";
import { useAuth, type UserInfo } from "../auth";
import { safeNext } from "../guards";
import { navigate, useLocation } from "../nav";
import { Field, Link, SIM_NOTE, useAction } from "../ui";
import { PLAN_COPY } from "./public";

const CHALLENGE = "cp.challenge";
interface Challenge {
  challenge: string;
  methods: { totp: boolean; email: boolean; recovery: boolean };
  next: string | null;
  reactivate: boolean;
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="page narrow authcard">
      <h1>{title}</h1>
      {children}
    </div>
  );
}

export function SignupPage() {
  const { setUser } = useAuth();
  const { search } = useLocation();
  const plan = PLAN_COPY.find((p) => p.key === new URLSearchParams(search).get("plan"));
  const [f, setF] = useState({ name: "", email: "", password: "" });
  const a = useAction();
  const submit = (e: React.FormEvent) =>
    (e.preventDefault(), a.run(async () => {
      const r = await api<{ user: UserInfo }>("POST", "/v1/auth/signup", { ...f, name: f.name.trim(), ...(plan && plan.key !== "free" ? { plan: plan.key } : {}) });
      setUser(r.user);
      navigate("/onboarding", true);
    }));
  return (
    <Card title="Create your account">
      {plan && (
        <p className="banner" role="status">
          Plan chosen: <b>{plan.name}</b> ({plan.price} / month, simulated). You can change it later under Billing.
        </p>
      )}
      <p className="hint">{SIM_NOTE} Your login gets one simulated trading desk.</p>
      <form onSubmit={submit}>
        <Field label="Name (optional)">
          <input value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} autoComplete="name" />
        </Field>
        <Field label="Email">
          <input type="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} autoComplete="email" />
        </Field>
        <Field label="Password" hint="At least 8 characters.">
          <input type="password" required minLength={8} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="new-password" />
        </Field>
        <button className="go buy" disabled={a.busy}>
          {a.busy ? "Creating…" : "Sign up"}
        </button>
      </form>
      {a.note}
      <p className="hint">
        Already registered? <Link to="/login">Log in</Link>. Prefer no email? <Link to="/account">Use the open demo account</Link>.
      </p>
    </Card>
  );
}

export function LoginPage() {
  const { setUser } = useAuth();
  const { search } = useLocation();
  const next = safeNext(new URLSearchParams(search).get("next"));
  const [f, setF] = useState({ email: "", password: "" });
  const [deactivated, setDeactivated] = useState(false);
  const a = useAction();
  const go = (reactivate: boolean) =>
    a.run(async () => {
      try {
        const r = await api<{ user?: UserInfo; twoFactor?: boolean; challenge?: string; methods?: Challenge["methods"] }>("POST", "/v1/auth/login", { ...f, ...(reactivate ? { reactivate: true } : {}) });
        if (r.twoFactor && r.challenge && r.methods) {
          sessionStorage.setItem(CHALLENGE, JSON.stringify({ challenge: r.challenge, methods: r.methods, next, reactivate } satisfies Challenge));
          navigate("/verify-otp", true);
          return;
        }
        setUser(r.user!);
        navigate(next ?? "/dashboard", true);
      } catch (e) {
        if (e instanceof ApiError && e.code === "DEACTIVATED") {
          setDeactivated(true);
          throw new ApiError(e.status, e.code, "This account is deactivated. Your data is kept.");
        }
        throw e;
      }
    });
  return (
    <Card title="Log in">
      <form onSubmit={(e) => (e.preventDefault(), go(false))}>
        <Field label="Email">
          <input type="email" required value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} autoComplete="email" />
        </Field>
        <Field label="Password">
          <input type="password" required value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} autoComplete="current-password" />
        </Field>
        <button className="go buy" disabled={a.busy}>
          {a.busy ? "Logging in…" : "Log in"}
        </button>
      </form>
      {a.note}
      {deactivated && (
        <p>
          <button type="button" className="go" onClick={() => go(true)} disabled={a.busy}>
            Reactivate and log in
          </button>
        </p>
      )}
      <p className="hint">
        <Link to="/forgot-password">Forgot password?</Link> · <Link to="/signup">Sign up</Link>
      </p>
      <p className="hint">Google and GitHub sign-in are not configured in this build, so no buttons are shown. Trading demo without email: <Link to="/account">open demo account</Link>.</p>
    </Card>
  );
}

export function VerifyOtpPage() {
  const { setUser } = useAuth();
  const raw = sessionStorage.getItem(CHALLENGE);
  const ch: Challenge | null = raw ? (JSON.parse(raw) as Challenge) : null;
  const [method, setMethod] = useState<"totp" | "email" | "recovery">(ch?.methods.totp ? "totp" : "email");
  const [code, setCode] = useState("");
  const a = useAction();
  useEffect(() => {
    if (!ch) navigate("/login", true);
  }, [ch]);
  if (!ch) return null;
  const verify = (e: React.FormEvent) =>
    (e.preventDefault(), a.run(async () => {
      const r = await api<{ user: UserInfo }>("POST", "/v1/auth/2fa", { challenge: ch.challenge, method, code: code.trim() });
      sessionStorage.removeItem(CHALLENGE);
      setUser(r.user);
      navigate(ch.next ?? "/dashboard", true);
    }));
  return (
    <Card title="Two-factor check">
      <div className="seg" role="tablist" aria-label="Method">
        {ch.methods.totp && (
          <button type="button" className={method === "totp" ? "on" : ""} onClick={() => setMethod("totp")}>
            Authenticator
          </button>
        )}
        {ch.methods.email && (
          <button type="button" className={method === "email" ? "on" : ""} onClick={() => setMethod("email")}>
            Emailed code
          </button>
        )}
        {ch.methods.recovery && (
          <button type="button" className={method === "recovery" ? "on" : ""} onClick={() => setMethod("recovery")}>
            Recovery code
          </button>
        )}
      </div>
      {method === "email" && (
        <p>
          <button type="button" className="go" disabled={a.busy} onClick={() => a.run(async () => (await api("POST", "/v1/auth/2fa/email", { challenge: ch.challenge }), "Code sent (development mail outbox)."))}>
            Send me a code
          </button>
        </p>
      )}
      <form onSubmit={verify}>
        <Field label={method === "recovery" ? "Recovery code" : "6-digit code"}>
          <input value={code} onChange={(e) => setCode(e.target.value)} required autoComplete="one-time-code" inputMode={method === "recovery" ? "text" : "numeric"} />
        </Field>
        <button className="go buy" disabled={a.busy}>
          Verify and log in
        </button>
      </form>
      {a.note}
      <p className="hint">
        <Link to="/login">Back to log in</Link>
      </p>
    </Card>
  );
}

export function ForgotPage() {
  const [email, setEmail] = useState("");
  const a = useAction();
  return (
    <Card title="Reset your password">
      <form onSubmit={(e) => (e.preventDefault(), a.run(async () => (await api<{ message: string }>("POST", "/v1/auth/forgot", { email })).message))}>
        <Field label="Email">
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <button className="go buy" disabled={a.busy}>
          Send reset link
        </button>
      </form>
      {a.note}
      <p className="hint">
        <Link to="/login">Back to log in</Link>
      </p>
    </Card>
  );
}

export function ResetPage() {
  const { search } = useLocation();
  const token = new URLSearchParams(search).get("token") ?? "";
  const [password, setPassword] = useState("");
  const [done, setDone] = useState(false);
  const a = useAction();
  return (
    <Card title="Choose a new password">
      {done ? (
        <p className="ok">
          Password changed and all sessions signed out. <Link to="/login">Log in</Link>
        </p>
      ) : (
        <form onSubmit={(e) => (e.preventDefault(), a.run(async () => { await api("POST", "/v1/auth/reset", { token, password }); setDone(true); }))}>
          <Field label="New password" hint="At least 8 characters.">
            <input type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
          </Field>
          <button className="go buy" disabled={a.busy || !token}>
            Set password
          </button>
        </form>
      )}
      {a.note}
    </Card>
  );
}

const tried = new Set<string>();
export function VerifyEmailPage() {
  const { search } = useLocation();
  const { refresh, user } = useAuth();
  const token = new URLSearchParams(search).get("token");
  const [state, setState] = useState<"working" | "ok" | "bad">("working");
  useEffect(() => {
    if (!token) return setState("bad");
    if (tried.has(token)) return; // StrictMode runs effects twice; the link is single use
    tried.add(token);
    api("POST", "/v1/auth/verify-email", { token })
      .then(() => (setState("ok"), refresh()))
      .catch(() => setState("bad"));
  }, [token, refresh]);
  return (
    <Card title="Email verification">
      {state === "working" && <p>Checking your link…</p>}
      {state === "ok" && <p className="ok">Your email is verified. You can now create API keys.</p>}
      {state === "bad" && <p className="err">This link is invalid or has expired. Sign in and use "Resend" in the banner.</p>}
      <p>
        <Link to={user ? "/dashboard" : "/login"}>{user ? "Go to the dashboard" : "Log in"}</Link>
      </p>
    </Card>
  );
}
