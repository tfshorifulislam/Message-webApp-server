-- Durable push delivery queue.
--
-- Every push (message, call, comment, ...) is first persisted here, then
-- handed to the Expo push service by the in-process worker
-- (push_delivery worker in src/modules/notifications/push.service.ts).
-- A provider/network failure therefore never loses a notification: the
-- job stays pending with exponential backoff until the provider accepts
-- it, the token is confirmed invalid, or attempts/age limits are hit.
--
-- Idempotency: unique indexes on (user_id, token, message_id) and
-- (user_id, token, dedupe_key) make re-enqueues no-ops, so retries in
-- the send path can never produce duplicate pushes for the same
-- message/device.
--
-- "sent" means the push provider *accepted* the payload (Expo ticket
-- ok), NOT that the device confirmed delivery. Offline devices are
-- covered by FCM retention governed by the payload TTL.

CREATE TABLE IF NOT EXISTS push_delivery_jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token VARCHAR(255) NOT NULL,
  payload JSONB NOT NULL,
  message_id UUID REFERENCES messages(id) ON DELETE CASCADE,
  dedupe_key VARCHAR(255),
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sending', 'sent', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error VARCHAR(255),
  provider_ticket_id VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_push_delivery_jobs_due
  ON push_delivery_jobs (next_attempt_at, created_at)
  WHERE status IN ('pending', 'sending');

CREATE INDEX IF NOT EXISTS idx_push_delivery_jobs_user
  ON push_delivery_jobs (user_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_push_delivery_jobs_message_dedupe
  ON push_delivery_jobs (user_id, token, message_id)
  WHERE message_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_push_delivery_jobs_key_dedupe
  ON push_delivery_jobs (user_id, token, dedupe_key)
  WHERE dedupe_key IS NOT NULL;
