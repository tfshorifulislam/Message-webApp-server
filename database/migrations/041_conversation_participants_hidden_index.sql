-- Migration 041: Partial index for hidden conversation participants
--
-- Supports the unhideRecipientsAndTouchConversation CTE which filters
-- conversation_participants by (conversation_id, is_hidden = TRUE).
-- The existing conversation_id index covers the seek, but this partial
-- index lets PostgreSQL skip non-hidden rows entirely, reducing I/O
-- on the hot send path.

CREATE INDEX IF NOT EXISTS idx_conversation_participants_hidden
  ON conversation_participants (conversation_id, user_id)
  WHERE is_hidden = TRUE;
