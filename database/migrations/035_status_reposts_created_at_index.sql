-- Migration 035: Index for feed repost candidates ordered by repost time

CREATE INDEX IF NOT EXISTS idx_status_reposts_created_at
  ON status_reposts (created_at DESC);
