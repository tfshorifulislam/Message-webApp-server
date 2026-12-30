-- Migration 056: Polls & Voting

-- Allow 'poll' status type in user_statuses
ALTER TABLE user_statuses DROP CONSTRAINT IF EXISTS user_statuses_type_check;
ALTER TABLE user_statuses
  ADD CONSTRAINT user_statuses_type_check
  CHECK (type IN ('text', 'image', 'video', 'audio', 'poll'));

CREATE TABLE IF NOT EXISTS polls (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status_id UUID NOT NULL UNIQUE REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question VARCHAR(200) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  is_closed BOOLEAN NOT NULL DEFAULT FALSE,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_polls_user_created
  ON polls (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_polls_expires_at
  ON polls (expires_at);

CREATE TABLE IF NOT EXISTS poll_options (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  poll_id UUID NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  option_text VARCHAR(80) NOT NULL,
  position SMALLINT NOT NULL CHECK (position >= 0 AND position < 4),
  vote_count INTEGER NOT NULL DEFAULT 0 CHECK (vote_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (poll_id, position)
);

CREATE INDEX IF NOT EXISTS idx_poll_options_poll_position
  ON poll_options (poll_id, position ASC);

CREATE TABLE IF NOT EXISTS poll_votes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  poll_id UUID NOT NULL REFERENCES polls(id) ON DELETE CASCADE,
  option_id UUID NOT NULL REFERENCES poll_options(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (poll_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_poll_votes_poll_id
  ON poll_votes (poll_id);

CREATE INDEX IF NOT EXISTS idx_poll_votes_option_id
  ON poll_votes (option_id);

CREATE INDEX IF NOT EXISTS idx_poll_votes_user_id
  ON poll_votes (user_id);
