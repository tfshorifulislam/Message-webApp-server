-- Nested post comments with mentions (migration 027)
--
-- Posts are user_statuses rows in this codebase (the /api/posts/:postId
-- routes used by comments address statuses by id).
--
-- 1) post_comments: threaded comments on a status.
--    * parent_comment_id: direct parent (NULL = top-level).
--    * root_comment_id: top-level ancestor; a top-level comment is its
--      own root. Enables cheap "any active descendant" placeholder
--      checks for soft-deleted roots.
--    * depth: 0 for top-level, parent depth + 1 for replies, capped at
--      9 (MAX_DEPTH = 10 levels) by CHECK + service validation.
--    * Soft delete only (deleted_at): rows are never hard-deleted by
--      the API, so reply threads stay intact. Deleted comments are
--      excluded from counts and listings except as placeholders when
--      active descendants exist.
-- 2) post_comment_mentions: users actually mentioned (@username) in a
--    comment, resolved server-side from active users only. The unique
--    PK dedupes repeated mentions of the same user in one comment.
-- 3) user_statuses.comment_count: durable count of ACTIVE comments
--    (top-level + all replies). Maintained transactionally by the
--    comments service (+1 on create, -1 on first soft-delete); never
--    recomputed from the notifications table.
-- 4) notifications: new types 'post_comment' | 'comment_reply' |
--    'comment_mention' and a comment_id FK so clients can deep-link to
--    "postId + commentId". status_id already carries the post id.
--    The existing notifications_not_self CHECK still guarantees no
--    self-notifications at the DB level.

ALTER TABLE user_statuses
  ADD COLUMN IF NOT EXISTS comment_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE user_statuses DROP CONSTRAINT IF EXISTS user_statuses_comment_count_nonneg;
ALTER TABLE user_statuses
  ADD CONSTRAINT user_statuses_comment_count_nonneg CHECK (comment_count >= 0);

CREATE TABLE IF NOT EXISTS post_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_comment_id UUID REFERENCES post_comments(id) ON DELETE CASCADE,
  root_comment_id UUID NOT NULL REFERENCES post_comments(id) ON DELETE CASCADE,
  content TEXT NOT NULL CHECK (char_length(content) BETWEEN 1 AND 1000),
  depth INTEGER NOT NULL DEFAULT 0 CHECK (depth BETWEEN 0 AND 9),
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_post_comments_post_parent_created
  ON post_comments (post_id, parent_comment_id, created_at, id);

CREATE INDEX IF NOT EXISTS idx_post_comments_post_root_created
  ON post_comments (post_id, root_comment_id, created_at, id);

CREATE INDEX IF NOT EXISTS idx_post_comments_post_top_level
  ON post_comments (post_id, created_at, id)
  WHERE parent_comment_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_post_comments_user_created
  ON post_comments (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS post_comment_mentions (
  comment_id UUID NOT NULL REFERENCES post_comments(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (comment_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_post_comment_mentions_user
  ON post_comment_mentions (user_id, created_at DESC);

ALTER TABLE notifications DROP CONSTRAINT IF EXISTS notifications_type_check;
ALTER TABLE notifications
  ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('status_like', 'post_comment', 'comment_reply', 'comment_mention'));

ALTER TABLE notifications
  ADD COLUMN IF NOT EXISTS comment_id UUID REFERENCES post_comments(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS idx_notifications_comment_id
  ON notifications (comment_id);

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_type_created
  ON notifications (recipient_id, type, created_at DESC);
