ALTER TABLE user_devices
  ADD COLUMN IF NOT EXISTS is_primary BOOLEAN NOT NULL DEFAULT FALSE;

-- Backfill: ensure each existing user with active devices (and no primary yet)
-- has their earliest active device marked as primary.
WITH earliest_active AS (
  SELECT DISTINCT ON (user_id) id
  FROM user_devices
  WHERE is_revoked = FALSE
  ORDER BY user_id, created_at ASC, id ASC
)
UPDATE user_devices d
SET is_primary = TRUE
FROM earliest_active ea
WHERE d.id = ea.id
  AND NOT EXISTS (
    SELECT 1 FROM user_devices p
    WHERE p.user_id = d.user_id AND p.is_primary = TRUE
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_user_devices_one_primary
  ON user_devices (user_id)
  WHERE is_primary = TRUE;
