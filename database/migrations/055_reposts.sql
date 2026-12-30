-- Reposts & Quote Reposts + separate daily quotas (Asia/Dhaka)
CREATE TABLE IF NOT EXISTS reposts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  quote_text VARCHAR(500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, status_id)
);

CREATE INDEX IF NOT EXISTS idx_reposts_user_created
  ON reposts (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_reposts_status_id
  ON reposts (status_id);

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS post_repost_date DATE,
  ADD COLUMN IF NOT EXISTS post_repost_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS post_quote_repost_date DATE,
  ADD COLUMN IF NOT EXISTS post_quote_repost_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN (
    'status_like',
    'post_comment',
    'comment_reply',
    'comment_mention',
    'post_mention',
    'post_repost',
    'post_quote_repost'
  ));
