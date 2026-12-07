-- Migration 015: Status love reactions

CREATE TABLE IF NOT EXISTS status_reactions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reaction VARCHAR(20) NOT NULL DEFAULT 'love' CHECK (reaction = 'love'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (status_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_status_reactions_status_id
  ON status_reactions (status_id);
