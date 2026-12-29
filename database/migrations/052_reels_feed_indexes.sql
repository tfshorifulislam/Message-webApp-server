-- Migration 052: Indexes and session state for Reels & Home Feed pagination
--
-- 1. Partial composite index for type-filtered public feeds (Reels: type = 'video')
-- 2. Ordering index for viewer status_views history
-- 3. Partial indexes for bidirectional block checks in feed eligibility
-- 4. Partial index for active ad campaign exclusion checks
-- 5. PostgreSQL-backed feed_sessions table for multi-instance cursor stability

CREATE INDEX IF NOT EXISTS idx_user_statuses_public_type_created
  ON user_statuses (type, created_at DESC, id DESC)
  WHERE deleted_at IS NULL AND visibility = 'public';

CREATE INDEX IF NOT EXISTS idx_status_views_user_viewed
  ON status_views (user_id, viewed_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_relationships_blocked_one
  ON user_relationships (user_one_id, user_two_id)
  WHERE status = 'blocked';

CREATE INDEX IF NOT EXISTS idx_user_relationships_blocked_two
  ON user_relationships (user_two_id, user_one_id)
  WHERE status = 'blocked';

CREATE INDEX IF NOT EXISTS idx_ad_campaigns_post_active
  ON ad_campaigns (post_id, start_at, end_at)
  WHERE status = 'active';

CREATE TABLE IF NOT EXISTS feed_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  feed_surface VARCHAR(32) NOT NULL,
  session_seed VARCHAR(128) NOT NULL,
  anchor_ms BIGINT NOT NULL,
  ordered_ids UUID[] NOT NULL DEFAULT '{}',
  feed_sources TEXT[] NOT NULL DEFAULT '{}',
  recommendation_reasons TEXT[] NOT NULL DEFAULT '{}',
  served_sponsored_ids UUID[] NOT NULL DEFAULT '{}',
  expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '2 hours',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, feed_surface, session_seed)
);

CREATE INDEX IF NOT EXISTS idx_feed_sessions_expires_at
  ON feed_sessions (expires_at);
