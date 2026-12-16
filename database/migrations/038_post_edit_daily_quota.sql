-- Persistent daily post-edit allowance on users (max 5 successful edits per
-- Asia/Dhaka calendar day, enforced atomically under a user row lock).
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS post_edit_date DATE,
  ADD COLUMN IF NOT EXISTS post_edit_count INTEGER NOT NULL DEFAULT 0
    CHECK (post_edit_count >= 0);
