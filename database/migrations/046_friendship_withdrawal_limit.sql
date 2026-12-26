-- Migration 046: Global rolling 7-day withdrawal limit for mutual/friendship requests
--
-- Supports fast per-sender lookup of recent cancelled (withdrawn) requests
-- using the database `responded_at` timestamp.

CREATE INDEX IF NOT EXISTS idx_friendship_requests_sender_cancelled_responded
  ON friendship_requests (sender_id, responded_at DESC)
  WHERE status = 'cancelled';
