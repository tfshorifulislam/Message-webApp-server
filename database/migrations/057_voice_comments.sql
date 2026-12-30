-- Voice Comments & Voice Replies support on post_comments (migration 057)
--
-- Extends post_comments with type ('text' | 'audio') and Backblaze B2 audio
-- metadata columns (no binary audio stored in PostgreSQL).
-- Enforces 1 MB (1,048,576 bytes) max size and 30-second max duration at DB level.

ALTER TABLE post_comments
  ADD COLUMN IF NOT EXISTS type VARCHAR(16) NOT NULL DEFAULT 'text',
  ADD COLUMN IF NOT EXISTS audio_public_id TEXT,
  ADD COLUMN IF NOT EXISTS audio_url TEXT,
  ADD COLUMN IF NOT EXISTS audio_mime_type VARCHAR(120),
  ADD COLUMN IF NOT EXISTS audio_byte_size INTEGER,
  ADD COLUMN IF NOT EXISTS audio_duration_seconds DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS audio_waveform JSONB;

ALTER TABLE post_comments DROP CONSTRAINT IF EXISTS post_comments_type_check;
ALTER TABLE post_comments
  ADD CONSTRAINT post_comments_type_check
  CHECK (type IN ('text', 'audio'));

ALTER TABLE post_comments DROP CONSTRAINT IF EXISTS post_comments_content_check;
ALTER TABLE post_comments
  ADD CONSTRAINT post_comments_content_check
  CHECK (
    (type = 'text' AND char_length(content) BETWEEN 1 AND 1000)
    OR (type = 'audio' AND char_length(content) <= 1000)
  );

ALTER TABLE post_comments DROP CONSTRAINT IF EXISTS post_comments_audio_limits_check;
ALTER TABLE post_comments
  ADD CONSTRAINT post_comments_audio_limits_check
  CHECK (
    type <> 'audio' OR (
      audio_public_id IS NOT NULL
      AND audio_url IS NOT NULL
      AND audio_byte_size > 0
      AND audio_byte_size <= 1048576
      AND audio_duration_seconds > 0
      AND audio_duration_seconds <= 30
    )
  );

CREATE INDEX IF NOT EXISTS idx_post_comments_audio_type
  ON post_comments (post_id, created_at, id)
  WHERE type = 'audio' AND deleted_at IS NULL;
