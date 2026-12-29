-- Remove post views count tracking table, indexes, and column
DROP INDEX IF EXISTS idx_status_views_user_viewed;
DROP INDEX IF EXISTS idx_status_views_user_id;
DROP INDEX IF EXISTS idx_status_views_user_status_unique;
DROP TABLE IF EXISTS status_views;
ALTER TABLE user_statuses DROP COLUMN IF EXISTS view_count;
