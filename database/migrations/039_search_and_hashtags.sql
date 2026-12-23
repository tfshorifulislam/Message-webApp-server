-- Hashtags and post-hashtag relationship tables + search indexes
CREATE TABLE IF NOT EXISTS hashtags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT hashtags_name_lowercase_chk CHECK (name = LOWER(name) AND LENGTH(name) BETWEEN 1 AND 64)
);

CREATE TABLE IF NOT EXISTS status_hashtags (
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  hashtag_id UUID NOT NULL REFERENCES hashtags(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (status_id, hashtag_id)
);

CREATE INDEX IF NOT EXISTS idx_status_hashtags_hashtag_id
  ON status_hashtags (hashtag_id, status_id);

CREATE INDEX IF NOT EXISTS idx_hashtags_name_pattern
  ON hashtags (name text_pattern_ops);

CREATE INDEX IF NOT EXISTS idx_user_statuses_text_fts
  ON user_statuses USING GIN (to_tsvector('simple', COALESCE(text_content, '')))
  WHERE deleted_at IS NULL AND visibility = 'public';

CREATE INDEX IF NOT EXISTS idx_users_username_lower_pattern
  ON users (LOWER(username) text_pattern_ops)
  WHERE is_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_users_name_lower_pattern
  ON users (LOWER(name) text_pattern_ops)
  WHERE is_active = TRUE;

-- Backfill hashtags from existing active public posts
WITH extracted AS (
  SELECT DISTINCT
    s.id AS status_id,
    LOWER(m[1]) AS tag_name
  FROM user_statuses s
  CROSS JOIN LATERAL regexp_matches(COALESCE(s.text_content, ''), '(?:^|[^A-Za-z0-9_])#([A-Za-z0-9_]{1,64})', 'g') AS m
  WHERE s.deleted_at IS NULL
    AND s.visibility = 'public'
),
inserted_tags AS (
  INSERT INTO hashtags (name)
  SELECT DISTINCT tag_name FROM extracted
  ON CONFLICT (name) DO NOTHING
)
INSERT INTO status_hashtags (status_id, hashtag_id)
SELECT e.status_id, h.id
FROM extracted e
JOIN hashtags h ON h.name = e.tag_name
ON CONFLICT (status_id, hashtag_id) DO NOTHING;
