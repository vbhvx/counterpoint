/** Public pages: Explore, Pricing, About, Contact, Docs. Each ends with a Sign up / Log in call to action. */
import { useState, type ReactNode } from "react";
import { api, type Market } from "../api";
import { useAuth } from "../auth";
import { Link, SIM_NOTE, useLoad } from "../ui";

function Cta() {
  const { user } = useAuth();
  return (
    <section className="cta panel" aria-label="Get started">
      <h2>{user ? "Back to your desk" : "Try it on simulated funds"}</h2>
      <p className="hint">{SIM_NOTE}</p>
      <div className="seg">
        {user ? (
          <Link to="/dashboard" className="go buy">
            Open dashboard
          </Link>
        ) : (
          <>
            <Link to="/signup" className="go buy">
              Sign up
            </Link>
            <Link to="/login" className="go">
              Log in
            </Link>
          </>
        )}
      </div>
    </section>
  );
}

function PublicPage({ title, lead, children }: { title: string; lead: string; children: ReactNode }) {
  return (
    <div className="page prose">
      <h1>{title}</h1>
      <p className="hint lead">{lead}</p>
      {children}
      <Cta />
    </div>
  );
}

interface Ticker {
  last: string | null;
  bestBid: string | null;
  bestAsk: string | null;
}
export function ExplorePage() {
  const { data, err } = useLoad(() => api<{ markets: Array<Market & { ticker: Ticker | null }> }>("GET", "/v1/markets"));
  return (
    <PublicPage title="Explore the markets" lead="Two invented spot markets run on one matching engine. Anyone can watch the book; trading needs an account.">
      {err && <p className="err">{err}</p>}
      <div className="cards">
        {(data?.markets ?? []).map((m) => (
          <article className="panel" key={m.symbol}>
            <h2>{m.symbol}</h2>
            <dl className="kv">
              <dt>Status</dt>
              <dd>{m.status}</dd>
              <dt>Last</dt>
              <dd>{m.ticker?.last ?? "–"}</dd>
              <dt>Bid / ask</dt>
              <dd>
                {m.ticker?.bestBid ?? "–"} / {m.ticker?.bestAsk ?? "–"}
              </dd>
              <dt>Tick, lot</dt>
              <dd>
                {m.tickSize}, {m.lotSize}
              </dd>
              <dt>Min notional</dt>
              <dd>
                {m.minNotional} {m.quote}
              </dd>
            </dl>
            <p>
              <Link to={`/trade?m=${m.symbol}`} className="link">
                Open the book
              </Link>
            </p>
          </article>
        ))}
        <article className="panel">
          <h2>Session replay</h2>
          <p className="hint">Step through any window of the command log and check that a rebuild from the log gives the same SHA-256 state hash.</p>
          <p>
            <Link to="/replay" className="link">
              Open replay
            </Link>
          </p>
        </article>
        <article className="panel">
          <h2>Smart order router</h2>
          <p className="hint">Quote a split of one order across several simulated venues, priced like the engine would.</p>
          <p>
            <Link to="/route" className="link">
              Open the router
            </Link>
          </p>
        </article>
      </div>
    </PublicPage>
  );
}

export const PLAN_COPY = [
  { key: "free", name: "Free", price: "$0", note: "For looking around and a first bot.", limits: ["1 API key", "3 faucet top-ups per day", "3 open support threads"] },
  { key: "trader", name: "Trader", price: "$9", note: "For a few bots on one desk.", limits: ["5 API keys", "20 faucet top-ups per day", "20 open support threads"] },
  { key: "desk", name: "Desk", price: "$29", note: "For many strategies.", limits: ["25 API keys", "200 faucet top-ups per day", "200 open support threads"] },
] as const;

