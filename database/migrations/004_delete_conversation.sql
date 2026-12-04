-- Migration 004: Per-user conversation deletion
-- A conversation is hidden only from the deleting user's own list;
-- membership and all data for other participants are unaffected.

ALTER TABLE conversation_participants
  ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT FALSE;
