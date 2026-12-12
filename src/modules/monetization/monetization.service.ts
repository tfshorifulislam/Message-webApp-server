import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import { query, withTransaction } from "../../config/database";
import { AppError } from "../../utils/app-error";
import type {
  ActivityHeartbeatResult,
  ActivitySession,
  ActivitySessionStatus,
  MonetizationCriterion,
  MonetizationEligibility,
  MonetizationRequest,
  MonetizationRequestStatus,
} from "./monetization.types";

/**
 * Eligibility thresholds. Defaults are the product criteria; every value
 * can be overridden by environment without a code change.
 */
function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export const REQUIRED_MUTUALS = intEnv("MONETIZATION_REQUIRED_MUTUALS", 1000);
export const REQUIRED_ACCOUNT_AGE_DAYS = intEnv(
  "MONETIZATION_REQUIRED_ACCOUNT_AGE_DAYS",
  180
);
export const REQUIRED_VIDEO_COUNT = intEnv(
  "MONETIZATION_REQUIRED_VIDEO_COUNT",
  5
);

/**
 * "Active Days" bar: at least REQUIRED_ACTIVE_DAYS distinct UTC calendar
 * days inside the trailing ACTIVE_DAYS_WINDOW_DAYS window (today
 * included) on which the user accumulated at least
 * ACTIVE_DAY_REQUIRED_SECONDS of server-credited foreground usage.
 * Activity events (messages, status reactions, posts, feed impressions)
 * and last_seen never count toward this criterion.
 */
export const ACTIVE_DAYS_WINDOW_DAYS = Math.max(
  1,
  intEnv("MONETIZATION_ACTIVE_WINDOW_DAYS", 30)
);
export const REQUIRED_ACTIVE_DAYS = intEnv(
  "MONETIZATION_ACTIVE_DAYS_REQUIRED",
  10
);
export const ACTIVE_DAY_REQUIRED_SECONDS = Math.max(
  1,
  intEnv("MONETIZATION_ACTIVE_DAY_REQUIRED_SECONDS", 3600)
);
/**
 * Upper bound on the foreground seconds a single heartbeat may credit.
 * Clients heartbeat every ~30s while foregrounded, so 60s leaves one
 * interval of network slack while ensuring a background/killed-app gap
 * (or a fabricated late heartbeat) earns at most one capped interval
 * instead of the whole elapsed gap. Credited time can therefore never
 * exceed real server-observed wall-clock foreground time.
 */
export const MAX_HEARTBEAT_CREDIT_SECONDS = Math.max(
  1,
  intEnv("MONETIZATION_MAX_HEARTBEAT_CREDIT_SECONDS", 60)
);

const DAY_MS = 24 * 60 * 60 * 1000;

type SqlExecutor = <T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
) => Promise<QueryResult<T>>;

/**
 * Splits a credited interval ending at `end` (exclusive) across UTC
 * calendar days. Pure and server-side: day boundaries are always UTC,
 * derived from the server receipt time, never from client clocks or
 * client-supplied timezones.
 */
export function splitCreditedInterval(
  end: Date,
  creditedSeconds: number
): Array<{ date: string; seconds: number }> {
  const total = Math.floor(creditedSeconds);
  if (!Number.isFinite(total) || total <= 0) return [];

  const endSecond = Math.floor(end.getTime() / 1000);
  let cursor = endSecond - total;
  const allocations: Array<{ date: string; seconds: number }> = [];

  while (cursor < endSecond) {
    const cursorDate = new Date(cursor * 1000);
    const nextMidnightSecond =
      Date.UTC(
        cursorDate.getUTCFullYear(),
        cursorDate.getUTCMonth(),
        cursorDate.getUTCDate() + 1
      ) / 1000;
    const chunkEnd = Math.min(endSecond, nextMidnightSecond);
    allocations.push({
      date: cursorDate.toISOString().slice(0, 10),
      seconds: chunkEnd - cursor,
    });
    cursor = chunkEnd;
  }

  return allocations;
}

interface ActiveDaysSummary {
  activeDays: number;
  todayActiveSeconds: number;
  todayQualified: boolean;
}

/**
 * Counts qualifying days in the trailing window and today's credited
 * seconds. The window is ACTIVE_DAYS_WINDOW_DAYS UTC calendar days
 * including today, computed from the database clock via
 * `(NOW() AT TIME ZONE 'UTC')::date` so results do not depend on the
 * database session timezone or any client-supplied timezone.
 */
