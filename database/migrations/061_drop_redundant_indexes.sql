-- Migration 061: Drop six verified redundant/duplicate indexes (Phase 2)
--
-- Note: src/database/migrate.ts executes each migration file inside a
-- BEGIN ... COMMIT transaction, so DROP INDEX CONCURRENTLY cannot be used here.
-- All six indexes are covered by existing constraint-backed UNIQUE indexes:
--   1. idx_creator_subscriptions_user_unique          -> creator_subscriptions_user_id_key
--   2. idx_message_attachments_message_id             -> message_attachments_message_id_key
--   3. idx_voice_messages_message_id                  -> voice_messages_message_id_key
--   4. idx_call_participants_call_id                  -> call_participants_call_id_user_id_key
--   5. idx_conversation_participants_conversation_id  -> conversation_participants_conversation_id_user_id_key
--   6. idx_message_reactions_message_id               -> message_reactions_message_id_user_id_emoji_key

DROP INDEX IF EXISTS idx_creator_subscriptions_user_unique;
DROP INDEX IF EXISTS idx_message_attachments_message_id;
DROP INDEX IF EXISTS idx_voice_messages_message_id;
DROP INDEX IF EXISTS idx_call_participants_call_id;
DROP INDEX IF EXISTS idx_conversation_participants_conversation_id;
DROP INDEX IF EXISTS idx_message_reactions_message_id;
