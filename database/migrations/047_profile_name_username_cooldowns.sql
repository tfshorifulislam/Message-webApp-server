-- Migration 047: Rolling cooldown timestamps for profile name (7d) and username (30d) updates

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS name_updated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS username_updated_at TIMESTAMPTZ;
