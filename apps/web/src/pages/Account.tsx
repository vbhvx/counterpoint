import { useState } from "react";
import { api, ApiError, type Balance } from "../api";
import { navigate } from "../nav";
import { useAuth } from "../auth";
import type { Session } from "../main";

export function SignInPanel({ session, compact = false }: { session: Session; compact?: boolean }) {
  const [name, setName] = useState("");
  const [key, setKeyInput] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const open = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api<{ apiKey: string }>("POST", "/v1/accounts", { name: name.trim() || "trader" });
      setCreated(r.apiKey);
      await session.signIn(r.apiKey);
    } catch (e2) {
      setErr(e2 instanceof ApiError ? `${e2.code}: ${e2.message}` : "Could not reach the server");
    } finally {
      setBusy(false);
    }
  };
  const useKey = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try {
      await session.signIn(key.trim());
    } catch {
      setErr("That key was not recognised.");
    }
  };
  return (
    <div className="signin">
      <form onSubmit={open}>
        {!compact && <h2>Open a demo account (no email)</h2>}
        <p className="hint">
          Want a full account with email, API keys and billing? <a href="/signup">Sign up</a> or <a href="/login">log in</a>.
        </p>
        <p className="hint">You get 100,000 CRD, 100 SIM and 5,000 ORB in simulated funds. No email, no real money. The key is the only credential, so keep it.</p>
        <label>
          Display name
          <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="trader" />
        </label>
        <button className="go buy" disabled={busy}>
          {busy ? "Opening…" : "Open account"}
        </button>
      </form>
      {created && (
        <p className="ok" role="status">
          Your API key (shown once, also usable by bots): <code>{created}</code>
        </p>
      )}
      {!compact && (
        <form onSubmit={useKey}>
          <h2>Use an existing key</h2>
          <label>
            API key
            <input value={key} onChange={(e) => setKeyInput(e.target.value)} placeholder="cpsim_…" autoComplete="off" />
          </label>
          <button className="go">Sign in</button>
        </form>
      )}
      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}

export function AccountPage({ session }: { session: Session }) {
  const [msg, setMsg] = useState<string | null>(null);
  const { user, logout } = useAuth();
  if (!session.key) return <div className="page narrow"><SignInPanel session={session} /></div>;
  const faucet = async (asset: string) => {
    try {
      const r = await api<{ deposited: string; balances: Balance[] }>("POST", "/v1/faucet", { asset });
      setMsg(`Deposited ${r.deposited} ${asset} (simulated).`);
    } catch (e) {
      setMsg(e instanceof ApiError ? `${e.code}: ${e.message}` : "Failed");
    }
  };
  return (
    <div className="page narrow">
      <h1>{user ? "Faucet and demo key" : "Demo account"}</h1>
      <dl className="kv">
        <dt>Name</dt>
        <dd>{session.name}</dd>
        <dt>Account id</dt>
        <dd>
          <code>{session.accountId}</code>
        </dd>
      </dl>
      <h2>Simulated faucet</h2>
      <p className="hint">Tops an asset up while you hold less than the cap. Every deposit is a logged command and a balanced ledger transaction against <code>sys:issuance</code>.</p>
      <div className="seg">
        {["CRD", "SIM", "ORB"].map((a) => (
          <button key={a} type="button" onClick={() => faucet(a)}>
            Add {a}
          </button>
        ))}
      </div>
      {msg && <p role="status">{msg}</p>}
      <h2>Bots</h2>
      <p className="hint">
        {user ? (
          <>Create API keys under <a href="/security">Security</a> (verified email needed).</>
        ) : (
          <>Your API key works for the bot API too: <code>Authorization: Bearer cpsim_…</code>.</>
        )}{" "}
        Run the reference bots with <code>npm run bots</code>; see the README for the SDK.
      </p>
      <h2>{user ? "Log out" : "Sign out"}</h2>
      <p className="hint">{user ? "Ends this session on the server." : "Removes the key from this browser. Keep a copy if you want to come back to this account."}</p>
      <button type="button" className="go sell" onClick={() => (user ? void logout().then(() => navigate("/login", true)) : session.signOut())}>
        {user ? "Log out" : "Sign out"}
      </button>
    </div>
  );
}
