-- Add aggregated unique view counter to user_statuses
ALTER TABLE user_statuses
  ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0;

-- Create the per-viewer view table if it does not exist yet. This
-- migration originally assumed the table already existed (it was
-- created separately in the schema bootstrap), which made fresh
-- databases fail with 42P01. Creating it here keeps this migration
-- self-contained and idempotent; migration 050 remains the forward
-- backfill/defensive migration.
CREATE TABLE IF NOT EXISTS status_views (
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (status_id, user_id)
);

-- Ensure unique constraint/index exists on (user_id, status_id)
CREATE UNIQUE INDEX IF NOT EXISTS idx_status_views_user_status_unique
  ON status_views (user_id, status_id);

-- Backfill existing non-owner views once for posts with view_count = 0
UPDATE user_statuses s
SET view_count = COALESCE(v.cnt, 0)
FROM (
  SELECT sv.status_id, COUNT(*)::int AS cnt
  FROM status_views sv
  JOIN user_statuses us ON us.id = sv.status_id
  WHERE sv.user_id <> us.user_id
  GROUP BY sv.status_id
) v
WHERE s.id = v.status_id
  AND s.view_count = 0;
