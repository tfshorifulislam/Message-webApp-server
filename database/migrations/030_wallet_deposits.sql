-- Manual bKash/Nagad wallet deposits (migration 030)
--
-- Users top up their existing Callink Wallet by sending money manually
-- via bKash/Nagad Send Money to a configured *personal* receiver
-- account, then submitting the transaction ID in the app. A deposit
-- request is stored as `pending` and NEVER credits the wallet. A Super
-- Admin later verifies the transaction against the actual bKash/Nagad
-- account statement and approves/rejects it (service layer in
-- wallet.deposit.service.ts); approval credits the wallet exactly once
-- with a `deposit` credit ledger row, atomically.
--
-- `payment_method_configs` holds the Super Admin-managed receiver
-- configuration (one row per method). No real payment numbers are
-- seeded: both methods start disabled with a NULL receiver number, and
-- the API only exposes methods that are enabled AND have a number.
-- Amount limits are optional poisha bounds (NULL = unconfigured);
-- the seeded defaults (৳10–৳50,000) are plain configuration values the
-- Super Admin can change in the database / future admin UI.
--
-- Amounts follow the existing wallet convention: integer poisha in
-- `amount_poisha` (mirrors `withdrawal_requests`); the API also returns
-- the BDT amount for display.
--
-- Rollback: DROP TABLE wallet_deposit_requests; DROP TABLE
-- payment_method_configs; restore wallet_transactions_category_check
-- without 'deposit'. This migration is idempotent
-- (CREATE TABLE IF NOT EXISTS / ON CONFLICT DO NOTHING / DROP CONSTRAINT
-- IF EXISTS), so it is safe to re-run.

-- The `deposit` ledger category joins the existing categories. It is
-- only written by the approval service, never at request creation.
ALTER TABLE wallet_transactions
  DROP CONSTRAINT IF EXISTS wallet_transactions_category_check;

ALTER TABLE wallet_transactions
  ADD CONSTRAINT wallet_transactions_category_check CHECK (
    category IN ('withdrawal', 'refund', 'admin_credit', 'ad_campaign', 'subscription', 'deposit')
  );

CREATE TABLE IF NOT EXISTS payment_method_configs (
  payment_method VARCHAR(20) PRIMARY KEY CHECK (
    payment_method IN ('bkash', 'nagad')
  ),
  receiver_number TEXT,
  account_type VARCHAR(20) NOT NULL DEFAULT 'personal',
  instructions TEXT,
  min_amount_poisha BIGINT CHECK (
    min_amount_poisha IS NULL OR min_amount_poisha > 0
  ),
  max_amount_poisha BIGINT CHECK (
    max_amount_poisha IS NULL OR max_amount_poisha > 0
  ),
  is_enabled BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO payment_method_configs (
  payment_method, receiver_number, account_type, instructions,
  min_amount_poisha, max_amount_poisha, is_enabled
)
VALUES
  (
    'bkash',
    NULL,
    'personal',
    '1. Open your bKash app
2. Tap "Send Money"
3. Enter the receiver number shown above
4. Enter the amount you want to deposit
5. Complete the transaction
6. Copy the transaction ID (TrxID)
7. Return to Callink
8. Enter the transaction ID below and submit your request.

Important: Send the money first, then submit this form.',
    1000,
    5000000,
    false
  ),
  (
    'nagad',
    NULL,
    'personal',
    '1. Open your Nagad app
2. Tap "Send Money"
3. Enter the receiver number shown above
4. Enter the amount you want to deposit
5. Complete the transaction
6. Copy the transaction ID (TrxID)
7. Return to Callink
8. Enter the transaction ID below and submit your request.

Important: Send the money first, then submit this form.',
    1000,
    5000000,
    false
  )
ON CONFLICT (payment_method) DO NOTHING;

-- One row per user-submitted deposit. `transaction_id` is stored
-- normalized (trimmed, whitespace removed, uppercased) and unique
-- across BOTH methods, so a TrxID can never be submitted twice.
CREATE TABLE IF NOT EXISTS wallet_deposit_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_poisha BIGINT NOT NULL CHECK (amount_poisha > 0),
  payment_method VARCHAR(20) NOT NULL CHECK (
    payment_method IN ('bkash', 'nagad')
  ),
  transaction_id VARCHAR(64) NOT NULL UNIQUE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected')
  ),
  rejection_reason TEXT,
  verified_by UUID REFERENCES users(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallet_deposit_requests_user_created
  ON wallet_deposit_requests (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_deposit_requests_status_created
  ON wallet_deposit_requests (status, created_at DESC);