export function PricingPage() {
  return (
    <PublicPage title="Pricing" lead="Plans differ by usage limits only. Every feature is on every plan. Billing is simulated: no card is charged and no money moves.">
      <div className="cards plans">
        {PLAN_COPY.map((p) => (
          <article className="panel plan" key={p.key}>
            <h2>{p.name}</h2>
            <p className="price">
              {p.price}
              <small> / month (simulated)</small>
            </p>
            <p className="hint">{p.note}</p>
            <ul>
              {p.limits.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
            <Link to={p.key === "free" ? "/signup" : `/signup?plan=${p.key}`} className={`go ${p.key === "trader" ? "buy" : ""}`}>
              {p.key === "free" ? "Start free" : `Choose ${p.name}`}
            </Link>
          </article>
        ))}
      </div>
      <p className="hint">Cards are only format-checked and discarded; the app keeps the brand, last four digits and expiry. Invoices are labelled "paid (simulated)". Billing never touches the exchange ledger.</p>
    </PublicPage>
  );
}

export function AboutPage() {
  return (
    <PublicPage title="About Counterpoint" lead="A simulated spot exchange, built to show how one stays correct under concurrency and crashes.">
      <h2>What it is</h2>
      <p>A double-entry ledger, a price-time order book, a matching engine and an ordered command log in Postgres. The log is the source of truth, and any state can be rebuilt from it and compared by hash.</p>
      <h2>Principles</h2>
      <ul>
        <li>Correct before fast: invariants are checked after every command in tests.</li>
        <li>Acknowledge only after a durable commit; retries are safe because client order ids are idempotent.</li>
        <li>Deterministic replay: the same log always gives the same state hash.</li>
        <li>Honest about being a simulation: invented assets, no real money, custody or market data.</li>
      </ul>
      <h2>Where your account fits</h2>
      <p>Email accounts, sessions, plans and support live beside the exchange, not inside it. They are never written to the replayed log, and simulated billing never touches the ledger. Your login links to one simulated trading account.</p>
    </PublicPage>
  );
}

export function ContactPage() {
  const [name, setName] = useState("");
  const [msg, setMsg] = useState("");
  const href = `mailto:hello@counterpoint.invalid?subject=${encodeURIComponent(`Counterpoint: message from ${name || "a visitor"}`)}&body=${encodeURIComponent(msg)}`;
  return (
    <PublicPage title="Contact" lead="This form opens your email app. Nothing is sent or stored by this site.">
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          location.href = href;
        }}
      >
        <label>
          Your name
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
        </label>
        <label>
          Message
          <textarea value={msg} onChange={(e) => setMsg(e.target.value)} rows={6} maxLength={2000} required />
        </label>
        <button className="go buy">Open in my email app</button>
      </form>
      <p className="hint">The address is a placeholder: this is a portfolio simulator without a public inbox. Signed-in users can open a thread under Help.</p>
    </PublicPage>
  );
}

export function DocsPage() {
  return (
    <PublicPage title="Documentation" lead="Short guides. The full reference lives in the repository under docs/.">
      <nav className="toc" aria-label="On this page">
        {["quick-start", "configuration", "authentication", "api", "deployment", "testing"].map((id) => (
          <a key={id} href={`#${id}`}>
            {id.replace("-", " ")}
          </a>
        ))}
      </nav>
      <h2 id="quick-start">Quick start</h2>
      <pre>{`npm install
eval "$(bash scripts/pg-local.sh start)"
npm run build
node apps/server/dist/main.js     # http://127.0.0.1:8080
npm run bots                      # demo activity`}</pre>
      <p>Sign up, finish the four onboarding steps (your simulated desk is credited with 100,000 CRD, 100 SIM and 5,000 ORB), then place an order on Trade.</p>
      <h2 id="configuration">Configuration</h2>
      <p>Environment variables: <code>DATABASE_URL</code>, <code>PORT</code>, <code>HOST</code>, <code>ADMIN_TOKEN</code>, <code>IDENTITY_SECRET</code> (required in production: peppers token hashes and encrypts authenticator secrets), <code>PUBLIC_URL</code> (links in emails), <code>RATE_LIMIT_PER_MIN</code>, <code>ACCOUNTS_PER_HOUR</code>, <code>LOG_MAIL=0</code>.</p>
      <h2 id="authentication">Authentication</h2>
      <p>Web: email and password, an HttpOnly session cookie, optional authenticator, emailed or recovery codes. Bots: <code>Authorization: Bearer cpsim_…</code>. Create keys under Security (verified email needed), or use the open demo account (<code>POST /v1/accounts</code>) that needs no email. Mail is never sent: in development it lands in <code>GET /v1/dev/mail</code>.</p>
      <h2 id="api">API reference</h2>
      <p>REST under <code>/v1</code> and a WebSocket feed at <code>/v1/ws</code>: markets, book, trades, candles, orders, fills, ledger, faucet, replay. Prices and quantities are decimal strings. See <code>docs/api.md</code>.</p>
      <h2 id="deployment">Deployment</h2>
      <p>None is hosted. The server serves the built web app and needs Postgres 16 and Node 20.11 or newer. See <code>docs/runbook.md</code>.</p>
      <h2 id="testing">Testing</h2>
      <p><code>npm test</code> runs engine tests (including property and replay tests) and the server suites, which need <code>TEST_DATABASE_URL</code> pointing at a throwaway Postgres. See <code>docs/testing.md</code>.</p>
    </PublicPage>
  );
}
