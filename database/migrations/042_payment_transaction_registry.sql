-- Cross-type payment transaction ID uniqueness (migration 042)
--
-- Prevents the same bKash/Nagad transaction_id from being submitted
-- across both `wallet_deposit_requests` and `verification_payment_requests`.
--
-- Safety:
--   1. Aborts loudly if any historical transaction_id exists in BOTH tables,
--      so conflicting records are never silently ignored.
--   2. Preserves all existing payment records (no DELETE/UPDATE on payment tables).
--   3. Idempotent for re-runs once no cross-table conflicts exist.

CREATE TABLE IF NOT EXISTS payment_transaction_registry (
  transaction_id VARCHAR(64) PRIMARY KEY,
  request_type VARCHAR(32) NOT NULL CHECK (
    request_type IN ('wallet_deposit', 'verification_payment')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
DECLARE
  conflict_count INTEGER;
  sample_ids TEXT;
BEGIN
  SELECT COUNT(DISTINCT w.transaction_id)
  INTO conflict_count
  FROM wallet_deposit_requests w
  INNER JOIN verification_payment_requests v
    ON v.transaction_id = w.transaction_id;

  IF conflict_count > 0 THEN
    SELECT STRING_AGG(d.transaction_id, ', ')
    INTO sample_ids
    FROM (
      SELECT DISTINCT w.transaction_id
      FROM wallet_deposit_requests w
      INNER JOIN verification_payment_requests v
        ON v.transaction_id = w.transaction_id
      ORDER BY w.transaction_id
      LIMIT 10
    ) d;

    RAISE EXCEPTION
      'Migration 042 aborted: found % conflicting transaction_id(s) present in both wallet_deposit_requests and verification_payment_requests (examples: %). Reconcile historical rows before migrating.',
      conflict_count,
      COALESCE(sample_ids, 'unknown');
  END IF;
END $$;

INSERT INTO payment_transaction_registry (transaction_id, request_type, created_at)
SELECT transaction_id, 'wallet_deposit', created_at
FROM wallet_deposit_requests
ON CONFLICT (transaction_id) DO NOTHING;

INSERT INTO payment_transaction_registry (transaction_id, request_type, created_at)
SELECT transaction_id, 'verification_payment', created_at
FROM verification_payment_requests
ON CONFLICT (transaction_id) DO NOTHING;
