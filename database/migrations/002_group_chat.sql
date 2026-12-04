-- Migration 002: Group Chat Support

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS avatar_url TEXT,
  ADD COLUMN IF NOT EXISTS created_by UUID REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE conversation_participants
  ADD COLUMN IF NOT EXISTS role VARCHAR(20) NOT NULL DEFAULT 'member';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'conversation_participants_role_check'
  ) THEN
    ALTER TABLE conversation_participants
      ADD CONSTRAINT conversation_participants_role_check
      CHECK (role IN ('admin', 'member'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_conversations_type ON conversations (type);
CREATE INDEX IF NOT EXISTS idx_conversation_participants_role ON conversation_participants (conversation_id, role);
