-- Migration 039: Audio Post support with Cloudinary metadata, duration, and waveform

ALTER TABLE user_statuses
  DROP CONSTRAINT IF EXISTS user_statuses_type_check;

ALTER TABLE user_statuses
  ADD CONSTRAINT user_statuses_type_check
  CHECK (type IN ('text', 'image', 'video', 'audio'));

ALTER TABLE user_statuses
  ADD COLUMN IF NOT EXISTS audio_public_id TEXT,
  ADD COLUMN IF NOT EXISTS audio_url TEXT,
  ADD COLUMN IF NOT EXISTS audio_mime_type VARCHAR(120),
  ADD COLUMN IF NOT EXISTS audio_byte_size INTEGER,
  ADD COLUMN IF NOT EXISTS audio_duration_seconds DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS audio_waveform JSONB;

CREATE INDEX IF NOT EXISTS idx_user_statuses_audio_type
  ON user_statuses (user_id, created_at DESC)
  WHERE type = 'audio';
