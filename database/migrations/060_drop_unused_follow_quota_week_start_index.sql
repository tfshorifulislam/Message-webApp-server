-- Migration 060: Drop unused idx_user_follow_weekly_quotas_week_start
--
-- Verified via pg_stat_user_indexes (idx_scan = 0) and codebase search:
-- all queries on user_follow_weekly_quotas filter by primary key (user_id).
-- Dropping this index removes unnecessary B-tree write/WAL overhead on follow quota updates.

DROP INDEX IF EXISTS idx_user_follow_weekly_quotas_week_start;
