-- Migration 022: Remove 24-hour Status auto-expiration
-- Status posts now remain permanently until manually deleted by owner.
-- Preserves existing statuses; does not delete any records.

-- Remove the default 24-hour expiration and make expires_at nullable
-- Existing statuses keep their expires_at values (for backward compatibility).
-- New statuses will have expires_at = NULL (no expiration).
ALTER TABLE user_statuses
  ALTER COLUMN expires_at DROP DEFAULT,
  ALTER COLUMN expires_at DROP NOT NULL;

-- Drop the old index that used expires_at for feed ordering
DROP INDEX IF EXISTS idx_user_statuses_active_feed;

-- Create new index for active statuses (not deleted, no expiration filter needed)
CREATE INDEX IF NOT EXISTS idx_user_statuses_active_feed
  ON user_statuses (created_at DESC)
  WHERE deleted_at IS NULL;
