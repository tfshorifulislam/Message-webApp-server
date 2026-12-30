-- QMeet Spaces feature: spaces, space_memberships, and user_statuses.space_id

CREATE TABLE IF NOT EXISTS spaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(60) NOT NULL,
  normalized_name VARCHAR(60) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  creator_id UUID REFERENCES users(id) ON DELETE SET NULL,
  member_count INTEGER NOT NULL DEFAULT 0 CHECK (member_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT spaces_normalized_name_unique UNIQUE (normalized_name)
);

CREATE INDEX IF NOT EXISTS idx_spaces_member_count_created
  ON spaces (member_count DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS space_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT space_memberships_unique_pair UNIQUE (space_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_space_memberships_user_joined
  ON space_memberships (user_id, joined_at DESC);

CREATE INDEX IF NOT EXISTS idx_space_memberships_space_joined
  ON space_memberships (space_id, joined_at DESC);

ALTER TABLE user_statuses
  ADD COLUMN IF NOT EXISTS space_id UUID REFERENCES spaces(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_user_statuses_space_created
  ON user_statuses (space_id, created_at DESC)
  WHERE space_id IS NOT NULL AND deleted_at IS NULL;
