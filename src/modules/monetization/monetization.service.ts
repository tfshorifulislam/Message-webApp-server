import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import type {
  MonetizationCriterion,
  MonetizationEligibility,
  MonetizationRequest,
  MonetizationRequestStatus,
} from "./monetization.types";

/**
 * Fixed product eligibility criteria (all four must be met):
 *  1. At least 300 mutual connections (`mutual_friendships`).
 *  2. Account at least 90 days old (`users.created_at`).
 *  3. At least 5 published reels. Reels in this app are video statuses
 *     (the Reels surface is the video-only status feed), so this counts
 *     the user's public, non-deleted video statuses.
 *  4. Verified account (paid monthly Verified Profile subscription,
 *     `users.verified_until` in the future).
 */
export const REQUIRED_MUTUALS = 300;
export const REQUIRED_ACCOUNT_AGE_DAYS = 90;
export const REQUIRED_REEL_COUNT = 5;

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
  const [mutualsRes, userRes, subscriptionRes, reelsRes] = await Promise.all([
    query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM mutual_friendships
       WHERE user_one_id = $1 OR user_two_id = $1`,
      [userId]
    ),
    query<{ created_at: Date; verified_until: Date | null }>(
      "SELECT created_at, verified_until FROM users WHERE id = $1",
      [userId]
    ),
    query<{ expires_at: Date }>(
      "SELECT expires_at FROM creator_subscriptions WHERE user_id = $1",
      [userId]
    ),
    query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM user_statuses
       WHERE user_id = $1 AND type = 'video'
         AND deleted_at IS NULL AND visibility = 'public'`,
      [userId]
    ),
  ]);

  const mutuals = Number(mutualsRes.rows[0]?.count ?? 0);
  const createdAt = userRes.rows[0]?.created_at;
  const accountAgeDays = createdAt
    ? Math.max(0, Math.floor((Date.now() - createdAt.getTime()) / DAY_MS))
    : 0;
  const subscriptionRow = subscriptionRes.rows[0];
  // The monetization "verified" criterion is the paid monthly Verified
  // Profile subscription. Admin profile verification (users.is_verified)
  // is preserved as a separate feature and is not a monetization
  // criterion. Automatic expiry: a subscription is verified only while
  // its expiry is in the future (backend time), computed on every
  // request. `users.verified_until` is the source of truth (kept in sync
  // with the subscription row by every activation path); the subscription
  // row is only a fallback for rows predating the column.
  const now = new Date();
  const verifiedUntil = userRes.rows[0]?.verified_until ?? null;
  const isVerified =
    verifiedUntil !== null
      ? verifiedUntil > now
      : Boolean(subscriptionRow) && subscriptionRow.expires_at > now;
  const reelCount = Number(reelsRes.rows[0]?.count ?? 0);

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
      key: "reels",
      label: `${REQUIRED_REEL_COUNT} Reels`,
      current: reelCount,
      required: REQUIRED_REEL_COUNT,
      met: reelCount >= REQUIRED_REEL_COUNT,
    },
    {
      key: "verified",
      label: "Verified Account",
      current: isVerified ? 1 : 0,
      required: 1,
      met: isVerified,
    },
  ];

  return {
    mutuals,
    requiredMutuals: REQUIRED_MUTUALS,
    accountAgeDays,
    requiredAccountAgeDays: REQUIRED_ACCOUNT_AGE_DAYS,
    reelCount,
    requiredReelCount: REQUIRED_REEL_COUNT,
    isVerified,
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
