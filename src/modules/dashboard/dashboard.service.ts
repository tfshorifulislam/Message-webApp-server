import { query } from "../../config/database";
import { isVerifiedUntilActive } from "../subscription/verified-status";
import { AppError } from "../../utils/app-error";
import type { DashboardInsights, DashboardPeriod } from "./dashboard.types";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rolling reporting window when the client does not supply one. */
export const DEFAULT_PERIOD_DAYS = 30;
const MAX_PERIOD_DAYS = 366;

/**
 * Resolves the reporting period to concrete bounds. An omitted `to`
 * defaults to the database clock (not the app clock) so views recorded
 * moments ago are never excluded by clock skew; an omitted `from` is
 * one rolling month before `to`. Bounds are half-open [from, to).
 */
export async function resolveDashboardPeriod(input: {
  from?: string;
  to?: string;
}): Promise<DashboardPeriod> {
  let to: Date;
  if (input.to) {
    to = new Date(input.to);
  } else {
    const res = await query<{ now: Date }>("SELECT NOW() AS now");
    to = res.rows[0].now;
  }
  const from = input.from
    ? new Date(input.from)
    : new Date(to.getTime() - DEFAULT_PERIOD_DAYS * DAY_MS);

  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new AppError("Invalid reporting period", 400, "INVALID_PERIOD");
  }
  if (from >= to) {
    throw new AppError(
      "Period start must be before period end",
      400,
      "INVALID_PERIOD"
    );
  }
  if (to.getTime() - from.getTime() > MAX_PERIOD_DAYS * DAY_MS) {
    throw new AppError(
      `Reporting period must not exceed ${MAX_PERIOD_DAYS} days`,
      400,
      "INVALID_PERIOD"
    );
  }
  return { from, to };
}

/**
 * Owner dashboard insights backed by existing tracking tables:
 * - views: organic feed impressions received on the user's posts
 *   (feed_impressions is PK (viewer, post), so a viewer can never
 *   double-count a view; the owner's own impressions are excluded).
 * - newMutuals: mutual_friendships created inside the period.
 */
export async function getDashboardInsights(
  userId: string,
  period: DashboardPeriod
): Promise<DashboardInsights> {
  const [viewsRes, mutualsRes, userRes] = await Promise.all([
    query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM feed_impressions fi
       JOIN user_statuses s ON s.id = fi.status_id
       WHERE s.user_id = $1
         AND fi.user_id <> $1
         AND fi.impressed_at >= $2
         AND fi.impressed_at < $3`,
      [userId, period.from, period.to]
    ),
    query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM mutual_friendships mf
       WHERE (mf.user_one_id = $1 OR mf.user_two_id = $1)
         AND mf.created_at >= $2
         AND mf.created_at < $3`,
      [userId, period.from, period.to]
    ),
    query<{ verified_until: Date | null; expires_at: Date | null }>(
      `SELECT u.verified_until, cs.expires_at
       FROM users u
       LEFT JOIN creator_subscriptions cs ON cs.user_id = u.id
       WHERE u.id = $1`,
      [userId]
    ),
  ]);

  return {
    views: Number(viewsRes.rows[0]?.count ?? 0),
    newMutuals: Number(mutualsRes.rows[0]?.count ?? 0),
    periodStart: period.from.toISOString(),
    periodEnd: period.to.toISOString(),
    // Effective verification only: the paid monthly subscription
    // (`users.verified_until` in the future; legacy subscription row as
    // fallback), never the admin `is_verified` flag. Expired
    // subscriptions read as unverified on every request.
    verified: isVerifiedUntilActive(
      userRes.rows[0]?.verified_until ?? userRes.rows[0]?.expires_at ?? null
    ),
  };
}
