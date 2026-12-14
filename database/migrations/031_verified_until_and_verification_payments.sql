-- Monthly Verified Profile Subscription via bKash/Nagad (migration 031)
--
-- `users.verified_until` becomes the single timestamp behind the Verified
-- badge: a user is effectively verified while `verified_until` is in the
-- future (backend UTC `now()`), and is automatically unverified the moment
-- it passes — no cleanup job required. Existing `creator_subscriptions`
-- rows (from wallet purchases) are backfilled so both activation paths
-- share the same effective expiry, and every activation path keeps the
-- two in sync going forward.
--
-- `verification_payment_requests` stores the transaction history for
-- bKash/Nagad verification payments (৳150 fixed). A request is only a
-- claim: verification activates only when a Super Admin confirms the
-- payment (`approveVerificationPayment`, internal service), which extends
-- `verified_until` by 30 days (from the current expiry when still active,
-- otherwise from the confirmation time). The globally unique
-- `transaction_id` guarantees each payment can activate verification at
-- most once.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS verified_until TIMESTAMPTZ;

UPDATE users u
SET verified_until = cs.expires_at
FROM creator_subscriptions cs
WHERE cs.user_id = u.id
  AND u.verified_until IS NULL;

CREATE INDEX IF NOT EXISTS idx_users_verified_until
  ON users (verified_until);

CREATE TABLE IF NOT EXISTS verification_payment_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_poisha BIGINT NOT NULL CHECK (amount_poisha = 15000),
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

CREATE INDEX IF NOT EXISTS idx_verification_payment_requests_user_created
  ON verification_payment_requests (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_verification_payment_requests_status_created
  ON verification_payment_requests (status, created_at DESC);
