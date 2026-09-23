import { api, ApiError, type Order } from "../api";
import { useAuth } from "../auth";
import { Link, Meter, SIM_NOTE, errMsg, fmtDate, useAction, useLoad } from "../ui";
import { useState } from "react";

interface Dash {
  stats: { openOrders: number; fills: number; unreadNotifications: number; openThreads: number; apiKeys: number };
  balances: Array<{ asset: string; available: string; reserved: string }>;
  checklist: Array<{ key: string; label: string; done: boolean; href: string }>;
  usage: { plan: string; meters: Array<{ key: string; label: string; used: number; limit: number }> };
  recentActivity: Array<{ kind: string; detail: string; createdAt: string }>;
}
const ACTIVITY: Record<string, string> = {
  signup: "Signed up",
  login: "Logged in",
  logout: "Logged out",
  email_verified: "Verified email",
  key_created: "Created API key",
  key_revoked: "Revoked API key",
  plan_changed: "Changed plan",
  password_changed: "Changed password",
  password_reset: "Reset password",
  "2fa_enabled": "Turned on two-factor",
  "2fa_disabled": "Turned off two-factor",
  replay_verified: "Verified a replay",
  onboarding_done: "Finished onboarding",
  deactivated: "Deactivated account",
  reactivated: "Reactivated account",
};

export function DashboardPage() {
  const { user } = useAuth();
  const { data, err } = useLoad(() => api<Dash>("GET", "/v1/user/dashboard"));
  if (err) return <div className="page"><p className="err">{err}</p></div>;
  if (!data) return <div className="page"><p className="empty">Loading…</p></div>;
  const done = data.checklist.filter((c) => c.done).length;
  return (
    <div className="page">
      <h1>Welcome{user?.name ? `, ${user.name}` : ""}</h1>
      <p className="hint">{SIM_NOTE} Desk: {user?.workspaceName}.</p>
      <div className="stats">
        <Stat label="Open orders" value={data.stats.openOrders} to="/orders" />
        <Stat label="Fills" value={data.stats.fills} to="/portfolio" />
        <Stat label="Unread notifications" value={data.stats.unreadNotifications} to="/notifications" />
        <Stat label="Open conversations" value={data.stats.openThreads} to="/messages" />
        <Stat label="API keys" value={data.stats.apiKeys} to="/security" />
      </div>
      <h2>Quick actions</h2>
      <div className="seg">
        <Link to="/trade" className="go buy">Place an order</Link>
        <Link to="/explore" className="go">Browse markets</Link>
        <Link to="/security" className="go">Create API key</Link>
        <Link to="/replay" className="go">Verify a replay</Link>
        <Link to="/help" className="go">Get help</Link>
      </div>
      <div className="activity">
        <section>
          <h2>Get started ({done}/{data.checklist.length})</h2>
          <ul className="checklist">
            {data.checklist.map((c) => (
              <li key={c.key} className={c.done ? "done" : ""}>
                <span aria-hidden="true">{c.done ? "✓" : "○"}</span> {c.done ? c.label : <Link to={c.href}>{c.label}</Link>}
              </li>
            ))}
          </ul>
          <FaucetBox />
        </section>
        <section>
          <h2>Plan usage ({data.usage.plan})</h2>
          {data.usage.meters.map((m) => <Meter key={m.key} label={m.label} used={m.used} limit={m.limit} />)}
          <p className="hint">Limits are usage limits only. <Link to="/billing">Billing (simulated)</Link></p>
          <h2>Balances (simulated)</h2>
          <table className="num"><thead><tr><th>Asset</th><th>Available</th><th>Reserved</th></tr></thead>
            <tbody>{data.balances.map((b) => <tr key={b.asset}><td>{b.asset}</td><td>{b.available}</td><td>{b.reserved}</td></tr>)}</tbody></table>
        </section>
      </div>
      <h2>Recent activity</h2>
      {data.recentActivity.length === 0 ? <p className="empty">Nothing yet.</p> : (
        <ul className="plain">{data.recentActivity.map((a, i) => <li key={i}>{ACTIVITY[a.kind] ?? a.kind}{a.detail ? ` (${a.detail})` : ""} <small>{fmtDate(a.createdAt)}</small></li>)}</ul>
      )}
    </div>
  );
}

function Stat({ label, value, to }: { label: string; value: number; to: string }) {
  return <Link to={to} className="stat panel"><span>{label}</span><b>{value}</b></Link>;
}

function FaucetBox() {
  const a = useAction();
  return (
    <div>
      <p className="hint">Simulated faucet: tops an asset up while you hold less than the cap.</p>
      <div className="seg small">
        {["CRD", "SIM", "ORB"].map((asset) => (
          <button key={asset} type="button" disabled={a.busy} onClick={() => a.run(async () => {
            try {
              const r = await api<{ deposited: string }>("POST", "/v1/faucet", { asset });
              return `Deposited ${r.deposited} ${asset} (simulated).`;
            } catch (e) {
              throw e instanceof ApiError ? e : new Error(errMsg(e));
            }
          })}>Add {asset}</button>
        ))}
      </div>
      {a.note}
    </div>
  );
}

export function OrdersPage() {
  const { data, err, reload } = useLoad(() => api<{ orders: Order[] }>("GET", "/v1/orders?limit=100"));
  const [status, setStatus] = useState<"all" | "open">("all");
  const a = useAction();
  const rows = (data?.orders ?? []).filter((o) => status === "all" || o.state === "NEW" || o.state === "PARTIAL");
  return (
    <div className="page">
      <h1>Orders</h1>
      <div className="seg small">
        {(["all", "open"] as const).map((s) => <button key={s} className={status === s ? "on" : ""} onClick={() => setStatus(s)}>{s}</button>)}
        <button onClick={reload}>Refresh</button>
      </div>
      {err && <p className="err">{err}</p>}
      {a.note}
      {rows.length === 0 ? <p className="empty">No orders yet. <Link to="/trade">Place one on Trade.</Link></p> : (
        <div className="scroll-x"><table className="num">
          <thead><tr><th>Id</th><th>Market</th><th>Side</th><th>Type</th><th>Price</th><th>Qty</th><th>Filled</th><th>State</th><th>Placed</th><th /></tr></thead>
          <tbody>{rows.map((o) => (
            <tr key={o.id}><td>{o.id}</td><td>{o.symbol}</td><td className={o.side}>{o.side}</td><td>{o.type} {o.timeInForce}</td><td>{o.price ?? "market"}</td><td>{o.quantity}</td><td>{o.filled}</td><td>{o.state}</td><td>{fmtDate(o.createdAt)}</td>
              <td>{(o.state === "NEW" || o.state === "PARTIAL") && <button className="link" onClick={() => a.run(async () => { await api("DELETE", `/v1/orders/${o.id}`); reload(); return `Canceled order ${o.id}.`; })}>Cancel</button>}</td></tr>
          ))}</tbody></table></div>
      )}
    </div>
  );
}
