-- Migration 006: Separate persistent user relationships from conversations

CREATE TABLE IF NOT EXISTS user_relationships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pair_key VARCHAR(100) UNIQUE NOT NULL,
  user_one_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_two_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'blocked')),
  initiator_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_by UUID REFERENCES users(id) ON DELETE SET NULL,
  pending_message_count INTEGER NOT NULL DEFAULT 0,
  pending_char_count INTEGER NOT NULL DEFAULT 0,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_relationships_status ON user_relationships (status);
CREATE INDEX IF NOT EXISTS idx_user_relationships_user_one ON user_relationships (user_one_id);
CREATE INDEX IF NOT EXISTS idx_user_relationships_user_two ON user_relationships (user_two_id);

ALTER TABLE conversations
  DROP CONSTRAINT IF EXISTS conversations_direct_key_key;

CREATE INDEX IF NOT EXISTS idx_conversations_direct_key
  ON conversations (direct_key);

ALTER TABLE conversations
  ADD COLUMN IF NOT EXISTS relationship_id UUID REFERENCES user_relationships(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_conversations_relationship_id
  ON conversations (relationship_id);

ALTER TABLE conversation_participants
  ADD COLUMN IF NOT EXISTS history_cleared_at TIMESTAMPTZ;

-- Backfill user_relationships for any pre-existing private conversations
INSERT INTO user_relationships (
  pair_key,
  user_one_id,
  user_two_id,
  status,
  initiator_id,
  blocked_by,
  pending_message_count,
  pending_char_count,
  accepted_at
)
SELECT
  LEAST(cp1.user_id::text, cp2.user_id::text) || ':' || GREATEST(cp1.user_id::text, cp2.user_id::text) AS pair_key,
  LEAST(cp1.user_id::text, cp2.user_id::text)::uuid AS user_one_id,
  GREATEST(cp1.user_id::text, cp2.user_id::text)::uuid AS user_two_id,
  CASE
    WHEN c.request_status = 'rejected' THEN 'blocked'
    WHEN c.request_status = 'pending' THEN 'pending'
    ELSE 'accepted'
  END AS status,
  COALESCE(c.request_initiator_id, cp1.user_id) AS initiator_id,
  CASE
    WHEN c.request_status = 'rejected' THEN
      CASE WHEN cp1.user_id = c.request_initiator_id THEN cp2.user_id ELSE cp1.user_id END
    ELSE NULL
  END AS blocked_by,
  COALESCE((
    SELECT COUNT(*)::int FROM messages m
    WHERE m.conversation_id = c.id AND m.sender_id = COALESCE(c.request_initiator_id, cp1.user_id)
  ), 0) AS pending_message_count,
  COALESCE((
    SELECT COALESCE(SUM(CHAR_LENGTH(m.content)), 0)::int FROM messages m
    WHERE m.conversation_id = c.id AND m.sender_id = COALESCE(c.request_initiator_id, cp1.user_id)
  ), 0) AS pending_char_count,
  CASE WHEN c.request_status = 'accepted' THEN COALESCE(c.updated_at, NOW()) ELSE NULL END
FROM conversations c
JOIN conversation_participants cp1 ON cp1.conversation_id = c.id
JOIN conversation_participants cp2 ON cp2.conversation_id = c.id AND cp1.user_id < cp2.user_id
WHERE c.type = 'private'
ON CONFLICT (pair_key) DO NOTHING;

UPDATE conversations c
SET relationship_id = ur.id
FROM conversation_participants cp1
JOIN conversation_participants cp2 ON cp2.conversation_id = cp1.conversation_id AND cp1.user_id < cp2.user_id
JOIN user_relationships ur
  ON ur.pair_key = LEAST(cp1.user_id::text, cp2.user_id::text) || ':' || GREATEST(cp1.user_id::text, cp2.user_id::text)
WHERE c.id = cp1.conversation_id
  AND c.type = 'private'
  AND c.relationship_id IS NULL;
