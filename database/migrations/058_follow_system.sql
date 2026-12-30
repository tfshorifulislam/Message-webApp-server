-- Migration 058: One-way Follow System (replaces Mutual friendships)
--
-- 1. Creates directed `user_follows` table with self-follow prevention and
--    unique (follower_id, following_id) constraint.
-- 2. Adds `followers_count` and `following_count` to `users`, reset to 0.
-- 3. Drops obsolete `mutual_friendships` and `friendship_requests` tables
--    (all existing Mutual records are dummy/test data and are not migrated).
-- 4. Updates `notifications_type_check` for `'follow'` and `'follow_back'`
--    with a partial unique index to suppress duplicate unread notifications.

CREATE TABLE IF NOT EXISTS user_follows (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  follower_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  following_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT user_follows_not_self CHECK (follower_id <> following_id),
  CONSTRAINT user_follows_unique_pair UNIQUE (follower_id, following_id)
);

CREATE INDEX IF NOT EXISTS idx_user_follows_follower_created
  ON user_follows (follower_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_follows_following_created
  ON user_follows (following_id, created_at DESC);

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS followers_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS following_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_followers_count_nonneg;
ALTER TABLE users
  ADD CONSTRAINT users_followers_count_nonneg CHECK (followers_count >= 0);

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_following_count_nonneg;
ALTER TABLE users
  ADD CONSTRAINT users_following_count_nonneg CHECK (following_count >= 0);

UPDATE users SET followers_count = 0, following_count = 0;

DROP TABLE IF EXISTS mutual_friendships CASCADE;
DROP TABLE IF EXISTS friendship_requests CASCADE;

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_type_check
  CHECK (type IN (
    'status_like',
    'post_comment',
    'comment_reply',
    'comment_mention',
    'post_mention',
    'post_repost',
    'post_quote_repost',
    'follow',
    'follow_back'
  ));

CREATE UNIQUE INDEX IF NOT EXISTS idx_notifications_follow_unread_unique
  ON notifications (recipient_id, actor_id, type)
  WHERE type IN ('follow', 'follow_back') AND read_at IS NULL;
