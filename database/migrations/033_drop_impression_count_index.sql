-- Migration 033: drop the per-post impression-count index
-- The feed-impression count feature was removed; the index that served
-- its per-post COUNT queries is no longer needed. The feed_impressions
-- table and its historical rows are intentionally left untouched.

DROP INDEX IF EXISTS idx_feed_impressions_status_id;
