-- Wallet, transaction ledger and withdrawals (migration 024)
--
-- Money is stored as integer poisha (100 poisha = 1 BDT) to avoid
-- floating-point errors. Every balance change is a ledger row in
-- wallet_transactions applied in the same transaction as the balance
-- update (wallet row locked FOR UPDATE), so balances can never race
-- or double-spend. Withdrawals deduct immediately and stay `pending`
-- until an admin approves (completed) or rejects (refunded).
-- Credits currently come only from admin disbursements (earnings
-- payout operations); no automated earnings/payment rail exists yet.

CREATE TABLE IF NOT EXISTS wallets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  balance_poisha BIGINT NOT NULL DEFAULT 0 CHECK (balance_poisha >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('credit', 'debit')),
  category VARCHAR(30) NOT NULL CHECK (
    category IN ('withdrawal', 'refund', 'admin_credit')
  ),
  title VARCHAR(120) NOT NULL,
  amount_poisha BIGINT NOT NULL CHECK (amount_poisha > 0),
  balance_after_poisha BIGINT NOT NULL CHECK (balance_after_poisha >= 0),
  status VARCHAR(20) NOT NULL DEFAULT 'completed' CHECK (
    status IN ('pending', 'completed', 'rejected', 'failed')
  ),
  method VARCHAR(20) CHECK (method IS NULL OR method IN ('bkash', 'nagad', 'bank')),
  account_masked VARCHAR(32),
  reference_id UUID,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_user_created
  ON wallet_transactions (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_transactions_wallet_created
  ON wallet_transactions (wallet_id, created_at DESC);

CREATE TABLE IF NOT EXISTS withdrawal_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wallet_id UUID NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  transaction_id UUID REFERENCES wallet_transactions(id) ON DELETE SET NULL,
  method VARCHAR(20) NOT NULL CHECK (method IN ('bkash', 'nagad', 'bank')),
  amount_poisha BIGINT NOT NULL CHECK (amount_poisha > 0),
  account_number TEXT NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected')
  ),
  reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_user_created
  ON withdrawal_requests (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_status_created
  ON withdrawal_requests (status, created_at DESC);
