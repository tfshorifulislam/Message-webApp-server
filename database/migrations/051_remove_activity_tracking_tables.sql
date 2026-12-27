-- Migration 051: remove unused activity-tracking tables.
--
-- `user_activity_sessions` and `user_daily_active_seconds` were created by
-- migration 024 (`monetization_active_days`) but are no longer referenced by
-- any active code path. Monetization eligibility is computed from
-- mutual_friendships, account age, and verified status only -- active-day
-- tracking is not part of any live criterion. These tables are safe to drop.
--
-- DROP TABLE ... IF EXISTS is idempotent and safe to re-run; dropping the
-- tables also drops their indexes and constraints automatically.
-- CASCADE ensures any dependent objects are removed as well.

DROP TABLE IF EXISTS user_daily_active_seconds CASCADE;
DROP TABLE IF EXISTS user_activity_sessions CASCADE;
