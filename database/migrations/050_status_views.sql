-- Migration 050: create the unique view table and backfill view counters.
--
-- Historical note: migration 038_status_view_count.sql referenced
-- `status_views` but never created it (it was added to the schema
-- bootstrap separately), so a fresh database failed at 038 with
-- PostgreSQL 42P01 (relation "status_views" does not exist). This
-- forward migration defines the table and performs the backfill that
-- 038 intended.
--
-- Idempotent and safe to re-run:
--   * the table is created only when absent (with the unique
--     (status_id, user_id) key that the view-tracking code relies on
--     for ON CONFLICT DO NOTHING);
--   * user_statuses.view_count is ensured present with a non-negative
--     default so the backfill works even on databases where 038 never
--     ran or rolled back;
--   * the backfill only writes rows whose current count is still 0, so
--     live counters already incremented by the app are never reset.
--
-- Rows recorded here exclude the status owner (self-views do not count)
-- and soft-deleted/private statuses still exist as rows, but their
-- counters are already materialized by the app, so nothing is lost.

CREATE TABLE IF NOT EXISTS status_views (
  status_id UUID NOT NULL REFERENCES user_statuses(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (status_id, user_id)
);

-- The 038 migration expected a unique index on (user_id, status_id).
-- The composite primary key above already enforces uniqueness on
-- (status_id, user_id); add the mirrored index under the historical
-- name when it is absent so schema assumptions stay compatible.
CREATE UNIQUE INDEX IF NOT EXISTS idx_status_views_user_status_unique
  ON status_views (user_id, status_id);

CREATE INDEX IF NOT EXISTS idx_status_views_user_id
  ON status_views (user_id);

ALTER TABLE user_statuses
  ADD COLUMN IF NOT EXISTS view_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE user_statuses DROP CONSTRAINT IF EXISTS user_statuses_view_count_nonneg;
ALTER TABLE user_statuses
  ADD CONSTRAINT user_statuses_view_count_nonneg CHECK (view_count >= 0);

-- Backfill non-owner view counts for statuses still at zero. The
-- subquery groups by status_id, so COUNT(*) is the number of distinct
-- viewers (the table's PK guarantees one row per viewer/status pair).
UPDATE user_statuses s
SET view_count = COALESCE(v.cnt, 0)
FROM (
  SELECT sv.status_id, COUNT(*)::int AS cnt
  FROM status_views sv
  JOIN user_statuses us ON us.id = sv.status_id
  WHERE sv.user_id <> us.user_id
    AND us.deleted_at IS NULL
  GROUP BY sv.status_id
) v
WHERE s.id = v.status_id
  AND s.view_count = 0;
