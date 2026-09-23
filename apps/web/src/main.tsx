import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { api, feed, getKey, setKey, useFeedStatus } from "./api";
import "./app.css";
import { AuthProvider, useAuth } from "./auth";
import { classify, redirectFor } from "./guards";
import { navigate, useLocation } from "./nav";
import { AccountPage } from "./pages/Account";
import { ForgotPage, LoginPage, ResetPage, SignupPage, VerifyEmailPage, VerifyOtpPage } from "./pages/auth";
import { DashboardPage, OrdersPage } from "./pages/Dashboard";
import { HelpPage, MessagesPage, NotificationsPage } from "./pages/Inbox";
import { LedgerPage } from "./pages/Ledger";
import { OnboardingPage } from "./pages/Onboarding";
import { PortfolioPage } from "./pages/Portfolio";
import { AboutPage, ContactPage, DocsPage, ExplorePage, PricingPage } from "./pages/public";
import { ReplayPage } from "./pages/Replay";
import { RoutePage } from "./pages/Route";
import { BillingPage, ProfilePage, SecurityPage, SettingsPage } from "./pages/Settings";
import { TradePage } from "./pages/Trade";
import { Link, SIM_NOTE } from "./ui";

export { navigate };

const PUBLIC_NAV = [
  { path: "/explore", label: "Explore" },
  { path: "/pricing", label: "Pricing" },
  { path: "/about", label: "About" },
  { path: "/contact", label: "Contact" },
  { path: "/docs", label: "Docs" },
];
const APP_NAV = [
  { path: "/dashboard", label: "Dashboard" },
  { path: "/trade", label: "Trade" },
  { path: "/orders", label: "Orders" },
  { path: "/portfolio", label: "Portfolio" },
  { path: "/route", label: "Router" },
  { path: "/ledger", label: "Ledger" },
  { path: "/replay", label: "Replay" },
];
const DEMO_NAV = [
  { path: "/trade", label: "Trade" },
  { path: "/route", label: "Router" },
  { path: "/replay", label: "Replay" },
  { path: "/account", label: "Demo account" },
];

export interface Session {
  key: string | null;
  accountId: string | null;
  name: string | null;
  signIn(key: string): Promise<void>;
  signOut(): void;
}

/** A trading session is a demo API key kept in this browser, or the signed-in user's linked desk (cookie). */
function useSession(): Session {
  const { user, logout } = useAuth();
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
  useEffect(() => {
    if (user && key) {
      setKey(null);
      setK(null);
    }
  }, [user, key]);
  const linked = user?.accountId ? user : null;
  return {
    key: key ?? (linked ? "session" : null),
    accountId: linked?.accountId ?? me?.accountId ?? null,
    name: linked ? linked.workspaceName || linked.name : (me?.name ?? null),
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
      if (user) void logout();
      setKey(null);
      setK(null);
      feed.reauth();
    },
  };
}

function Banner() {
  const { user, refresh } = useAuth();
  const [msg, setMsg] = useState<string | null>(null);
  if (!user || user.emailVerified) return null;
  return (
    <div className="banner" role="status">
      Verify your email to create API keys. We sent a link to {user.email}.{" "}
      <button
        className="link"
        onClick={() =>
          api("POST", "/v1/user/resend-verification", {})
            .then(() => (setMsg("Sent. In development the mail is at /v1/dev/mail."), refresh()))
            .catch(() => setMsg("Could not resend. Try again later."))
        }
      >
        Resend
      </button>{" "}
      {msg}
    </div>
  );
}

