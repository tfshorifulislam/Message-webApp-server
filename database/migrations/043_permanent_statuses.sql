-- Migration 043: Ensure permanent Status policy (remove 24-hour default expiry)
-- Idempotent safeguard in case schema init re-applied a default after migration 022.
-- Preserves all existing user_statuses rows and data.

ALTER TABLE user_statuses
  ALTER COLUMN expires_at DROP DEFAULT,
  ALTER COLUMN expires_at DROP NOT NULL;
