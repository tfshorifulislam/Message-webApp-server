-- Migration 019: Shared PostgreSQL-backed rate-limit counters
--
-- express-rate-limit's default MemoryStore is per-process, so on a
-- multi-instance deployment (e.g. Vercel serverless) each instance would
-- count independently and per-user limits could be multiplied by the
-- instance count. Counters in PostgreSQL are shared by every instance
-- using the same database.

CREATE TABLE IF NOT EXISTS rate_limit_counters (
  key TEXT PRIMARY KEY,
  total_hits INTEGER NOT NULL,
  reset_time TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_counters_reset_time
  ON rate_limit_counters (reset_time);
