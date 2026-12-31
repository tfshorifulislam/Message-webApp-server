-- Migration 064: Adaptive Hybrid Feed user feedback (not_interested / show_more / show_less)
-- Rollback:
--   DROP INDEX IF EXISTS idx_feed_feedback_user_created;
--   DROP TABLE IF EXISTS feed_feedback;

CREATE TABLE IF NOT EXISTS feed_feedback (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  space_id UUID NULL REFERENCES spaces(id) ON DELETE SET NULL,
  feedback_type VARCHAR(20) NOT NULL CHECK (feedback_type IN ('not_interested', 'show_more', 'show_less')),
  topics TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, status_id)
);

CREATE INDEX IF NOT EXISTS idx_feed_feedback_user_created
  ON feed_feedback (user_id, created_at DESC);
