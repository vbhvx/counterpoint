/** Profile, Settings, Billing (simulated), Security. */
import { useState } from "react";
import { api } from "../api";
import { useAuth, type UserInfo } from "../auth";
import { navigate } from "../nav";
import { Field, Link, Meter, SIM_NOTE, fmtDate, useAction, useLoad } from "../ui";

export function ProfilePage() {
  const { user } = useAuth();
  const u = user!;
  const { data } = useLoad(() => api<{ events: Array<{ kind: string; detail: string; ip: string | null; createdAt: string }> }>("GET", "/v1/user/activity"));
  return (
    <div className="page narrow">
      <h1>Profile</h1>
      <dl className="kv">
        <dt>Name</dt><dd>{u.name || "–"}</dd>
        <dt>Email</dt><dd>{u.email} {u.emailVerified ? "(verified)" : "(not verified)"}</dd>
        <dt>Organization</dt><dd>{u.organization || "–"}</dd>
        <dt>Role</dt><dd>{u.role || "–"}</dd>
        <dt>Trading desk</dt><dd>{u.workspaceName || "–"} <code>{u.accountId}</code></dd>
        <dt>Region, environment</dt><dd>{u.region || "–"}, {u.environment}</dd>
        <dt>Member since</dt><dd>{fmtDate(u.createdAt)}</dd>
      </dl>
      <p><Link to="/settings" className="link">Edit in Settings</Link></p>
      <h2>Connected accounts</h2>
      <p className="hint">Google and GitHub sign-in are not configured in this build. Nothing is connected.</p>
      <h2>Activity history</h2>
      {!data ? <p className="empty">Loading…</p> : (
        <ul className="plain">{data.events.map((e, i) => <li key={i}>{e.kind.replace(/_/g, " ")}{e.detail ? ` (${e.detail})` : ""} <small>{fmtDate(e.createdAt)}{e.ip ? `, ${e.ip}` : ""}</small></li>)}</ul>
      )}
    </div>
  );
}

export function SettingsPage() {
  const { user, setUser } = useAuth();
  const u = user!;
  const [f, setF] = useState({ name: u.name, organization: u.organization, role: u.role, language: u.language, timezone: u.timezone, theme: u.theme, defaultMarket: u.defaultMarket, notifyOrders: u.notifyOrders, notifyProduct: u.notifyProduct });
  const a = useAction();
  return (
    <div className="page narrow">
      <h1>Account settings</h1>
      <form onSubmit={(e) => (e.preventDefault(), a.run(async () => { setUser((await api<{ user: UserInfo }>("PATCH", "/v1/user/profile", { ...f, name: f.name.trim() })).user); return "Saved."; }))}>
        <Field label="Name"><input value={f.name} maxLength={60} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Organization"><input value={f.organization} maxLength={80} onChange={(e) => setF({ ...f, organization: e.target.value })} /></Field>
        <Field label="Role"><input value={f.role} maxLength={60} onChange={(e) => setF({ ...f, role: e.target.value })} /></Field>
        <Field label="Language"><select value={f.language} onChange={(e) => setF({ ...f, language: e.target.value })}><option value="en">English</option><option value="de">Deutsch</option><option value="fr">Français</option><option value="es">Español</option></select></Field>
        <Field label="Time zone"><input value={f.timezone} maxLength={60} onChange={(e) => setF({ ...f, timezone: e.target.value })} /></Field>
        <Field label="Theme"><select value={f.theme} onChange={(e) => setF({ ...f, theme: e.target.value as UserInfo["theme"] })}><option value="system">Match my device</option><option value="dark">Dark</option><option value="light">Light</option></select></Field>
        <Field label="Default market"><select value={f.defaultMarket} onChange={(e) => setF({ ...f, defaultMarket: e.target.value })}><option>SIM-CRD</option><option>ORB-CRD</option></select></Field>
        <label className="check"><input type="checkbox" checked={f.notifyOrders} onChange={(e) => setF({ ...f, notifyOrders: e.target.checked })} /> Notify me about order fills</label>
        <label className="check"><input type="checkbox" checked={f.notifyProduct} onChange={(e) => setF({ ...f, notifyProduct: e.target.checked })} /> Product news by email (never sent in this build)</label>
        <button className="go buy" disabled={a.busy}>Save</button>
      </form>
      {a.note}
      <h2>Workspace</h2>
      <dl className="kv"><dt>Desk</dt><dd>{u.workspaceName} <code>{u.accountId}</code></dd><dt>Region</dt><dd>{u.region}</dd><dt>Environment</dt><dd>{u.environment}</dd></dl>
      <p className="hint">The desk is a simulated trading account in the exchange log, so it cannot be renamed.</p>
    </div>
  );
}

