-- Message performance + custom disappearing messages (migration 026)
--
-- 1) Cursor pagination: (conversation_id, created_at DESC, id DESC)
--    supports stable latest-first keyset pagination without OFFSET.
-- 2) Idempotent sends: client_message_id (client-generated UUID per
--    optimistic message) with a partial unique index on
--    (conversation_id, sender_id, client_message_id) so retries return
--    the original message instead of inserting a duplicate.
-- 3) Disappearing messages (read-triggered):
--    * messages.disappearing_ttl_seconds snapshots the conversation
--      setting at send time (NULL = never expire). Changing the
--      conversation setting later affects only newly sent messages.
--    * messages.first_read_at / read_completed_at are server
--      timestamps. In 1:1 conversations read_completed_at is when the
--      recipient first reads; in groups it is when ALL eligible
--      recipients (everyone who received a message_statuses row at
--      send time, sender excluded) have read. Expiry (expires_at) is
--      only set at read completion = read_completed_at + snapshot
--      TTL; unread messages never expire.
--    * Legacy rows sent under the old send-time expiry keep their
--      policy: fully-read messages keep their existing expires_at;
--      not-yet-fully-read messages have expires_at cleared and will
--      expire from read completion using the backfilled snapshot TTL
--      (expires_at - created_at). Already-expired rows stay expired
--      (and are removed by the cleanup job).
--
-- The partial idx_messages_expires_at index from migration 011 serves
-- the cleanup sweep; it is redeclared here IF NOT EXISTS for safety.

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS client_message_id UUID,
  ADD COLUMN IF NOT EXISTS disappearing_ttl_seconds INTEGER
    CHECK (
      disappearing_ttl_seconds IS NULL
      OR disappearing_ttl_seconds >= 30
    ),
  ADD COLUMN IF NOT EXISTS first_read_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS read_completed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_messages_conversation_created_id
  ON messages (conversation_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_messages_expires_at
  ON messages (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_message_unique
  ON messages (conversation_id, sender_id, client_message_id)
  WHERE client_message_id IS NOT NULL;

-- Legacy backfill: snapshot the TTL implied by the old send-time expiry.
UPDATE messages m
SET disappearing_ttl_seconds = GREATEST(
      30,
      ROUND(EXTRACT(EPOCH FROM (m.expires_at - m.created_at)))::integer
    )
WHERE m.expires_at IS NOT NULL
  AND m.disappearing_ttl_seconds IS NULL;

-- Legacy fully-read messages keep their expiry instant; stamp markers.
UPDATE messages m
SET read_completed_at = COALESCE(m.read_completed_at, m.updated_at),
    first_read_at = COALESCE(m.first_read_at, m.updated_at)
WHERE m.expires_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM message_statuses ms
    WHERE ms.message_id = m.id
      AND ms.user_id <> m.sender_id
      AND ms.status <> 'read'
  );

-- Legacy not-yet-fully-read messages must no longer expire unread:
-- clear the send-time expiry; it will be recomputed at read completion.
UPDATE messages m
SET expires_at = NULL
WHERE m.expires_at IS NOT NULL
  AND m.expires_at > NOW()
  AND EXISTS (
    SELECT 1 FROM message_statuses ms
    WHERE ms.message_id = m.id
      AND ms.user_id <> m.sender_id
      AND ms.status <> 'read'
  );
