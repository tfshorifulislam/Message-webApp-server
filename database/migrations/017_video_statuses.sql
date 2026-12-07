-- Migration 017: Video Status support with Cloudinary metadata & 24h quota index

ALTER TABLE user_statuses
  DROP CONSTRAINT IF EXISTS user_statuses_type_check;

ALTER TABLE user_statuses
  ADD CONSTRAINT user_statuses_type_check
  CHECK (type IN ('text', 'image', 'video'));

ALTER TABLE user_statuses
  ADD COLUMN IF NOT EXISTS video_public_id TEXT,
  ADD COLUMN IF NOT EXISTS video_url TEXT,
  ADD COLUMN IF NOT EXISTS video_mime_type VARCHAR(120),
  ADD COLUMN IF NOT EXISTS video_byte_size INTEGER,
  ADD COLUMN IF NOT EXISTS video_duration_seconds DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS video_width INTEGER,
  ADD COLUMN IF NOT EXISTS video_height INTEGER;

CREATE INDEX IF NOT EXISTS idx_user_statuses_video_quota
  ON user_statuses (user_id, created_at DESC)
  WHERE type = 'video';