interface Billing {
  plan: "free" | "trader" | "desk";
  planName: string;
  periodEnd: string;
  cancelAtPeriodEnd: boolean;
  cards: Array<{ id: string; brand: string; last4: string; expMonth: number; expYear: number; isDefault: boolean }>;
  invoices: Array<{ number: string; plan: string; amountCents: number; status: string; createdAt: string }>;
  plans: Array<{ key: string; name: string; priceCents: number; apiKeys: number; faucetPerDay: number; supportThreads: number }>;
  usage: Array<{ key: string; label: string; used: number; limit: number }>;
}
const usd = (c: number) => `$${(c / 100).toFixed(2)}`;

export function BillingPage() {
  const { data, reload, err } = useLoad(() => api<Billing>("GET", "/v1/user/billing"));
  const { refresh } = useAuth();
  const [card, setCard] = useState({ number: "", expMonth: "12", expYear: String(new Date().getFullYear() + 3) });
  const a = useAction();
  const act = (fn: () => Promise<unknown>, ok: string) => a.run(async () => { await fn(); reload(); void refresh(); return ok; });
  if (err) return <div className="page"><p className="err">{err}</p></div>;
  if (!data) return <div className="page"><p className="empty">Loading…</p></div>;
  return (
    <div className="page">
      <h1>Billing and subscription</h1>
      <p className="banner">Billing is simulated. No money moves, cards are checked and discarded, and nothing here touches the exchange ledger. {SIM_NOTE}</p>
      <h2>Current plan: {data.planName}</h2>
      {data.plan !== "free" && <p className="hint">{data.cancelAtPeriodEnd ? `Cancels on ${fmtDate(data.periodEnd)} and drops to Free.` : `Renews (simulated) on ${fmtDate(data.periodEnd)}.`}</p>}
      {data.usage.map((m) => <Meter key={m.key} label={m.label} used={m.used} limit={m.limit} />)}
      <div className="cards plans">
        {data.plans.map((p) => (
          <article className={`panel plan ${p.key === data.plan ? "current" : ""}`} key={p.key}>
            <h2>{p.name}</h2>
            <p className="price">{usd(p.priceCents)}<small> / month (simulated)</small></p>
            <ul><li>{p.apiKeys} API keys</li><li>{p.faucetPerDay} faucet top-ups per day</li><li>{p.supportThreads} open support threads</li></ul>
            {p.key === data.plan ? <span className="badge">Current</span> : <button className="go" disabled={a.busy} onClick={() => act(() => api("POST", "/v1/user/billing/plan", { plan: p.key }), `Plan changed to ${p.name} (simulated).`)}>{p.priceCents > data.plans.find((x) => x.key === data.plan)!.priceCents ? "Upgrade" : "Downgrade"}</button>}
          </article>
        ))}
      </div>
      {data.plan !== "free" && (data.cancelAtPeriodEnd
        ? <button className="go" disabled={a.busy} onClick={() => act(() => api("POST", "/v1/user/billing/resume", {}), "Subscription resumed.")}>Resume subscription</button>
        : <button className="go sell" disabled={a.busy} onClick={() => act(() => api("POST", "/v1/user/billing/cancel", {}), "Will cancel at the end of the period.")}>Cancel at period end</button>)}
      {a.note}
      <h2>Payment cards (simulated)</h2>
      {data.cards.length === 0 && <p className="empty">No card. Paid plans need one. Try 4242 4242 4242 4242.</p>}
      <ul className="plain">{data.cards.map((c) => <li key={c.id}>{c.brand} ending {c.last4}, expires {c.expMonth}/{c.expYear} {c.isDefault && <small>default</small>} <button className="link" onClick={() => act(() => api("DELETE", `/v1/user/billing/cards/${c.id}`), "Card removed.")}>Remove</button></li>)}</ul>
      <form className="inline" onSubmit={(e) => (e.preventDefault(), act(() => api("POST", "/v1/user/billing/cards", { number: card.number, expMonth: Number(card.expMonth), expYear: Number(card.expYear) }), "Card added (simulated)."))}>
        <Field label="Card number"><input value={card.number} onChange={(e) => setCard({ ...card, number: e.target.value })} inputMode="numeric" autoComplete="off" required /></Field>
        <Field label="Month"><input value={card.expMonth} onChange={(e) => setCard({ ...card, expMonth: e.target.value })} size={3} required /></Field>
        <Field label="Year"><input value={card.expYear} onChange={(e) => setCard({ ...card, expYear: e.target.value })} size={5} required /></Field>
        <button className="go">Add card</button>
      </form>
      <h2>Invoices (simulated)</h2>
      {data.invoices.length === 0 ? <p className="empty">None yet.</p> : (
        <table className="num"><thead><tr><th>Number</th><th>Plan</th><th>Amount</th><th>Status</th><th>Date</th></tr></thead>
          <tbody>{data.invoices.map((i) => <tr key={i.number}><td>{i.number}</td><td>{i.plan}</td><td>{usd(i.amountCents)}</td><td>{i.status}</td><td>{fmtDate(i.createdAt)}</td></tr>)}</tbody></table>
      )}
    </div>
  );
}

