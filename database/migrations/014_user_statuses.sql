-- Migration 014: Public 24-hour user status posts (text-only & image)

CREATE TABLE IF NOT EXISTS user_statuses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(20) NOT NULL CHECK (type IN ('text', 'image')),
  text_content TEXT,
  background_color VARCHAR(32),
  image_public_id TEXT,
  image_url TEXT,
  image_mime_type VARCHAR(120),
  image_byte_size INTEGER,
  image_data BYTEA,
  visibility VARCHAR(20) NOT NULL DEFAULT 'public' CHECK (visibility = 'public'),
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '24 hours'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_user_statuses_active_feed
  ON user_statuses (expires_at DESC, created_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_user_statuses_user_id
  ON user_statuses (user_id, created_at DESC)
  WHERE deleted_at IS NULL;
