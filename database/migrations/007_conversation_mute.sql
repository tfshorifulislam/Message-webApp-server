-- Migration 007: Add per-user conversation mute preference

ALTER TABLE conversation_participants
  ADD COLUMN IF NOT EXISTS is_muted BOOLEAN NOT NULL DEFAULT FALSE;