function Shell({ path, minimal, children }: { path: string; minimal: boolean; children: React.ReactNode }) {
  const { user, logout } = useAuth();
  const status = useFeedStatus();
  const kind = classify(path);
  const showPublic = kind === "public" || kind === "guest" || (kind === "open" && path.startsWith("/verify-email"));
  const nav = showPublic ? PUBLIC_NAV : user ? APP_NAV : DEMO_NAV;
  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="top">
        <a className="brand" href={user ? "/dashboard" : "/"}>
          <img src="/favicon.svg" alt="" width={22} height={22} />
          Counterpoint
        </a>
        <span className="badge" title={SIM_NOTE}>
          Simulation
        </span>
        {!minimal && (
          <nav aria-label="Main">
            {nav.map((r) => (
              <Link key={r.path} to={r.path} className={path.startsWith(r.path) ? "cur" : undefined}>
                {r.label}
              </Link>
            ))}
          </nav>
        )}
        <span className={`dot ${status}`} title={`market data ${status}`} aria-label={`market data ${status}`} />
        {user ? (
          <details className="menu">
            <summary>{user.name || user.email}</summary>
            <div>
              {showPublic && <Link to="/dashboard">Dashboard</Link>}
              {[
                ["/notifications", "Notifications"],
                ["/messages", "Messages"],
                ["/profile", "Profile"],
                ["/settings", "Settings"],
                ["/billing", "Billing"],
                ["/security", "Security"],
                ["/help", "Help"],
                ["/account", "Faucet and demo key"],
              ].map(([to, label]) => (
                <Link key={to} to={to!}>
                  {label}
                </Link>
              ))}
              <button
                type="button"
                onClick={() => logout().then(() => navigate("/login", true))}
              >
                Log out
              </button>
            </div>
          </details>
        ) : (
          <span className="authlinks">
            <Link to="/login">Log in</Link>
            <Link to="/signup" className="go buy">
              Sign up
            </Link>
          </span>
        )}
      </header>
      <main id="main">
        <Banner />
        {children}
      </main>
      <footer className="foot">
        <span>{SIM_NOTE} Portfolio project.</span>{" "}
        <span className="footlinks">
          {PUBLIC_NAV.map((l) => (
            <Link key={l.path} to={l.path}>
              {l.label}
            </Link>
          ))}
        </span>
      </footer>
    </div>
  );
}

function Page({ path, session }: { path: string; session: Session }) {
  const is = (b: string) => path === b || path.startsWith(`${b}/`);
  if (is("/explore")) return <ExplorePage />;
  if (is("/pricing")) return <PricingPage />;
  if (is("/about")) return <AboutPage />;
  if (is("/contact")) return <ContactPage />;
  if (is("/docs")) return <DocsPage />;
  if (is("/login")) return <LoginPage />;
  if (is("/signup")) return <SignupPage />;
  if (is("/forgot-password")) return <ForgotPage />;
  if (is("/reset-password")) return <ResetPage />;
  if (is("/verify-email")) return <VerifyEmailPage />;
  if (is("/verify-otp")) return <VerifyOtpPage />;
  if (is("/onboarding")) return <OnboardingPage />;
  if (is("/dashboard")) return <DashboardPage />;
  if (is("/orders")) return <OrdersPage />;
  if (is("/notifications")) return <NotificationsPage />;
  if (is("/messages")) return <MessagesPage />;
  if (is("/profile")) return <ProfilePage />;
  if (is("/settings")) return <SettingsPage />;
  if (is("/billing")) return <BillingPage />;
  if (is("/security")) return <SecurityPage />;
  if (is("/help")) return <HelpPage />;
  if (is("/ledger")) return <LedgerPage session={session} />;
  if (is("/portfolio")) return <PortfolioPage session={session} />;
  if (is("/route")) return <RoutePage />;
  if (is("/replay")) return <ReplayPage />;
  if (is("/account")) return <AccountPage session={session} />;
  return <TradePage session={session} />;
}

function App() {
  const { path, search } = useLocation();
  const { loading, user } = useAuth();
  const session = useSession();
  const target = loading ? null : redirectFor(path, search, { signedIn: !!user, onboarded: !!user?.onboarding.done });
  useEffect(() => {
    if (target) navigate(target, true);
  }, [target]);
  useEffect(() => {
    const t = user?.theme;
    if (t && t !== "system") document.documentElement.dataset.theme = t;
    else delete document.documentElement.dataset.theme;
  }, [user?.theme]);
  useEffect(() => {
    const label = [...PUBLIC_NAV, ...APP_NAV, ...DEMO_NAV].find((r) => path.startsWith(r.path))?.label;
    document.title = `${label ?? "Counterpoint"} · Counterpoint simulator`;
  }, [path]);
  if (loading || target) return <div className="page"><p className="empty" role="status">Loading…</p></div>;
  return (
    <Shell path={path} minimal={path.startsWith("/onboarding")}>
      <Page path={path} session={session} />
    </Shell>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AuthProvider>
      <App />
    </AuthProvider>
  </StrictMode>,
);
