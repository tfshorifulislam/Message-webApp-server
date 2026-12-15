-- Migration 037: indexes for personalized feed ranking queries
-- status_reactions(user_id, created_at DESC): viewer's recent reactions
--   history slice in feed.service fetchViewerHistory.
-- user_reports(reporter_id): authors reported by the viewer, used as a
--   negative ranking signal in the feed.
CREATE INDEX IF NOT EXISTS idx_status_reactions_user_created
  ON status_reactions (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_user_reports_reporter
  ON user_reports (reporter_id);
