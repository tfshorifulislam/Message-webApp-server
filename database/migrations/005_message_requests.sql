-- Migration 005: Message Request system for first-time private conversations

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS request_status VARCHAR(20) NOT NULL DEFAULT 'accepted',
  ADD COLUMN IF NOT EXISTS request_initiator_id UUID REFERENCES users(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_namespace n ON n.oid = c.connamespace
    WHERE c.conname = 'conversations_request_status_check'
      AND n.nspname = current_schema()
  ) THEN
    ALTER TABLE conversations
      ADD CONSTRAINT conversations_request_status_check
      CHECK (request_status IN ('pending', 'accepted', 'rejected'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_conversations_request_status
  ON conversations (request_status);
