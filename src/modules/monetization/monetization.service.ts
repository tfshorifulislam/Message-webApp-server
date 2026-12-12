import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import type {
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
 * "Active User" bar: at least ACTIVE_USER_MIN_EVENTS measurable actions
 * (messages sent, loves given, posts created, feed views generated)
 * inside the trailing ACTIVE_USER_WINDOW_DAYS window. Accounts are
 * never blanket-marked active.
 */
export const ACTIVE_USER_WINDOW_DAYS = intEnv(
  "MONETIZATION_ACTIVE_WINDOW_DAYS",
  30
);
export const ACTIVE_USER_MIN_EVENTS = intEnv(
  "MONETIZATION_ACTIVE_MIN_EVENTS",
  10
);

const DAY_MS = 24 * 60 * 60 * 1000;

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
  const windowStart = new Date(Date.now() - ACTIVE_USER_WINDOW_DAYS * DAY_MS);
  const [mutualsRes, userRes, videosRes, activityRes] = await Promise.all([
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
    query<{ events: string }>(
      `SELECT (
         (SELECT COUNT(*) FROM messages
          WHERE sender_id = $1 AND created_at >= $2 AND deleted_at IS NULL)
         + (SELECT COUNT(*) FROM status_reactions
            WHERE user_id = $1 AND created_at >= $2)
         + (SELECT COUNT(*) FROM user_statuses
            WHERE user_id = $1 AND created_at >= $2 AND deleted_at IS NULL)
         + (SELECT COUNT(*) FROM feed_impressions
            WHERE user_id = $1 AND impressed_at >= $2)
       )::text AS events`,
      [userId, windowStart]
    ),
  ]);

  const mutuals = Number(mutualsRes.rows[0]?.count ?? 0);
  const createdAt = userRes.rows[0]?.created_at;
  const accountAgeDays = createdAt
    ? Math.max(0, Math.floor((Date.now() - createdAt.getTime()) / DAY_MS))
    : 0;
  const videoCount = Number(videosRes.rows[0]?.count ?? 0);
  const activityEvents = Number(activityRes.rows[0]?.events ?? 0);
  const isActiveUser = activityEvents >= ACTIVE_USER_MIN_EVENTS;
  const activeUserProgress =
    ACTIVE_USER_MIN_EVENTS > 0
      ? Math.min(1, activityEvents / ACTIVE_USER_MIN_EVENTS)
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
      key: "active_user",
      label: "Active User",
      current: activityEvents,
      required: ACTIVE_USER_MIN_EVENTS,
      met: isActiveUser,
    },
  ];

  return {
    mutuals,
    requiredMutuals: REQUIRED_MUTUALS,
    accountAgeDays,
    requiredAccountAgeDays: REQUIRED_ACCOUNT_AGE_DAYS,
    videoCount,
    requiredVideoCount: REQUIRED_VIDEO_COUNT,
    isActiveUser,
    activeUserProgress,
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
