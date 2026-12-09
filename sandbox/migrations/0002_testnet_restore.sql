-- Recovery after a Stellar testnet reset, which removes every account on the
-- network. The clock funds the issuer again, then recreates each wallet with
-- the same key and mints back the USDC it held. One row per reset handled.
CREATE TABLE testnet_restores (
  id INTEGER PRIMARY KEY,
  -- funding (waiting for the issuer), restoring, done, or superseded when
  -- the network was reset again before the restore finished.
  status TEXT NOT NULL,
  detected_at INTEGER NOT NULL,
  funded_at INTEGER,
  finished_at INTEGER
);

-- One row per wallet and restore: pending, submitted, done or failed. A
-- wallet is minted back at most once per restore.
CREATE TABLE wallet_restores (
  restore_id INTEGER NOT NULL,
  address TEXT NOT NULL,
  status TEXT NOT NULL,
  amount TEXT,
  tx_hash TEXT,
  solo INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  submitted_at INTEGER,
  restored_at INTEGER,
  PRIMARY KEY (restore_id, address)
);
CREATE INDEX wallet_restores_status ON wallet_restores (restore_id, status);

-- The USDC a wallet held is read from its movements.
CREATE INDEX chain_ops_wallet ON chain_ops (wallet_address);
CREATE INDEX chain_ops_destination ON chain_ops (destination);
