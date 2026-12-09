-- TroqPay sandbox: everything the API stores. Amounts are decimal strings;
-- times are Unix milliseconds. The rowid orders lists (newest first).

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  country TEXT NOT NULL,
  status TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  first_call_at INTEGER,
  first_deposit_completed_at INTEGER,
  first_webhook_ok_at INTEGER
);
CREATE INDEX accounts_email ON accounts (email);
CREATE UNIQUE INDEX accounts_wallet ON accounts (wallet_address);

-- Custodial testnet wallets. A wallet is created ahead of time (pool) and
-- assigned to an account when the account is created.
CREATE TABLE wallets (
  address TEXT PRIMARY KEY,
  secret_enc TEXT NOT NULL,
  status TEXT NOT NULL,
  account_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX wallets_free ON wallets (status, account_id);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  last_four TEXT NOT NULL,
  scopes TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE quotes (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  rail TEXT NOT NULL,
  recipient_id TEXT,
  source_currency TEXT NOT NULL,
  source_amount TEXT NOT NULL,
  target_currency TEXT NOT NULL,
  target_amount TEXT NOT NULL,
  rate TEXT NOT NULL,
  fee TEXT NOT NULL,
  extra TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE deposits (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL,
  rail TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount TEXT NOT NULL,
  fee TEXT,
  rate TEXT,
  credited_amount TEXT,
  fee_usdc TEXT,
  sender TEXT,
  instructions TEXT,
  stellar_tx_hash TEXT,
  quote_id TEXT,
  metadata TEXT NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  completed_at INTEGER,
  due_at INTEGER,
  scenario TEXT,
  reviewed INTEGER NOT NULL DEFAULT 0,
  settle_op_id TEXT,
  external_ref TEXT UNIQUE
);
CREATE INDEX deposits_account ON deposits (account_id);
CREATE INDEX deposits_due ON deposits (due_at);
CREATE INDEX deposits_settle ON deposits (settle_op_id);

CREATE TABLE recipients (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  currency TEXT NOT NULL,
  country TEXT,
  relationship TEXT NOT NULL,
  status TEXT NOT NULL,
  own_account_verified INTEGER NOT NULL,
  details TEXT NOT NULL,
  account_mask TEXT,
  bank_name TEXT,
  pix_key_type TEXT,
  stellar_address TEXT,
  stellar_memo TEXT,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX recipients_account ON recipients (account_id);

CREATE TABLE payouts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  rail TEXT NOT NULL,
  quote_id TEXT,
  source_amount TEXT NOT NULL,
  target_amount TEXT NOT NULL,
  target_currency TEXT NOT NULL,
  rate TEXT NOT NULL,
  fee TEXT NOT NULL,
  purpose TEXT,
  stellar_tx_hash TEXT,
  failure TEXT,
  metadata TEXT NOT NULL,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  due_at INTEGER,
  scenario TEXT,
  reviewed INTEGER NOT NULL DEFAULT 0,
  chain_op_id TEXT,
  refund_op_id TEXT
);
CREATE INDEX payouts_account ON payouts (account_id);
CREATE INDEX payouts_due ON payouts (due_at);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  direction TEXT NOT NULL,
  amount TEXT NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,
  description TEXT NOT NULL,
  counterparty TEXT,
  resource_type TEXT,
  resource_id TEXT,
  fee_of TEXT,
  stellar_tx_hash TEXT,
  receipt_available INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX transactions_account ON transactions (account_id);
CREATE INDEX transactions_resource ON transactions (resource_type, resource_id);

CREATE TABLE webhook_endpoints (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  url TEXT NOT NULL,
  events TEXT NOT NULL,
  description TEXT,
  enabled INTEGER NOT NULL,
  secret TEXT NOT NULL,
  previous_secret TEXT,
  previous_secret_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER
);
CREATE INDEX webhook_endpoints_account ON webhook_endpoints (account_id);

-- body is the exact JSON every delivery of the event sends.
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX events_account ON events (account_id);

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  response_status INTEGER,
  request_headers TEXT,
  request_body TEXT,
  created_at INTEGER NOT NULL,
  next_attempt_at INTEGER
);
CREATE INDEX deliveries_event ON deliveries (event_id);
CREATE INDEX deliveries_due ON deliveries (status, next_attempt_at);

CREATE TABLE idempotency (
  account_id TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  response_status INTEGER,
  response_body TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, key)
);

-- Money movements on the chain. Offline mode settles them at once with a
-- simulated hash; testnet mode batches them into transactions.
CREATE TABLE chain_ops (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  account_id TEXT,
  wallet_address TEXT,
  destination TEXT,
  amount TEXT,
  memo TEXT,
  role TEXT NOT NULL,
  resource_id TEXT,
  status TEXT NOT NULL,
  tx_hash TEXT,
  solo INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  submitted_at INTEGER
);
CREATE INDEX chain_ops_status ON chain_ops (status);

CREATE TABLE clock_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
