-- Migration 016: Verified commercial-use Music Library & Status music attachment

CREATE TABLE IF NOT EXISTS music_tracks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title VARCHAR(200) NOT NULL,
  artist VARCHAR(200) NOT NULL,
  language VARCHAR(40) NOT NULL CHECK (language IN ('Bangla', 'Hindi', 'English')),
  genre VARCHAR(60) NOT NULL,
  mood VARCHAR(60) NOT NULL,
  duration_seconds INTEGER NOT NULL CHECK (duration_seconds > 0),
  audio_url TEXT NOT NULL,
  cover_image_url TEXT,
  license_type VARCHAR(80) NOT NULL,
  source VARCHAR(160) NOT NULL,
  is_trending BOOLEAN NOT NULL DEFAULT FALSE,
  play_count INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (title, artist)
);

CREATE INDEX IF NOT EXISTS idx_music_tracks_filter
  ON music_tracks (is_active, language, is_trending DESC, play_count DESC);

ALTER TABLE user_statuses
  ADD COLUMN IF NOT EXISTS music_track_id UUID REFERENCES music_tracks(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS music_start_seconds INTEGER,
  ADD COLUMN IF NOT EXISTS music_end_seconds INTEGER;