interface Sec { totp: boolean; emailCodes: boolean; recoveryCodesLeft: number; sessions: Array<{ id: string; ip: string | null; userAgent: string | null; createdAt: string; lastSeen: string; current: boolean }> }
interface KeyRow { id: string; name: string; prefix: string; createdAt: string; revokedAt: string | null }

export function SecurityPage() {
  const { user, refresh, logout } = useAuth();
  const u = user!;
  const sec = useLoad(() => api<Sec>("GET", "/v1/user/security"));
  const keys = useLoad(() => api<{ keys: KeyRow[]; usage: { used: number; limit: number; label: string } }>("GET", "/v1/user/api-keys"));
  const [pw, setPw] = useState({ current: "", next: "" });
  const [confirm, setConfirm] = useState("");
  const [setup, setSetup] = useState<{ secret: string; otpauth: string } | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [keyName, setKeyName] = useState("");
  const [newKey, setNewKey] = useState<string | null>(null);
  const a = useAction();
  const done = () => { sec.reload(); keys.reload(); void refresh(); };
  return (
    <div className="page narrow">
      <h1>Security</h1>
      <h2>Two-factor authentication</h2>
      <p className="hint">Optional. After your password, log in needs an authenticator code, an emailed code or a recovery code.</p>
      <p>Authenticator app: <b>{u.twoFactor.totp ? "on" : "off"}</b>. Emailed codes: <b>{u.twoFactor.email ? "on" : "off"}</b>. {u.twoFactor.totp && `Recovery codes left: ${sec.data?.recoveryCodesLeft ?? "…"}.`}</p>
      {!u.twoFactor.totp && !setup && <button className="go" disabled={a.busy} onClick={() => a.run(async () => setSetup(await api("POST", "/v1/user/2fa/totp/setup", {})))}>Set up authenticator</button>}
      {setup && !u.twoFactor.totp && (
        <form onSubmit={(e) => (e.preventDefault(), a.run(async () => { const r = await api<{ recoveryCodes: string[] }>("POST", "/v1/user/2fa/totp/enable", { code }); setCodes(r.recoveryCodes); setSetup(null); setCode(""); done(); }))}>
          <p>Add this key to your authenticator app: <code>{setup.secret}</code> or open <a href={setup.otpauth}>the otpauth link</a>. Then enter the 6-digit code.</p>
          <Field label="Code"><input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" required /></Field>
          <button className="go buy" disabled={a.busy}>Turn on</button>
        </form>
      )}
      {codes && (
        <div className="panel" role="status">
          <b>Recovery codes (shown once, each works once):</b>
          <pre>{codes.join("\n")}</pre>
        </div>
      )}
      <h3>Confirm with your password for these actions</h3>
      <Field label="Password"><input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="current-password" /></Field>
      <div className="seg small">
        {u.twoFactor.totp && <button disabled={a.busy} onClick={() => a.run(async () => { await api("POST", "/v1/user/2fa/totp/disable", { password: confirm }); done(); return "Authenticator turned off."; })}>Turn off authenticator</button>}
        {u.twoFactor.totp && <button disabled={a.busy} onClick={() => a.run(async () => { setCodes((await api<{ recoveryCodes: string[] }>("POST", "/v1/user/2fa/recovery-codes", { password: confirm })).recoveryCodes); done(); })}>New recovery codes</button>}
        <button disabled={a.busy} onClick={() => a.run(async () => { await api("POST", "/v1/user/2fa/email", { enabled: !u.twoFactor.email, password: confirm }); done(); return u.twoFactor.email ? "Emailed codes off." : "Emailed codes on."; })}>{u.twoFactor.email ? "Turn off emailed codes" : "Turn on emailed codes"}</button>
      </div>
      {a.note}

      <h2>Change password</h2>
      <form onSubmit={(e) => (e.preventDefault(), a.run(async () => { await api("POST", "/v1/user/password", pw); setPw({ current: "", next: "" }); return "Password changed. Other sessions were signed out."; }))}>
        <Field label="Current password"><input type="password" required value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} autoComplete="current-password" /></Field>
        <Field label="New password"><input type="password" required minLength={8} value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} autoComplete="new-password" /></Field>
        <button className="go" disabled={a.busy}>Change password</button>
      </form>

      <h2>Sessions</h2>
      <ul className="plain">{(sec.data?.sessions ?? []).map((s) => (
        <li key={s.id}>{s.current ? <b>This session</b> : "Session"} <small>{s.ip ?? "?"}, last seen {fmtDate(s.lastSeen)}</small><div className="hint">{s.userAgent}</div>
          {!s.current && <button className="link" onClick={() => a.run(async () => { await api("DELETE", `/v1/user/sessions/${s.id}`); done(); return "Session revoked."; })}>Revoke</button>}</li>
      ))}</ul>
      {(sec.data?.sessions.length ?? 0) > 1 && <button className="go" onClick={() => a.run(async () => { await api("POST", "/v1/user/sessions/revoke-others", {}); done(); return "Other sessions revoked."; })}>Revoke all other sessions</button>}

      <h2>API keys</h2>
      <p className="hint">Keys trade on your simulated desk only, as <code>Authorization: Bearer cpsim_…</code>. A verified email is required. {keys.data && <>In use: {keys.data.usage.used} of {keys.data.usage.limit}. </>}<Link to="/billing">Plans</Link></p>
      {!u.emailVerified && <p className="err">Verify your email to create keys.</p>}
      <form className="inline" onSubmit={(e) => (e.preventDefault(), a.run(async () => { const r = await api<{ apiKey: string }>("POST", "/v1/user/api-keys", { name: keyName }); setNewKey(r.apiKey); setKeyName(""); done(); }))}>
        <Field label="Key name"><input required maxLength={40} value={keyName} onChange={(e) => setKeyName(e.target.value)} placeholder="market-maker bot" /></Field>
        <button className="go buy" disabled={a.busy || !u.emailVerified}>Create key</button>
      </form>
      {newKey && <p className="ok" role="status">Your key (shown once): <code>{newKey}</code></p>}
      <ul className="plain">{(keys.data?.keys ?? []).map((k) => (
        <li key={k.id}>{k.name} <code>{k.prefix}…</code> <small>{k.revokedAt ? `revoked ${fmtDate(k.revokedAt)}` : `created ${fmtDate(k.createdAt)}`}</small>
          {!k.revokedAt && <button className="link" onClick={() => a.run(async () => { await api("DELETE", `/v1/user/api-keys/${k.id}`); done(); return "Key revoked."; })}>Revoke</button>}</li>
      ))}</ul>

      <h2>Danger zone</h2>
      <p className="hint">Both need your password (field above). Deactivating signs you out everywhere and stops your API keys; your data is kept and logging in offers reactivation. Deleting is permanent: your login, keys, billing and support data are removed. The simulated trading account stays in the append-only exchange log, unlinked.</p>
      <div className="seg">
        <button className="go" disabled={a.busy} onClick={() => a.run(async () => { await api("POST", "/v1/user/deactivate", { password: confirm }); await logout(); navigate("/login", true); })}>Deactivate account</button>
        <button className="go sell" disabled={a.busy} onClick={() => { if (window.confirm("Delete your account permanently? This cannot be undone.")) void a.run(async () => { await api("DELETE", "/v1/user", { password: confirm }); await logout(); navigate("/signup", true); }); }}>Delete account</button>
      </div>
    </div>
  );
}
