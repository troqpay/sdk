-- Sandbox accounts with no API call for 90 days are deleted with their keys,
-- history and test wallet. An API call writes last_call_at at most once a
-- day. Accounts opened before this migration get 90 days from now.
ALTER TABLE accounts ADD COLUMN last_call_at INTEGER;
UPDATE accounts SET last_call_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000;
CREATE INDEX accounts_last_call ON accounts (last_call_at);

-- The deletion looks rows up by account.
CREATE INDEX api_keys_account ON api_keys (account_id);
CREATE INDEX quotes_account ON quotes (account_id);
CREATE INDEX deliveries_account ON deliveries (account_id);
CREATE INDEX chain_ops_account ON chain_ops (account_id);
