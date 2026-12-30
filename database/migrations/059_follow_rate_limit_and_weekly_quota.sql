-- Migration 059: Persistent Weekly Follow Quota tracking
--
-- Tracks each user's new follow count per ISO calendar week (Monday 00:00 UTC).
-- Unfollowing never decrements used_count; re-following increments it again.

CREATE TABLE IF NOT EXISTS user_follow_weekly_quotas (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  week_start TIMESTAMPTZ NOT NULL,
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_follow_weekly_quotas_week_start
  ON user_follow_weekly_quotas (week_start);
