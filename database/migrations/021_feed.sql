-- Migration 021: Personalized feed support (preferences, impressions, hidden posts)
-- All tables are per-user feed state referencing existing user_statuses posts.
-- No changes to user_statuses or friendships: candidates reuse those tables.

CREATE TABLE IF NOT EXISTS feed_preferences (
  user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  interests TEXT[] NOT NULL DEFAULT '{}',
  excluded_topics TEXT[] NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS feed_impressions (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  impressed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, status_id)
);

CREATE INDEX IF NOT EXISTS idx_feed_impressions_user_impressed_at
  ON feed_impressions (user_id, impressed_at DESC);

CREATE TABLE IF NOT EXISTS feed_hidden_posts (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  hidden_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, status_id)
);

CREATE INDEX IF NOT EXISTS idx_feed_hidden_posts_user_hidden_at
  ON feed_hidden_posts (user_id, hidden_at DESC);
