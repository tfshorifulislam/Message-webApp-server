-- Migration 022: recipient read state for Mutual (friendship) requests
--
-- Backs the unread Mutual-request badge on the mobile bottom navigation.
-- A pending incoming request is unread while recipient_read_at IS NULL;
-- viewing/acting on the request stamps it (idempotently) via
-- POST /friendships/requests/:requestId/read. Existing pending rows are
-- unread until the recipient views them.

ALTER TABLE friendship_requests
  ADD COLUMN IF NOT EXISTS recipient_read_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_friendship_requests_recipient_unread
  ON friendship_requests (recipient_id, created_at DESC)
  WHERE status = 'pending' AND recipient_read_at IS NULL;
