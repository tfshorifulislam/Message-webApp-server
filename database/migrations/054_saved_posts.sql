-- Saved / Bookmarked posts + daily save quota (Asia/Dhaka)
CREATE TABLE IF NOT EXISTS saved_posts (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, status_id)
);

CREATE INDEX IF NOT EXISTS idx_saved_posts_user_created
  ON saved_posts (user_id, created_at DESC, status_id DESC);

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS post_save_date DATE,
  ADD COLUMN IF NOT EXISTS post_save_count INTEGER NOT NULL DEFAULT 0;
