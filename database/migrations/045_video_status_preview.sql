-- Migration 045: Store Backblaze B2 object key for video status preview thumbnails (WebP)

ALTER TABLE user_statuses
  ADD COLUMN IF NOT EXISTS video_preview_public_id TEXT;
