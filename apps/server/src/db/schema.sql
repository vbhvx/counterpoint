-- Counterpoint schema. Simulated funds only.
--
-- Source of truth: `commands` (ordered, gap-free, append-only). Everything else is a projection
-- written by the single writer in the SAME transaction as the commands that produced it, so a
-- crash can never leave the log and the projections disagreeing.

CREATE TABLE IF NOT EXISTS schema_version (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());

CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END $$;

-- The ordered command log. seq is assigned by the writer: contiguous, no gaps.
CREATE TABLE IF NOT EXISTS commands (
  seq         bigint PRIMARY KEY CHECK (seq > 0),
  ts_ms       bigint NOT NULL,
  type        text   NOT NULL,
  account_id  text,
  payload     jsonb  NOT NULL
);
CREATE INDEX IF NOT EXISTS commands_account_idx ON commands (account_id, seq);

-- Events produced by applying commands. eventSeq is global and gap-free.
CREATE TABLE IF NOT EXISTS events (
  seq          bigint PRIMARY KEY,
  command_seq  bigint NOT NULL REFERENCES commands (seq),
  market       text,
  type         text   NOT NULL,
  payload      jsonb  NOT NULL,
  ts_ms        bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS events_market_idx ON events (market, seq);
CREATE INDEX IF NOT EXISTS events_command_idx ON events (command_seq);

-- Engine snapshots for fast recovery: restore, verify hash, replay the tail.
CREATE TABLE IF NOT EXISTS snapshots (
  seq         bigint PRIMARY KEY,
  state_hash  text   NOT NULL,
  state       jsonb  NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Accounts. The API key is stored only as a SHA-256 digest.
CREATE TABLE IF NOT EXISTS accounts (
  id            text PRIMARY KEY,
  name          text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('human', 'bot', 'system')),
  api_key_hash  text UNIQUE,
  created_seq   bigint NOT NULL REFERENCES commands (seq),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS markets (
  symbol        text PRIMARY KEY,
  base          text NOT NULL,
  quote         text NOT NULL,
  base_scale    numeric(38,0) NOT NULL CHECK (base_scale > 0),
  tick_size     numeric(38,0) NOT NULL CHECK (tick_size > 0),
  lot_size      numeric(38,0) NOT NULL CHECK (lot_size > 0),
  min_notional  numeric(38,0) NOT NULL CHECK (min_notional >= 0),
  status        text NOT NULL CHECK (status IN ('open', 'halted', 'closed')),
  base_decimals  int NOT NULL,
  quote_decimals int NOT NULL
);

-- User balances (projection of the ledger). Constraints mirror INV-2.
CREATE TABLE IF NOT EXISTS balances (
  account_id  text NOT NULL REFERENCES accounts (id),
  asset       text NOT NULL,
  available   numeric(38,0) NOT NULL CHECK (available >= 0),
  reserved    numeric(38,0) NOT NULL CHECK (reserved >= 0),
  updated_seq bigint NOT NULL,
  PRIMARY KEY (account_id, asset)
);

-- Double-entry ledger. Append-only.
CREATE TABLE IF NOT EXISTS ledger_transactions (
  id           bigint PRIMARY KEY,
  command_seq  bigint NOT NULL REFERENCES commands (seq),
  kind         text   NOT NULL,
  ref          text   NOT NULL,
  ts_ms        bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id              bigserial PRIMARY KEY,
  tx_id           bigint NOT NULL REFERENCES ledger_transactions (id),
  ledger_account  text   NOT NULL,
  account_id      text,
  bucket          text CHECK (bucket IN ('available', 'reserved')),
  asset           text   NOT NULL,
  amount          numeric(38,0) NOT NULL CHECK (amount <> 0)
);
CREATE INDEX IF NOT EXISTS ledger_entries_tx_idx ON ledger_entries (tx_id);
CREATE INDEX IF NOT EXISTS ledger_entries_account_idx ON ledger_entries (account_id, tx_id DESC);

CREATE TABLE IF NOT EXISTS orders (
  id               bigint PRIMARY KEY,
  account_id       text NOT NULL, -- no FK: a rejected order for an unknown account is still logged
  client_order_id  text NOT NULL,
  symbol           text NOT NULL,
  side             text NOT NULL CHECK (side IN ('buy', 'sell')),
  type             text NOT NULL CHECK (type IN ('limit', 'market')),
  tif              text NOT NULL CHECK (tif IN ('GTC', 'IOC')),
  price            numeric(38,0),
  qty              numeric(38,0) NOT NULL,
  remaining        numeric(38,0) NOT NULL,
  filled           numeric(38,0) NOT NULL,
  reserved         numeric(38,0) NOT NULL CHECK (reserved >= 0),
  state            text NOT NULL CHECK (state IN ('NEW', 'PARTIAL', 'FILLED', 'CANCELED', 'REJECTED')),
  reject_reason    text,
  cancel_reason    text,
  created_seq      bigint NOT NULL,
  updated_seq      bigint NOT NULL,
  ts_ms            bigint NOT NULL,
  UNIQUE (account_id, client_order_id),
  CHECK (remaining >= 0 AND remaining <= qty)
);
CREATE INDEX IF NOT EXISTS orders_account_idx ON orders (account_id, id DESC);
CREATE INDEX IF NOT EXISTS orders_open_idx ON orders (account_id) WHERE state IN ('NEW', 'PARTIAL');

CREATE TABLE IF NOT EXISTS trades (
  id               bigint PRIMARY KEY,
  symbol           text NOT NULL,
  price            numeric(38,0) NOT NULL CHECK (price > 0),
  qty              numeric(38,0) NOT NULL CHECK (qty > 0),
  buy_order_id     bigint NOT NULL REFERENCES orders (id),
  sell_order_id    bigint NOT NULL REFERENCES orders (id),
  buy_account_id   text NOT NULL,
  sell_account_id  text NOT NULL,
  maker_order_id   bigint NOT NULL,
  taker_side       text NOT NULL,
  seq              bigint NOT NULL REFERENCES commands (seq),
  ts_ms            bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS trades_symbol_idx ON trades (symbol, id DESC);
CREATE INDEX IF NOT EXISTS trades_buy_acct_idx ON trades (buy_account_id, id DESC);
CREATE INDEX IF NOT EXISTS trades_sell_acct_idx ON trades (sell_account_id, id DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['commands', 'events', 'ledger_transactions', 'ledger_entries', 'trades'] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I_append_only ON %I', t, t);
    EXECUTE format('CREATE TRIGGER %I_append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION forbid_mutation()', t, t);
  END LOOP;
END $$;

INSERT INTO schema_version (version) VALUES (1) ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------------------------
-- Identity (schema version 2, additive). Email accounts, sessions, billing and support.
--
-- These tables are NOT part of the replayed log: nothing here is read by the engine or the writer,
-- and no command is written for them, so replay and state hashes are unaffected. A user is linked
-- to a simulated trading account only by reference (users.account_id -> accounts.id). Billing rows
-- are simulated and never touch the ledger.
-- ---------------------------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id                text PRIMARY KEY,
  email             text NOT NULL,
  name              text NOT NULL DEFAULT '',
  password_hash     text NOT NULL,
  email_verified_at timestamptz,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deactivated')),
  organization      text NOT NULL DEFAULT '',
  role              text NOT NULL DEFAULT '',
  language          text NOT NULL DEFAULT 'en',
  timezone          text NOT NULL DEFAULT 'UTC',
  theme             text NOT NULL DEFAULT 'system' CHECK (theme IN ('system', 'light', 'dark')),
  default_market    text NOT NULL DEFAULT 'SIM-CRD',
  notify_orders     boolean NOT NULL DEFAULT true,
  notify_product    boolean NOT NULL DEFAULT false,
  workspace_name    text NOT NULL DEFAULT '',
  region            text NOT NULL DEFAULT '',
  environment       text NOT NULL DEFAULT 'sandbox',
  account_id        text REFERENCES accounts (id),
  onboarding_step   int NOT NULL DEFAULT 1,
  onboarded_at      timestamptz,
  totp_secret_enc   text,
  totp_enabled      boolean NOT NULL DEFAULT false,
  totp_last_step    bigint NOT NULL DEFAULT 0,
  email_otp_enabled boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_idx ON users (lower(email));

CREATE TABLE IF NOT EXISTS user_sessions (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  ip          text,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX IF NOT EXISTS user_sessions_user_idx ON user_sessions (user_id);

-- Single-use tokens: email verification, password reset, login challenges, emailed codes.
CREATE TABLE IF NOT EXISTS auth_tokens (
  id          bigserial PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind        text NOT NULL,
  token_hash  text NOT NULL,
  meta        jsonb NOT NULL DEFAULT '{}',
  attempts    int NOT NULL DEFAULT 0,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_tokens_lookup_idx ON auth_tokens (kind, token_hash);

CREATE TABLE IF NOT EXISTS recovery_codes (
  id         bigserial PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  used_at    timestamptz
);
CREATE INDEX IF NOT EXISTS recovery_codes_user_idx ON recovery_codes (user_id);

-- Extra API keys for a user's trading account (several, revocable). Only the digest is stored.
CREATE TABLE IF NOT EXISTS user_api_keys (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  account_id  text NOT NULL REFERENCES accounts (id),
  name        text NOT NULL,
  key_hash    text NOT NULL UNIQUE,
  prefix      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at  timestamptz
);
CREATE INDEX IF NOT EXISTS user_api_keys_user_idx ON user_api_keys (user_id);

-- Simulated billing. No money moves and nothing here is linked to the ledger.
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id               text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  plan                  text NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'trader', 'desk')),
  period_start          timestamptz NOT NULL DEFAULT now(),
  period_end            timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  cancel_at_period_end  boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS payment_cards (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  brand       text NOT NULL,
  last4       text NOT NULL,
  exp_month   int NOT NULL,
  exp_year    int NOT NULL,
  is_default  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS invoices (
  id            bigserial PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  number        text NOT NULL,
  plan          text NOT NULL,
  amount_cents  int NOT NULL,
  status        text NOT NULL DEFAULT 'paid (simulated)',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS usage_events (
  id         bigserial PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_events_user_idx ON usage_events (user_id, kind, created_at);

CREATE TABLE IF NOT EXISTS notifications (
  id         bigserial PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  title      text NOT NULL,
  body       text NOT NULL DEFAULT '',
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, id DESC);

CREATE TABLE IF NOT EXISTS support_threads (
  id         bigserial PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  subject    text NOT NULL,
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS support_messages (
  id         bigserial PRIMARY KEY,
  thread_id  bigint NOT NULL REFERENCES support_threads (id) ON DELETE CASCADE,
  author     text NOT NULL CHECK (author IN ('user', 'support')),
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activity_events (
  id         bigserial PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  kind       text NOT NULL,
  detail     text NOT NULL DEFAULT '',
  ip         text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activity_events_user_idx ON activity_events (user_id, id DESC);

-- Development mail outbox. Nothing is ever sent.
CREATE TABLE IF NOT EXISTS dev_emails (
  id         bigserial PRIMARY KEY,
  to_email   text NOT NULL,
  subject    text NOT NULL,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dev_emails_to_idx ON dev_emails (lower(to_email), id DESC);

INSERT INTO schema_version (version) VALUES (2) ON CONFLICT DO NOTHING;
