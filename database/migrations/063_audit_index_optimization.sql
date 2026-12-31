-- Audit Index Optimization (Migration 063)
-- Safe, reversible index cleanup + FK index addition:
-- 1. Drop idx_poll_options_poll_position (exact duplicate of UNIQUE constraint index poll_options_poll_id_position_key).
-- 2. Drop idx_messages_conversation_created (strict leading prefix of idx_messages_conversation_created_id).
-- 3. Add idx_spaces_creator_id to support fast 5-owned-Space quota counts and creator FK lookups.

DROP INDEX IF EXISTS idx_poll_options_poll_position;
DROP INDEX IF EXISTS idx_messages_conversation_created;

CREATE INDEX IF NOT EXISTS idx_spaces_creator_id
  ON spaces (creator_id)
  WHERE creator_id IS NOT NULL;

-- Rollback SQL:
-- DROP INDEX IF EXISTS idx_spaces_creator_id;
-- CREATE INDEX IF NOT EXISTS idx_messages_conversation_created ON messages (conversation_id, created_at DESC);
-- CREATE INDEX IF NOT EXISTS idx_poll_options_poll_position ON poll_options (poll_id, position ASC);
