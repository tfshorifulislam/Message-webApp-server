-- Monetization Active Days: 10 days with >= 60 minutes of genuine
-- foreground app usage within the trailing 30 days (migration 024).
--
-- Replaces the previous event-count heuristic (messages, status
-- reactions, posts and feed impressions). Those events no longer count
-- toward monetization eligibility in any way.
--
-- How active time is proven (enforced by the server, never by client
-- claims):
--  * The client opens a foreground session when the app becomes active
--    and sends periodic heartbeats (every ~30s) while it stays in the
--    foreground. Heartbeats carry only a session id and a strictly
--    increasing sequence number -- no durations or timestamps.
--  * The server credits, per heartbeat, at most
--    MONETIZATION_MAX_HEARTBEAT_CREDIT_SECONDS (default 60) seconds of
--    the server-measured elapsed time since the previous heartbeat.
--    Background/killed-app gaps therefore earn at most one capped
--    interval instead of the whole gap, and a single fabricated event
--    can never mint an hour of usage.
--  * Credited seconds accumulate per user per UTC calendar day in
--    user_daily_active_seconds. The PRIMARY KEY (user_id,
--    activity_date) guarantees at most one active-day record per user
--    per day, however many sessions/heartbeats that day contains.
--  * A day qualifies once its credited seconds reach
--    MONETIZATION_ACTIVE_DAY_REQUIRED_SECONDS (default 3600). Days
--    below the threshold count as zero.
--  * Timezone boundaries are handled consistently in UTC: activity is
--    bucketed by (server receipt time AT TIME ZONE 'UTC')::date, never
--    by client-supplied dates/timezones, so the bucket cannot be
--    manipulated by changing device settings. Intervals straddling UTC
--    midnight are split between the two days by the server.

CREATE TABLE IF NOT EXISTS user_activity_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status VARCHAR(20) NOT NULL DEFAULT 'open' CHECK (
    status IN ('open', 'ended', 'superseded')
  ),
  credited_seconds INTEGER NOT NULL DEFAULT 0 CHECK (credited_seconds >= 0),
  last_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one open foreground session per user at a time, so parallel
-- sessions/devices cannot farm the same wall-clock minutes twice.
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_activity_sessions_user_open_unique
  ON user_activity_sessions (user_id)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_user_activity_sessions_user_started
  ON user_activity_sessions (user_id, started_at DESC);

-- Server-credited foreground seconds per user per UTC calendar day.
-- The (user_id, activity_date) primary key is the unique constraint
-- that prevents duplicate active-day records for a user + date.
CREATE TABLE IF NOT EXISTS user_daily_active_seconds (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  activity_date DATE NOT NULL,
  credited_seconds INTEGER NOT NULL DEFAULT 0 CHECK (credited_seconds >= 0),
  qualified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, activity_date)
);

CREATE INDEX IF NOT EXISTS idx_user_daily_active_seconds_user_date
  ON user_daily_active_seconds (user_id, activity_date DESC);
