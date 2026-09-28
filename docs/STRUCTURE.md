# Counterpoint: application structure record

> Update: email accounts, verification, optional 2FA, recovery, onboarding, simulated billing, sessions, support and account lifecycle were added later
> (see [USER_FLOW.md](USER_FLOW.md)). Rows below that say N/A for those items describe the original open-key design, which still exists beside them.

Applies `Ideas/Docs/App_Structure_Standard.md` to P2, the exchange simulator. The archetype is
**B (developer platform with a trading console) + D (engine/simulator)**. Every claim below points
at code in this repo. Anything marked N/A is absent on purpose, and the reason is given.

**Auth decision (one approach, standard §5.3/§7).** Accounts are simulated trading identities,
not people. There is no email and no password: an account is opened with a display name and gets
one 256-bit API key, shown once and stored only as SHA-256 (`apps/server/src/auth.ts`). The same
key authenticates the web UI, the REST API and the WebSocket, and it is what bots use. No personal
data is collected, which is why most identity sections are N/A rather than Adapt.

| Section | Status | Notes or reason |
|---|---|---|
| 1 Landing | Build | `apps/web/index.html` (served at `/`). It states the problem, features tied to real code, measured numbers, "Simulation" on the first screen, a primary CTA "Open the trading demo" (`/trade`) and a secondary CTA "Watch a session replay" (`/replay`). There are no testimonials, logos or user counts. |
| 2 Explore | Adapt | No signup is needed to look: `/trade` shows the live book, depth, trades and candles read-only, and `/replay` replays any window of the log. The reference bots (`npm run bots`) generate the activity. |
| 2 Pricing | N/A | Free portfolio simulator. Nothing is sold and no tier would be honest. |
| 2 About | Adapt | The landing footer and README "Status and limits" say who built it, why, and that it is a simulation and portfolio project. There is no separate `/about` page because it would repeat the README. |
| 2 Contact | Adapt | Repository issues and the README. No form, so there is no spam surface. There is no public remote yet; see README. |
| 2 Documentation | Build | `README.md` (quick start, concepts, known limits), `packages/engine/README.md` (engine API), `docs/api.md` (REST + WebSocket reference), `docs/architecture.md`, `docs/testing.md`, `docs/runbook.md`. |
| 3 Sign up / Log in | Adapt | "Open a simulated account" (display name only) and "Use an existing key" (`/account`, `SignInPanel`). Account creation is rate-limited per IP (`ACCOUNTS_PER_HOUR`), and failures are generic. |
| 4 Email verification | N/A | No email is collected. |
| 4 OTP | N/A | No sensitive real-world action exists. Every asset is simulated, and no second factor protects anything of value. |
| 4 OAuth | N/A | No third-party identity is needed for a simulated trading identity. Adding one would collect personal data for no benefit. |
| 4 Password recovery | N/A | No passwords. A lost key means opening a new simulated account; balances have no value. |
| 5 Onboarding | Adapt | The "first API call guide" is the starting funds (100,000 CRD, 100 SIM and 5,000 ORB) credited as logged deposits on account creation, so the first order works at once. The README has a curl quick start and the bot SDK has a three-line example. |
| 6 Main workspace | Build | `/trade`: order book (click a level to prefill), depth chart, 1m candles, trades tape, order entry (limit/market, GTC/IOC, buy/sell), open and closed orders with cancel and cancel-all, and balances (available and reserved). Each panel has empty, loading and error states. |
| 7 Dashboard | Adapt | The trade screen's header strip (last, bid, ask, spread, status, book seq) is the summary. `/v1/stats` exposes engine and writer metrics. |
| 7 Explore / Discover | N/A | There are two markets; a market selector covers discovery. |
| 7 Products / Services | N/A | Not a catalogue product. |
| 7 Projects / Workspace | Adapt | The core objects are the account's orders, fills and ledger (`/ledger`), all permission-checked: every query is scoped to the caller's account, and another account's order returns 404. |
| 7 Analytics / Reports | Adapt (benchmarks) | `bench/` plus `bench/results/` hold measured throughput and latency with the setup stated (README "Performance"), and `/v1/stats` reports live writer latency p50/p99. |
| 7 Notifications | Adapt | The private WebSocket channel `orders` pushes order and balance updates in real time. There is no inbox. |
| 7 Messages / Inbox | N/A | Users do not communicate. |
| 7 User profile | N/A | A simulated account has only a display name, shown on `/account`. |
| 8 Settings | N/A | No preferences change behaviour. |
| 8 Billing | N/A | Nothing is charged. The faucet (`POST /v1/faucet`, `/account`) is labelled simulated. |
| 8 Subscription | N/A | As above. |
| 8 Security settings | Adapt | API keys are hashed at rest, rate-limited per key, and redacted in request logs. Admin routes need `ADMIN_TOKEN` (constant-time compare). Key rotation is not built (see limits). |
| 8 Help and support | Adapt | README "Known limits" and `docs/runbook.md`. Issues are the support route. |
| 9 Logout | Adapt | "Sign out" removes the key from the browser and reconnects the feed unauthenticated. Keys are bearer credentials with no server session to invalidate. A server-side revoke is a listed limit. |
| 9 Deactivation | N/A | Nothing to pause: an idle simulated account costs nothing. |
| 9 Deletion | N/A | No personal data is stored. Account rows are part of an append-only, replayable log, so deleting them would break INV-7 by design. |

## Archetype D routes

| Route | Status |
|---|---|
| `/` | Landing (Build) |
| `/docs` | Adapt: the README and `docs/*.md` in the repository |
| `/playground` | Adapt: `/trade` (live) and `/replay` |
| `/benchmarks` | Adapt: README "Performance" and `bench/results/` |
| `/about` | Adapt: landing footer and README |

## Quality gates (standard §8) as they apply

- **Unauthorized access is blocked:**
  - `apps/server/test/api.test.ts`: 401 without a key, 404 on another account's order, admin token required.
  - `apps/server/test/ws.test.ts`: the private channel requires auth and carries only the caller's data.
- **Rate limits:** per key, or per IP when anonymous; account creation per IP; faucet per key (`api.test.ts` "returns 429").
- **Secrets:** only in env (`ADMIN_TOKEN`, `DATABASE_URL`). The API key is shown once and hashed. Logs redact `authorization`.
- **Honesty:** "Simulation" appears in the UI header badge, the landing first screen, every API response (`x-simulation: true` header and a `simulation: true` field on account routes), the README title and the footer.
