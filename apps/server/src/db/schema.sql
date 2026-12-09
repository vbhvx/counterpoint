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
