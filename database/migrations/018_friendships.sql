-- Migration 018: Mutual friendship requests and mutual friendships
--
-- Separate from user_relationships, which tracks conversation/message-request
-- and blocking state. A mutual friendship is a distinct, symmetric social
-- graph edge that exists only after a friendship request is accepted.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS friendship_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
  responded_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT friendship_requests_not_self CHECK (sender_id <> recipient_id)
);

-- At most one pending request per unordered user pair, in either direction.
CREATE UNIQUE INDEX IF NOT EXISTS idx_friendship_requests_pending_pair
  ON friendship_requests (
    LEAST(sender_id::text, recipient_id::text),
    GREATEST(sender_id::text, recipient_id::text)
  )
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_friendship_requests_recipient_status
  ON friendship_requests (recipient_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_friendship_requests_sender_status
  ON friendship_requests (sender_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS mutual_friendships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_one_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_two_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  accepted_request_id UUID REFERENCES friendship_requests(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT mutual_friendships_canonical_pair CHECK (user_one_id < user_two_id),
  CONSTRAINT mutual_friendships_unique_pair UNIQUE (user_one_id, user_two_id)
);

CREATE INDEX IF NOT EXISTS idx_mutual_friendships_user_one
  ON mutual_friendships (user_one_id);

CREATE INDEX IF NOT EXISTS idx_mutual_friendships_user_two
  ON mutual_friendships (user_two_id);
