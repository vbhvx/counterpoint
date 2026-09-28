# Counterpoint user flow

Counterpoint follows the "Rivet" flow (landing, public pages, sign up, verification, optional two-factor, 4-step
onboarding, dashboard, sections, settings, simulated billing, security, help, lifecycle) adapted to an exchange
simulator. **Everything here is a simulation: balances, orders and billing are invented. No real money, custody or trading.**
The UI says so in the header badge, footer, signup, onboarding, billing and help.

## The simulation boundary (what the flow may and may not touch)

- **Identity data is outside the replayed log.** `users`, `user_sessions`, `auth_tokens`, `recovery_codes`,
  `user_api_keys`, `subscriptions`, `payment_cards`, `invoices`, `usage_events`, `notifications`, `support_*`,
  `activity_events` and `dev_emails` are plain tables (schema version 2, additive in `apps/server/src/db/schema.sql`).
  No command is written for them and the engine, writer, ledger and event log do not read them. Replay and state hashes are unaffected
  (`account-flow.test.ts` checks the state hash is identical across billing operations and that `POST /v1/replay/verify` still passes).
- **A user links to trading by reference only:** `users.account_id -> accounts.id`. The trading account is created in onboarding step 3
  with the same logged `CreateAccount` and `Deposit` commands the open demo flow uses (no API key hash on the account itself).
- **Billing is simulated and never touches the ledger.** No billing code imports the writer or ledger. Cards are Luhn-checked and discarded
  (brand, last four, expiry kept). Invoices read "paid (simulated)".
- **The open demo flow stays.** `POST /v1/accounts` (name only, returns a `cpsim_` key once) still works for bots and tests, and the web
  `/account` page keeps the demo-account form. Bearer keys are unchanged.

## Noun mapping

| Rivet | Counterpoint |
|---|---|
| workspace | trading desk (a simulated trading account, named in onboarding step 3) |
| Explore (templates) | Explore: the two markets with live ticker, plus replay and router |
| Products (add-ons) | dropped (plans differ by usage limits only) |
| Projects | Orders (list, cancel) and the existing Trade, Portfolio, Router, Ledger, Replay pages |
| Analytics | Portfolio risk and Replay (existing); no API request log |
| Files | dropped (nothing to store) |
| starter kit, deployments | dropped; checklist items are faucet, first order, API key, verify a replay |
| Notifications, Messages, Profile | built (support threads are canned: no one reads them) |

## Routes (web, served from `app.html`)

Public: `/explore`, `/pricing` (Free $0, Trader $9, Desk $29, buttons go to `/signup?plan=`), `/about`, `/contact` (mailto only), `/docs`.
Guest only: `/login`, `/signup`, `/forgot-password`, `/reset-password?token=`, `/verify-otp`. Open: `/verify-email?token=`, and the trading demo
(`/trade`, `/replay`, `/route`, `/account`) which stays readable when logged out.
Protected: `/onboarding`, `/dashboard`, `/orders`, `/portfolio`, `/ledger`, `/notifications`, `/messages[/:id]`, `/profile`, `/settings`, `/billing`, `/security`, `/help`.
Landing `/` is the static page; signed-in visitors are redirected to `/dashboard` by the server.

## Flow

1. **Sign up** (`POST /v1/auth/signup`): name (optional), email, password (8+, not common). A plan banner shows when coming from Pricing; a paid plan starts on a simulated card.
   Signed in at once; verification mail does not block. Dev mail is recorded in `dev_emails` and readable at `GET /v1/dev/mail?to=` (non-production only). Nothing is sent.
2. **Log in** (`POST /v1/auth/login`): generic failure for wrong password and unknown email (a dummy hash is checked so timing matches). A deactivated account answers
   `403 DEACTIVATED` only after the right password; the client then offers "Reactivate and log in". After login: `?next=` (same-site paths only), else dashboard, else onboarding.
3. **Email verification** (`POST /v1/auth/verify-email`, link valid 24 h, single use). A banner offers resend. Required for API keys and for emailed codes.
4. **Two-factor** (optional, set up under Security, never at signup): after the password, `POST /v1/auth/2fa` accepts an authenticator code (own RFC 6238 TOTP, each time step usable once),
   an emailed 6-digit code (10 min, single use) or a recovery code (8 codes, single use). Failed attempts: 5 per 10 minutes per user.
5. **OAuth**: not configured in this build, so no Google/GitHub buttons. Nothing to test.
6. **Password recovery**: `POST /v1/auth/forgot` answers identically for unknown emails; link valid 1 h, single use; resetting signs out every session.
7. **Onboarding** (forced until finished, server-saved): 1 Profile (name, organization, role); 2 Preferences (theme, default market, notifications);
   3 Initial setup (desk name, region label, environment) which creates the simulated trading account and credits 100,000 CRD, 100 SIM, 5,000 ORB; 4 Launch checklist
   (create desk, verify email, faucet top-up, first order, API key, verify a replay). Steps unlock in order; "Finish" needs step 3.
