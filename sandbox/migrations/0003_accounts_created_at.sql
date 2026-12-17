-- The sandbox counts the accounts opened in the last hour and day, to cap
-- sign-ups across every server (the per-IP limit is per isolate).
CREATE INDEX accounts_created_at ON accounts (created_at);
