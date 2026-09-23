/**
 * Route rules for the app, as a pure function so they can be tested without a browser.
 *
 *  - logged-out user on a protected page -> login, then back (?next=)
 *  - unfinished onboarding -> every app page redirects to /onboarding
 *  - logged-in user on login/signup/recovery -> dashboard
 *  - unknown address -> dashboard (logged in) or login (logged out)
 */
export type Access = "public" | "guest" | "open" | "protected" | "onboarding" | "unknown";

const PUBLIC = ["/explore", "/pricing", "/about", "/contact", "/docs"];
const GUEST = ["/login", "/signup", "/forgot-password", "/reset-password", "/verify-otp"];
/** Readable while logged out (the trading demo), but part of the app once signed in. */
const OPEN = ["/trade", "/replay", "/route", "/account", "/bots", "/benchmarks"];
const PROTECTED = ["/dashboard", "/orders", "/portfolio", "/ledger", "/notifications", "/messages", "/profile", "/settings", "/billing", "/security", "/help"];

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`);
export function classify(path: string): Access {
  if (PUBLIC.some((b) => under(path, b))) return "public";
  if (GUEST.some((b) => under(path, b))) return "guest";
  if (under(path, "/verify-email")) return "open";
  if (under(path, "/onboarding")) return "onboarding";
  if (OPEN.some((b) => under(path, b))) return "open";
  if (PROTECTED.some((b) => under(path, b))) return "protected";
  return "unknown";
}

export interface AuthView {
  signedIn: boolean;
  onboarded: boolean;
}

/** Only same-site paths are allowed as a post-login destination. */
export function safeNext(next: string | null | undefined): string | null {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.includes("\\") || next.startsWith("/login") || next.startsWith("/signup")) return null;
  return next;
}

/** Returns the address to redirect to, or null to render the page. */
export function redirectFor(path: string, search: string, a: AuthView): string | null {
  const kind = classify(path);
  const here = `${path}${search}`;
  if (kind === "unknown") return a.signedIn ? "/dashboard" : "/login";
  if (kind === "public") return null;
  if (kind === "guest") return a.signedIn ? "/dashboard" : null;
  if (kind === "onboarding") {
    if (!a.signedIn) return `/login?next=${encodeURIComponent("/onboarding")}`;
    return a.onboarded ? "/dashboard" : null;
  }
  if (kind === "protected") {
    if (!a.signedIn) return `/login?next=${encodeURIComponent(here)}`;
    return a.onboarded ? null : "/onboarding";
  }
  // open pages: the verify link works at any time; the trading pages join the app once signed in
  if (under(path, "/verify-email")) return null;
  return a.signedIn && !a.onboarded ? "/onboarding" : null;
}
