-- Migration 065: Sync missing tables/columns from init.ts, drop unused image_data column,
-- and drop 4 redundant single-column indexes already covered by UNIQUE constraints.
--
-- Rollback:
--   ALTER TABLE user_statuses ADD COLUMN IF NOT EXISTS image_data BYTEA;
--   CREATE INDEX IF NOT EXISTS idx_message_statuses_message_id ON message_statuses (message_id);
--   CREATE INDEX IF NOT EXISTS idx_device_push_tokens_user_id ON device_push_tokens (user_id);
--   CREATE INDEX IF NOT EXISTS idx_status_reactions_status_id ON status_reactions (status_id);
--   CREATE INDEX IF NOT EXISTS idx_poll_votes_poll_id ON poll_votes (poll_id);

-- 1. Ensure call_participants, calls.is_group, nullable calls.receiver_id, and post_mentions
--    exist on databases bootstrapped purely via migrations/.
ALTER TABLE calls
  ALTER COLUMN receiver_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS is_group BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS call_participants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  call_id UUID NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  left_at TIMESTAMPTZ,
  UNIQUE (call_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_call_participants_user_id
  ON call_participants (user_id);

CREATE TABLE IF NOT EXISTS post_mentions (
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (status_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_post_mentions_user
  ON post_mentions (user_id, created_at DESC);

-- 2. Preserve any existing non-null BYTEA image_data before dropping the column.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'user_statuses'
      AND column_name = 'image_data'
  ) THEN
    IF EXISTS (SELECT 1 FROM user_statuses WHERE image_data IS NOT NULL) THEN
      CREATE TABLE IF NOT EXISTS user_statuses_legacy_image_data (
        status_id UUID PRIMARY KEY,
        image_data BYTEA NOT NULL,
        preserved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO user_statuses_legacy_image_data (status_id, image_data)
      SELECT id, image_data
      FROM user_statuses
      WHERE image_data IS NOT NULL
      ON CONFLICT (status_id) DO NOTHING;
    END IF;
    ALTER TABLE user_statuses DROP COLUMN IF EXISTS image_data;
  END IF;
END $$;

-- 3. Drop redundant single-column indexes covered by existing UNIQUE constraints.
DROP INDEX IF EXISTS idx_message_statuses_message_id;
DROP INDEX IF EXISTS idx_device_push_tokens_user_id;
DROP INDEX IF EXISTS idx_status_reactions_status_id;
DROP INDEX IF EXISTS idx_poll_votes_poll_id;
