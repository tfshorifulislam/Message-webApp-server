-- Migration 008: Add voice message support and secure binary voice storage

ALTER TABLE messages
  DROP CONSTRAINT IF EXISTS messages_message_type_check;

ALTER TABLE messages
  ADD CONSTRAINT messages_message_type_check
  CHECK (message_type IN ('text', 'image', 'file', 'voice', 'system'));

CREATE TABLE IF NOT EXISTS voice_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id UUID NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
  conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime_type VARCHAR(100) NOT NULL,
  byte_size INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  waveform JSONB NOT NULL DEFAULT '[]'::jsonb,
  audio_data BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_voice_messages_message_id ON voice_messages (message_id);
CREATE INDEX IF NOT EXISTS idx_voice_messages_conversation_id ON voice_messages (conversation_id);
