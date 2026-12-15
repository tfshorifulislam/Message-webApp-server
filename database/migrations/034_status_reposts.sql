-- Migration 034: Status/Reels reposts
-- One row per (status, user); the PK prevents duplicate reposts by the
-- same user. Repost/undo is toggled via POST /api/statuses/:id/repost
-- (DELETE undoes explicitly). Works for text/image statuses and video
-- reels alike, since both are rows in user_statuses.

CREATE TABLE IF NOT EXISTS status_reposts (
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (status_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_status_reposts_user_id
  ON status_reposts (user_id);
