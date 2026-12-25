-- Migration 044: Remove unused Music Track feature
-- Idempotent / safe to retry: drops Status music columns, index, and music_tracks table.

ALTER TABLE user_statuses
  DROP COLUMN IF EXISTS music_track_id,
  DROP COLUMN IF EXISTS music_start_seconds,
  DROP COLUMN IF EXISTS music_end_seconds;

DROP INDEX IF EXISTS idx_music_tracks_filter;

DROP TABLE IF EXISTS music_tracks;