8. **Dashboard**: counts (open orders, fills, unread notifications, open conversations, API keys), quick actions, the Get started checklist with a faucet box, plan usage meters, balances, recent activity.
9. **Account**: Settings (profile, language, time zone, theme, notifications, desk), Billing (plan, upgrade/downgrade, cancel or resume at period end, cards, invoices), Security (2FA, recovery codes,
   change password, sessions with revoke, API keys, danger zone), Help (searchable articles, support threads under Messages).
10. **Lifecycle**: Log out revokes the session on the server. Deactivate (password) signs out everywhere, stops API keys, keeps data, login offers reactivation (keys return).
    Delete (password) removes the user, sessions, keys, billing and support rows permanently. **The simulated trading account stays in the append-only exchange log, unlinked**, because deleting it would break replay.

## Rules

| Rule | Where it is enforced |
|---|---|
| Logged-out on a protected page -> login, then back | `apps/web/src/guards.ts` `redirectFor` (`?next=`, `safeNext`); API answers 401 |
| Unfinished onboarding redirects every app page | `redirectFor` (trading pages too once signed in; public pages and `/verify-email` exempt) |
| Logged-in on login/signup/recovery -> dashboard | `redirectFor` |
| Unknown address -> dashboard (in) / login (out) | server serves `app.html` for unknown extensionless GETs (files and `/v1/*` still 404); `redirectFor` decides |
| API keys and emailed codes need a verified email | `Identity.requireVerified` in `createApiKey` and `setEmailOtp` |
| Destructive actions need the password | `Identity.confirmPassword`: deactivate, delete, turn off 2FA, recovery codes, emailed-code toggle, change password |

## Security notes

- Passwords: scrypt (N=16384, r=8, p=1). Session, verification, reset, challenge and emailed-code tokens, recovery codes and API keys are stored only as SHA-256 digests (peppered with `IDENTITY_SECRET` except API keys, which keep the existing plain SHA-256 so old and new keys match); the authenticator secret is AES-256-GCM encrypted.
- Sessions are server-side rows referenced by an HttpOnly, SameSite=Lax cookie (`cp_session`, Secure in production or behind https). They can be listed and revoked; password reset, change (others) and deactivation revoke them.
- CSRF: SameSite=Lax plus a same-origin check (Origin or Referer must match Host) on every state-changing request that relies on the cookie, and on `/v1/auth/*` and `/v1/user*` whenever a browser sends Origin. Bearer-key requests are exempt. The WebSocket `auth` with `session: true` checks the upgrade Origin.
- A signed-in user trades through the cookie (no key in the browser); the REST `auth` hook accepts a Bearer key first and the session cookie otherwise.
- Rate limits (login by IP and email, signup, forgot, reset, 2FA, resend, support, password confirmations) are **in process memory**: fine for one instance, use a shared store for several. They can be switched off in tests (`app.limiter.enabled`).
- `IDENTITY_SECRET` is required when `NODE_ENV=production`; otherwise a fixed development secret is used.

## Plans (usage limits only)

| | Free | Trader ($9) | Desk ($29) |
|---|---|---|---|
| API keys | 1 | 5 | 25 |
| Faucet top-ups per 24 h (user-linked keys and sessions) | 3 | 20 | 200 |
| Open support threads | 3 | 20 | 200 |

Downgrades are refused while usage exceeds the lower plan. Order rates and market access are not gated. The open demo keys are not limited.

## Deviations

- Routes are top-level (`/dashboard`, ...), not under `/app/`, matching the existing app.
- Landing, Explore, About and the rest are React pages in `app.html`, not static HTML; the landing page stays static.
- `/account` stays as "Faucet and demo key" (open demo flow); account settings are at `/settings`.
- Sections dropped or adapted: see the noun mapping. No QR image for the authenticator (setup key and `otpauth://` link are shown). No in-app dev-mail page (JSON at `/v1/dev/mail`).
- The desk name cannot be renamed after step 3 (it is in the exchange log).
- Language and time zone are saved but the UI is English only. Theme (light/dark/system) is applied.
- No browser (Playwright) tests: the repo has no e2e setup. Route rules are a pure function (`guards.ts`) tested directly; the API flow is tested with Fastify `inject` against a real Postgres.

## Running the tests

```bash
eval "$(bash scripts/pg-local.sh start)"      # or any throwaway Postgres; tests WIPE the database
npm test                                      # engine + server (includes account-flow and web-rules suites)
npm run typecheck && npm run build
```

`TEST_DATABASE_URL` must point at a disposable database (never the real one).
New suites: `apps/server/test/account-flow.test.ts` (signup, verification, 2FA, recovery, onboarding, sessions, CSRF, cookie trading and WebSocket, API keys, billing
leaves the log and hash unchanged, deactivation, deletion, rate limits, determinism) and `apps/server/test/web-rules.test.ts` (the route rules and the server fallback).