async function getActiveDaysSummary(
  executor: SqlExecutor,
  userId: string
): Promise<ActiveDaysSummary> {
  const [countRes, todayRes] = await Promise.all([
    executor<{ active_days: number }>(
      `SELECT COUNT(*)::int AS active_days
       FROM user_daily_active_seconds
       WHERE user_id = $1
         AND credited_seconds >= $2
         AND activity_date >= (NOW() AT TIME ZONE 'UTC')::date - ($3 - 1)
         AND activity_date <= (NOW() AT TIME ZONE 'UTC')::date`,
      [userId, ACTIVE_DAY_REQUIRED_SECONDS, ACTIVE_DAYS_WINDOW_DAYS]
    ),
    executor<{ credited_seconds: number }>(
      `SELECT credited_seconds
       FROM user_daily_active_seconds
       WHERE user_id = $1
         AND activity_date = (NOW() AT TIME ZONE 'UTC')::date`,
      [userId]
    ),
  ]);

  const todayActiveSeconds = Number(todayRes.rows[0]?.credited_seconds ?? 0);
  return {
    activeDays: Number(countRes.rows[0]?.active_days ?? 0),
    todayActiveSeconds,
    todayQualified: todayActiveSeconds >= ACTIVE_DAY_REQUIRED_SECONDS,
  };
}

/** Adds credited seconds to the per-day UTC ledger (upsert by PK). */
async function creditDailySeconds(
  client: PoolClient,
  userId: string,
  now: Date,
  creditedSeconds: number
): Promise<void> {
  const allocations = splitCreditedInterval(now, creditedSeconds);
  for (const allocation of allocations) {
    await client.query(
      `INSERT INTO user_daily_active_seconds
         (user_id, activity_date, credited_seconds, qualified_at, updated_at)
       VALUES ($1::uuid, $2::date, $3::int,
               CASE WHEN $3::int >= $4::int THEN $5::timestamptz ELSE NULL END,
               $5::timestamptz)
       ON CONFLICT (user_id, activity_date) DO UPDATE SET
         credited_seconds = LEAST(
           user_daily_active_seconds.credited_seconds
             + EXCLUDED.credited_seconds,
           $4::int
         ),
         qualified_at = CASE
           WHEN user_daily_active_seconds.qualified_at IS NOT NULL
             THEN user_daily_active_seconds.qualified_at
           WHEN LEAST(
                  user_daily_active_seconds.credited_seconds
                    + EXCLUDED.credited_seconds,
                  $4::int
                ) >= $4::int
             THEN $5::timestamptz
           ELSE NULL
         END,
         updated_at = $5::timestamptz`,
      [
        userId,
        allocation.date,
        allocation.seconds,
        ACTIVE_DAY_REQUIRED_SECONDS,
        now.toISOString(),
      ]
    );
  }
}

