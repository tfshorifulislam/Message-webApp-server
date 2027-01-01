-- Migration 066: Track rolling 24-hour post creation timestamps on users
-- so deleting posts cannot bypass the 10-post rolling limit.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS recent_post_timestamps TIMESTAMPTZ[] NOT NULL DEFAULT '{}'::timestamptz[];
