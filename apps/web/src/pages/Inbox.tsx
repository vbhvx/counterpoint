/** Notifications, Messages (support threads), Help. */
import { useState } from "react";
import { api } from "../api";
import { useAuth } from "../auth";
import { navigate, useLocation } from "../nav";
import { Field, Link, SIM_NOTE, fmtDate, useAction, useLoad } from "../ui";

export function NotificationsPage() {
  const { data, reload, err } = useLoad(() => api<{ notifications: Array<{ id: number; title: string; body: string; read: boolean; createdAt: string }> }>("GET", "/v1/user/notifications"));
  const a = useAction();
  return (
    <div className="page narrow">
      <h1>Notifications</h1>
      <button className="go" disabled={a.busy} onClick={() => a.run(async () => { await api("POST", "/v1/user/notifications/read-all", {}); reload(); })}>Mark all read</button>
      {err && <p className="err">{err}</p>}
      {data?.notifications.length === 0 && <p className="empty">Nothing here.</p>}
      <ul className="plain notes">
        {(data?.notifications ?? []).map((n) => (
          <li key={n.id} className={n.read ? "" : "unread"}>
            <b>{n.title}</b> <small>{fmtDate(n.createdAt)}</small>
            {n.body && <div className="hint">{n.body}</div>}
          </li>
        ))}
      </ul>
    </div>
  );
}

interface Thread { id: number; subject: string; status: "open" | "closed"; updatedAt: string }

export function MessagesPage() {
  const { path } = useLocation();
  const id = Number(path.split("/")[2]);
  return Number.isInteger(id) && id > 0 ? <ThreadView id={id} /> : <ThreadList />;
}

function ThreadList() {
  const { data, err } = useLoad(() => api<{ threads: Thread[] }>("GET", "/v1/user/threads"));
  const [f, setF] = useState({ subject: "", body: "" });
  const a = useAction();
  return (
    <div className="page narrow">
      <h1>Messages</h1>
      <p className="hint">Support conversations. This is a simulated support desk: no one reads them, and replies are canned.</p>
      <form onSubmit={(e) => (e.preventDefault(), a.run(async () => { const r = await api<{ id: number }>("POST", "/v1/user/threads", f); navigate(`/messages/${r.id}`); }))}>
        <h2>New conversation</h2>
        <Field label="Subject"><input required maxLength={120} value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></Field>
        <Field label="Message"><textarea required rows={4} maxLength={4000} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} /></Field>
        <button className="go buy" disabled={a.busy}>Start conversation</button>
      </form>
      {a.note}
      {err && <p className="err">{err}</p>}
      <h2>Conversations</h2>
      {data?.threads.length === 0 && <p className="empty">No conversations yet.</p>}
      <ul className="plain">
        {(data?.threads ?? []).map((t) => <li key={t.id}><Link to={`/messages/${t.id}`}>{t.subject}</Link> <small>{t.status}, {fmtDate(t.updatedAt)}</small></li>)}
      </ul>
    </div>
  );
}

function ThreadView({ id }: { id: number }) {
  const { data, reload, err } = useLoad(() => api<{ thread: Thread; messages: Array<{ author: string; body: string; createdAt: string }> }>("GET", `/v1/user/threads/${id}`), [id]);
  const [body, setBody] = useState("");
  const a = useAction();
  if (err) return <div className="page narrow"><p className="err">{err}</p><Link to="/messages">Back</Link></div>;
  if (!data) return <div className="page narrow"><p className="empty">Loading…</p></div>;
  const closed = data.thread.status === "closed";
  return (
    <div className="page narrow">
      <p><Link to="/messages">Messages</Link></p>
      <h1>{data.thread.subject}</h1>
      <ul className="plain chat">{data.messages.map((m, i) => <li key={i} className={m.author}><b>{m.author === "user" ? "You" : "Support (simulated)"}</b> <small>{fmtDate(m.createdAt)}</small><div>{m.body}</div></li>)}</ul>
      {!closed && (
        <form onSubmit={(e) => (e.preventDefault(), a.run(async () => { await api("POST", `/v1/user/threads/${id}/messages`, { body }); setBody(""); reload(); }))}>
          <Field label="Reply"><textarea required rows={3} maxLength={4000} value={body} onChange={(e) => setBody(e.target.value)} /></Field>
          <button className="go buy" disabled={a.busy}>Send</button>
        </form>
      )}
      <p><button className="go" disabled={a.busy} onClick={() => a.run(async () => { await api("POST", `/v1/user/threads/${id}/${closed ? "reopen" : "close"}`, {}); reload(); })}>{closed ? "Reopen" : "Close conversation"}</button></p>
      {a.note}
    </div>
  );
}

const ARTICLES = [
  { q: "How do I get funds?", a: "Your desk is credited with 100,000 CRD, 100 SIM and 5,000 ORB when you finish onboarding step 3. The faucet on the dashboard tops an asset up while you hold less than its cap. Top-ups per day depend on your plan. All funds are simulated." },
  { q: "Why was my order rejected?", a: "Common reasons: price off the tick size, quantity off the lot size, notional below the market minimum, insufficient available funds (funds locked in open orders are reserved), or the market is halted. The order list shows the reject reason." },
  { q: "How do I use the API from a bot?", a: "Create a key under Security (needs a verified email), then send Authorization: Bearer cpsim_… to /v1. Use a unique clientOrderId per order so retries are safe. See Docs." },
  { q: "What does replay verification prove?", a: "It rebuilds the exchange from the command log twice (full replay, and snapshot plus tail) and checks both give the same SHA-256 state hash as the live engine. Your account, billing and support data are not part of that log." },
  { q: "Is billing real?", a: "No. Plans are simulated: cards are format-checked and discarded, invoices say paid (simulated), and nothing touches the exchange ledger. Plans differ by usage limits only." },
  { q: "I lost my authenticator", a: "Log in with a recovery code, then turn two-factor off and on again under Security." },
  { q: "How do I delete my account?", a: "Security, Danger zone. You confirm with your password. Your login, keys, billing and support data are removed. The simulated trading account stays in the append-only exchange log but is no longer linked to anyone." },
];

export function HelpPage() {
  const [q, setQ] = useState("");
  const { user } = useAuth();
  const hits = ARTICLES.filter((x) => `${x.q} ${x.a}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="page narrow">
      <h1>Help and support</h1>
      <p className="hint">{SIM_NOTE}</p>
      <Field label="Search help articles"><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="funds, API, replay…" /></Field>
      {hits.length === 0 && <p className="empty">No article matches. Open a conversation instead.</p>}
      {hits.map((h) => <details key={h.q} className="faq"><summary>{h.q}</summary><p>{h.a}</p></details>)}
      <h2>Still stuck?</h2>
      {user ? <Link to="/messages" className="go">Open a support conversation</Link> : <Link to="/login" className="go">Log in to contact support</Link>}
    </div>
  );
}