interface ActivitySessionRow {
  id: string;
  user_id: string;
  status: ActivitySessionStatus;
  credited_seconds: number;
  last_sequence: string | number;
  started_at: Date;
  last_heartbeat_at: Date;
  ended_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const SESSION_COLUMNS = `
  id, user_id, status, credited_seconds, last_sequence,
  started_at, last_heartbeat_at, ended_at, created_at, updated_at`;

function mapSessionRow(row: ActivitySessionRow): ActivitySession {
  return {
    sessionId: row.id,
    status: row.status,
    startedAt: row.started_at.toISOString(),
    lastHeartbeatAt: row.last_heartbeat_at.toISOString(),
    creditedSeconds: Number(row.credited_seconds),
  };
}

async function lockActivitySession(
  client: PoolClient,
  userId: string,
  sessionId: string
): Promise<ActivitySessionRow> {
  const res = await client.query<ActivitySessionRow>(
    `SELECT ${SESSION_COLUMNS} FROM user_activity_sessions
     WHERE id = $1 AND user_id = $2
     FOR UPDATE`,
    [sessionId, userId]
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(
      "Activity session not found",
      404,
      "ACTIVITY_SESSION_NOT_FOUND"
    );
  }
  return row;
}

function assertNextSequence(row: ActivitySessionRow, sequence: number): void {
  if (sequence <= Number(row.last_sequence)) {
    throw new AppError(
      "Heartbeat sequence must be greater than the previous heartbeat",
      409,
      "ACTIVITY_HEARTBEAT_SEQUENCE"
    );
  }
}

/**
 * Credits one server-measured interval for an open session: the elapsed
 * time since the previous heartbeat (database clock), capped at
 * MAX_HEARTBEAT_CREDIT_SECONDS, or zero when the client reports the
 * interval as non-interactive (idle/background on an honest client).
 * Client-reported durations/timestamps are never accepted or used.
 */
async function creditSessionInterval(
  client: PoolClient,
  row: ActivitySessionRow,
  now: Date,
  interactive: boolean | undefined
): Promise<number> {
  const gapSeconds = Math.max(
    0,
    Math.floor((now.getTime() - row.last_heartbeat_at.getTime()) / 1000)
  );
  const credited =
    interactive === false
      ? 0
      : Math.min(gapSeconds, MAX_HEARTBEAT_CREDIT_SECONDS);

  if (credited > 0) {
    await creditDailySeconds(client, row.user_id, now, credited);
  }
  return credited;
}

async function toHeartbeatResult(
  executor: SqlExecutor,
  userId: string,
  sessionId: string,
  status: ActivitySessionStatus,
  creditedSeconds: number,
  sessionCreditedSeconds: number
): Promise<ActivityHeartbeatResult> {
  const summary = await getActiveDaysSummary(executor, userId);
  return {
    sessionId,
    status,
    creditedSeconds,
    sessionCreditedSeconds,
    todayActiveSeconds: summary.todayActiveSeconds,
    todayQualified: summary.todayQualified,
    activeDays: summary.activeDays,
    requiredActiveDays: REQUIRED_ACTIVE_DAYS,
  };
}

/**
 * Opens a foreground usage session for the user, superseding any open
 * session (at most one open session per user, enforced by a partial
 * unique index). The un-proven tail of a superseded session earns
 * nothing: only heartbeat-to-heartbeat intervals are ever credited.
 */
export async function startActivitySession(
  userId: string
): Promise<ActivitySession> {
  return withTransaction(async (client) => {
    await client.query(
      `UPDATE user_activity_sessions
       SET status = 'superseded', ended_at = NOW(), updated_at = NOW()
       WHERE user_id = $1 AND status = 'open'`,
      [userId]
    );
    const res = await client.query<ActivitySessionRow>(
      `INSERT INTO user_activity_sessions (user_id)
       VALUES ($1)
       RETURNING ${SESSION_COLUMNS}`,
      [userId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new AppError(
        "Failed to start activity session",
        500,
        "ACTIVITY_SESSION_START_FAILED"
      );
    }
    return mapSessionRow(row);
  });
}

export interface ActivityHeartbeatInput {
  sessionId: string;
  sequence: number;
  /** False when the client detected no interaction (idle) foreground time. */
  interactive?: boolean;
}

export async function recordActivityHeartbeat(
  userId: string,
  input: ActivityHeartbeatInput
): Promise<ActivityHeartbeatResult> {
  return withTransaction(async (client) => {
    const row = await lockActivitySession(client, userId, input.sessionId);
    if (row.status !== "open") {
      throw new AppError(
        "Activity session is no longer open",
        409,
        "ACTIVITY_SESSION_ENDED"
      );
    }
    assertNextSequence(row, input.sequence);

    const nowRes = await client.query<{ now: Date }>("SELECT NOW() AS now");
    const now = nowRes.rows[0].now;
    const credited = await creditSessionInterval(
      client,
      row,
      now,
      input.interactive
    );
    const sessionCreditedSeconds = Number(row.credited_seconds) + credited;

    await client.query(
      `UPDATE user_activity_sessions
       SET last_heartbeat_at = $3::timestamptz, last_sequence = $4::bigint,
           credited_seconds = credited_seconds + $5::int,
           updated_at = $3::timestamptz
       WHERE id = $1 AND user_id = $2`,
      [row.id, userId, now.toISOString(), input.sequence, credited]
    );

    return toHeartbeatResult(
      client.query.bind(client),
      userId,
      row.id,
      row.status,
      credited,
      sessionCreditedSeconds
    );
  });
}

export interface ActivitySessionEndInput {
  sessionId: string;
  sequence?: number;
  interactive?: boolean;
}

/**
 * Ends a session, crediting the final capped interval. Idempotent:
 * ending an already ended/superseded session succeeds with zero new
 * credit, so AppState flapping/retries cannot double-count time.
 */
export async function endActivitySession(
  userId: string,
  input: ActivitySessionEndInput
): Promise<ActivityHeartbeatResult> {
  return withTransaction(async (client) => {
    const row = await lockActivitySession(client, userId, input.sessionId);
    if (row.status !== "open") {
      return toHeartbeatResult(
        client.query.bind(client),
        userId,
        row.id,
        row.status,
        0,
        Number(row.credited_seconds)
      );
    }
    if (input.sequence !== undefined) {
      assertNextSequence(row, input.sequence);
    }

    const nowRes = await client.query<{ now: Date }>("SELECT NOW() AS now");
    const now = nowRes.rows[0].now;
    const credited = await creditSessionInterval(
      client,
      row,
      now,
      input.interactive
    );
    const sessionCreditedSeconds = Number(row.credited_seconds) + credited;

    await client.query(
      `UPDATE user_activity_sessions
       SET status = 'ended', ended_at = $3::timestamptz,
           last_heartbeat_at = $3::timestamptz,
           last_sequence = $4::bigint,
           credited_seconds = credited_seconds + $5::int,
           updated_at = $3::timestamptz
       WHERE id = $1 AND user_id = $2`,
      [
        row.id,
        userId,
        now.toISOString(),
        input.sequence ?? Number(row.last_sequence),
        credited,
      ]
    );

    return toHeartbeatResult(
      client.query.bind(client),
      userId,
      row.id,
      "ended",
      credited,
      sessionCreditedSeconds
    );
  });
}

interface MonetizationRequestRow {
  id: string;
  user_id: string;
  status: MonetizationRequestStatus;
  criteria_snapshot: MonetizationEligibility;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function mapRequestRow(row: MonetizationRequestRow): MonetizationRequest {
  return {
    id: row.id,
    userId: row.user_id,
    status: row.status,
    criteriaSnapshot: row.criteria_snapshot,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at ? row.reviewed_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

const REQUEST_COLUMNS = `
  id, user_id, status, criteria_snapshot, reviewed_by, reviewed_at,
  created_at, updated_at`;

/**
 * Server-side eligibility, computed from live tables on every call.
 * The frontend state is never trusted.
 */
export async function getMonetizationEligibility(
  userId: string
): Promise<MonetizationEligibility> {
  const [mutualsRes, userRes, videosRes, activeDaysSummary] =
    await Promise.all([
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM mutual_friendships
         WHERE user_one_id = $1 OR user_two_id = $1`,
        [userId]
      ),
      query<{ created_at: Date }>("SELECT created_at FROM users WHERE id = $1", [
        userId,
      ]),
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM user_statuses
         WHERE user_id = $1 AND type = 'video'
           AND deleted_at IS NULL AND visibility = 'public'`,
        [userId]
      ),
      getActiveDaysSummary(query, userId),
    ]);

  const mutuals = Number(mutualsRes.rows[0]?.count ?? 0);
  const createdAt = userRes.rows[0]?.created_at;
  const accountAgeDays = createdAt
    ? Math.max(0, Math.floor((Date.now() - createdAt.getTime()) / DAY_MS))
    : 0;
  const videoCount = Number(videosRes.rows[0]?.count ?? 0);
  const {
    activeDays,
    todayActiveSeconds,
    todayQualified: todayActiveQualified,
  } = activeDaysSummary;
  const isActiveDaysMet = activeDays >= REQUIRED_ACTIVE_DAYS;
  const activeDaysProgress =
    REQUIRED_ACTIVE_DAYS > 0
      ? Math.min(1, activeDays / REQUIRED_ACTIVE_DAYS)
      : 1;

  const criteria: MonetizationCriterion[] = [
    {
      key: "mutuals",
      label: `${REQUIRED_MUTUALS.toLocaleString("en-US")} Mutuals`,
      current: mutuals,
      required: REQUIRED_MUTUALS,
      met: mutuals >= REQUIRED_MUTUALS,
    },
    {
      key: "account_age",
      label: `${REQUIRED_ACCOUNT_AGE_DAYS}-Day-Old Account`,
      current: accountAgeDays,
      required: REQUIRED_ACCOUNT_AGE_DAYS,
      met: accountAgeDays >= REQUIRED_ACCOUNT_AGE_DAYS,
    },
    {
      key: "videos",
      label: `${REQUIRED_VIDEO_COUNT} Videos`,
      current: videoCount,
      required: REQUIRED_VIDEO_COUNT,
      met: videoCount >= REQUIRED_VIDEO_COUNT,
    },
    {
      key: "active_days",
      label: `Active Days: ${activeDays}/${REQUIRED_ACTIVE_DAYS}`,
      current: activeDays,
      required: REQUIRED_ACTIVE_DAYS,
      met: isActiveDaysMet,
    },
  ];

  return {
    mutuals,
    requiredMutuals: REQUIRED_MUTUALS,
    accountAgeDays,
    requiredAccountAgeDays: REQUIRED_ACCOUNT_AGE_DAYS,
    videoCount,
    requiredVideoCount: REQUIRED_VIDEO_COUNT,
    activeDays,
    requiredActiveDays: REQUIRED_ACTIVE_DAYS,
    activeDaysWindowDays: ACTIVE_DAYS_WINDOW_DAYS,
    activeDayRequiredSeconds: ACTIVE_DAY_REQUIRED_SECONDS,
    activeDaysProgress,
    todayActiveSeconds,
    todayQualified: todayActiveQualified,
    eligible: criteria.every((criterion) => criterion.met),
    criteria,
  };
}

/**
 * Submits an application after re-verifying eligibility server-side.
 * At most one pending application (and one approval) per user —
 * enforced in SQL partial unique indexes as a backstop.
 */
export async function submitMonetizationRequest(
  userId: string
): Promise<MonetizationRequest> {
  const eligibility = await getMonetizationEligibility(userId);
  if (!eligibility.eligible) {
    throw new AppError(
      "You do not meet all monetization criteria yet",
      403,
      "NOT_ELIGIBLE",
      { criteria: eligibility.criteria }
    );
  }

  const existing = await query<{ status: MonetizationRequestStatus }>(
    `SELECT status FROM monetization_requests
     WHERE user_id = $1 AND status IN ('pending', 'approved')
     ORDER BY created_at DESC LIMIT 1`,
    [userId]
  );
  const existingStatus = existing.rows[0]?.status;
  if (existingStatus === "pending") {
    throw new AppError(
      "A monetization request is already pending",
      409,
      "REQUEST_PENDING"
    );
  }
  if (existingStatus === "approved") {
    throw new AppError("Monetization is already approved", 409, "ALREADY_APPROVED");
  }

  try {
    const res = await query<MonetizationRequestRow>(
      `INSERT INTO monetization_requests (user_id, criteria_snapshot)
       VALUES ($1, $2)
       RETURNING ${REQUEST_COLUMNS}`,
      [userId, JSON.stringify(eligibility)]
    );
    return mapRequestRow(res.rows[0]);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      (error as { code?: string }).code === "23505"
    ) {
      throw new AppError(
        "A monetization request is already pending",
        409,
        "REQUEST_PENDING"
      );
    }
    throw error;
  }
}

export async function getMyMonetizationRequest(
  userId: string
): Promise<MonetizationRequest | null> {
  const res = await query<MonetizationRequestRow>(
    `SELECT ${REQUEST_COLUMNS} FROM monetization_requests
     WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [userId]
  );
  const row = res.rows[0];
  return row ? mapRequestRow(row) : null;
}

/** Admin review. Only a pending request can be decided. */
export async function reviewMonetizationRequest(
  adminUserId: string,
  requestId: string,
  status: "approved" | "rejected"
): Promise<MonetizationRequest> {
  const res = await query<MonetizationRequestRow>(
    `UPDATE monetization_requests
     SET status = $3, reviewed_by = $1, reviewed_at = NOW(), updated_at = NOW()
     WHERE id = $2 AND status = 'pending'
     RETURNING ${REQUEST_COLUMNS}`,
    [adminUserId, requestId, status]
  );
  const row = res.rows[0];
  if (!row) {
    const existing = await query<{ id: string }>(
      "SELECT id FROM monetization_requests WHERE id = $1",
      [requestId]
    );
    if (existing.rowCount === 0) {
      throw new AppError("Monetization request not found", 404, "NOT_FOUND");
    }
    throw new AppError(
      "Only a pending request can be reviewed",
      409,
      "REQUEST_NOT_PENDING"
    );
  }
  return mapRequestRow(row);
}
