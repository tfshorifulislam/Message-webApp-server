-- Migration 036: Remove the repost system
-- Drops the status_reposts table created by migration 034 (its indexes
-- idx_status_reposts_user_id and idx_status_reposts_created_at from
-- migrations 034/035 are dropped together with the table). Previously
-- applied migration files are kept for history; this forward migration
-- is the removal. No other tables or data are affected.

DROP TABLE IF EXISTS status_reposts;
