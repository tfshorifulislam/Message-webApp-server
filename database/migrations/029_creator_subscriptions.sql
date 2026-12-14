-- Paid Verified Creator Subscription (migration 029)
--
-- Creator subscriptions are purchased with the existing Callink Wallet
-- (৳150 / 30 days). A user has at most one subscription row; it is
-- considered active while `expires_at` is in the future (backend UTC
-- time). Renewal extends a still-active subscription by 30 days from its
-- current expiry; an expired subscription starts a fresh 30-day term.
-- Every purchase is a `debit` ledger row in `wallet_transactions` with
-- category `subscription`, applied atomically with the wallet balance
-- update (wallet row locked SELECT ... FOR UPDATE), so balances can never
-- go negative and concurrent purchases are serialized.

-- The `subscription` ledger category joins the existing categories.
ALTER TABLE wallet_transactions
  DROP CONSTRAINT IF EXISTS wallet_transactions_category_check;

ALTER TABLE wallet_transactions
  ADD CONSTRAINT wallet_transactions_category_check CHECK (
    category IN ('withdrawal', 'refund', 'admin_credit', 'ad_campaign', 'subscription')
  );

-- One subscription row per user. `expires_at` is the single source of
-- truth for active/expired status (computed against backend UTC now).
CREATE TABLE IF NOT EXISTS creator_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  plan VARCHAR(40) NOT NULL DEFAULT 'verified_creator' CHECK (
    plan IN ('verified_creator')
  ),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_creator_subscriptions_user_unique
  ON creator_subscriptions (user_id);

CREATE INDEX IF NOT EXISTS idx_creator_subscriptions_expires_at
  ON creator_subscriptions (expires_at);
