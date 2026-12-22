-- Migration 040: composite index for message reaction aggregation by emoji
-- Supports the reaction GROUP BY emoji in getConversationMessages history query.

CREATE INDEX IF NOT EXISTS idx_message_reactions_message_emoji
  ON message_reactions (message_id, emoji);
