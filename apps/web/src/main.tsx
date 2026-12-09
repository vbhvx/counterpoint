import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, feed, getKey, setKey, useFeedStatus } from "./api";
import "./app.css";
import { AccountPage } from "./pages/Account";
import { LedgerPage } from "./pages/Ledger";
import { ReplayPage } from "./pages/Replay";
import { TradePage } from "./pages/Trade";

const ROUTES: Array<{ path: string; label: string }> = [
  { path: "/trade", label: "Trade" },
  { path: "/ledger", label: "Ledger" },
  { path: "/replay", label: "Replay" },
  { path: "/account", label: "Account" },
];

export function navigate(path: string): void {
  history.pushState(null, "", path);
  dispatchEvent(new PopStateEvent("popstate"));
}

function usePath(): string {
  const [p, setP] = useState(location.pathname);
  useEffect(() => {
    const on = () => setP(location.pathname);
    addEventListener("popstate", on);
    return () => removeEventListener("popstate", on);
  }, []);
  return p;
}

export interface Session {
  key: string | null;
  accountId: string | null;
  name: string | null;
  signIn(key: string): Promise<void>;
  signOut(): void;
}

function useSession(): Session {
  const [key, setK] = useState(getKey());
  const [me, setMe] = useState<{ accountId: string; name: string } | null>(null);
  useEffect(() => {
    if (!key) return setMe(null);
    api<{ accountId: string; name: string }>("GET", "/v1/me")
      .then(setMe)
      .catch(() => {
        setKey(null);
        setK(null);
      });
  }, [key]);
  return {
    key,
    accountId: me?.accountId ?? null,
    name: me?.name ?? null,
    async signIn(k) {
      setKey(k);
      await api("GET", "/v1/me").catch((e) => {
        setKey(null);
        throw e;
      });
      setK(k);
      feed.reauth();
    },
    signOut() {
      setKey(null);
      setK(null);
      feed.reauth();
    },
  };
}

function App() {
  const path = usePath();
  const session = useSession();
  const status = useFeedStatus();
  const page = path.startsWith("/ledger") ? "ledger" : path.startsWith("/replay") ? "replay" : path.startsWith("/account") ? "account" : "trade";
  useEffect(() => {
    document.title = `${ROUTES.find((r) => path.startsWith(r.path))?.label ?? "Trade"} · Counterpoint simulator`;
  }, [path]);
  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="top">
        <a className="brand" href="/">
          <img src="/favicon.svg" alt="" width={22} height={22} />
          Counterpoint
        </a>
        <span className="badge" title="Simulated funds only. Nothing here is real money.">
          Simulation
        </span>
        <nav aria-label="App">
          {ROUTES.map((r) => (
            <a
              key={r.path}
              href={r.path}
              aria-current={path.startsWith(r.path) || (r.path === "/trade" && page === "trade") ? "page" : undefined}
              onClick={(e) => {
                e.preventDefault();
                navigate(r.path);
              }}
            >
              {r.label}
            </a>
          ))}
        </nav>
        <span className={`dot ${status}`} title={`market data ${status}`} aria-label={`market data ${status}`} />
        <span className="who">{session.name ? `${session.name}` : "not signed in"}</span>
      </header>
      <main id="main">
        {page === "trade" && <TradePage session={session} />}
        {page === "ledger" && <LedgerPage session={session} />}
        {page === "replay" && <ReplayPage />}
        {page === "account" && <AccountPage session={session} />}
      </main>
      <footer className="foot">Simulated funds and invented markets. No real money, custody or keys. Portfolio project.</footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
