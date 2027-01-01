import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { invalidateSuggestionCache } from "./suggestions.service";
import { SOCKET_EVENTS } from "../../sockets/socket.constants";
import { AppError } from "../../utils/app-error";
import { sendPushToUsers } from "../notifications/push.service";
import { buildPairKey } from "../relationships/relationships.queries";
import {
  isVerifiedUntilActive,
  verifiedUntilToIso,
} from "../subscription/verified-status";
import type {
  FollowButtonState,
  FollowRelationshipStatus,
  FollowUserItem,
  FollowWeeklyQuota,
  PaginatedFollowUsers,
} from "./follows.types";

export const WEEKLY_FOLLOW_LIMIT = 30;

interface QuotaRow {
  week_start: Date | null;
  used_count: number | null;
  current_week_start: Date;
  next_reset_at: Date;
  retry_after_seconds?: string | number;
}

function buildWeeklyQuota(
  used: number,
  nextResetAt: Date
): FollowWeeklyQuota {
  return {
    limit: WEEKLY_FOLLOW_LIMIT,
    used,
    remaining: Math.max(0, WEEKLY_FOLLOW_LIMIT - used),
    resetsAt: new Date(nextResetAt).toISOString(),
  };
}

function computeEffectiveUsed(row: QuotaRow): number {
  if (!row.week_start || row.used_count === null) return 0;
  if (
    new Date(row.week_start).getTime() <
    new Date(row.current_week_start).getTime()
  ) {
    return 0;
  }
  return Math.max(0, Number(row.used_count));
}

function computeFollowStatus(
  viewerId: string,
  targetUserId: string,
  isFollowing: boolean,
  followsMe: boolean
): FollowButtonState {
  if (viewerId === targetUserId) return "self";
  if (isFollowing) return "following";
  if (followsMe) return "follow_back";
  return "follow";
}

export async function followUser(
  followerId: string,
  targetUserId: string
): Promise<FollowRelationshipStatus> {
  if (followerId === targetUserId) {
    throw new AppError("You cannot follow yourself", 400, "CANNOT_FOLLOW_SELF");
  }

  const { pairKey } = buildPairKey(followerId, targetUserId);

  const outcome = await withTransaction(async (client) => {
    // Query 1: Combined target existence/active check, block check, follow state, actor name, and quota snapshot.
    const preRes = await client.query<
      QuotaRow & {
        is_active: boolean;
        followers_count: number;
        following_count: number;
        relationship_status: string | null;
        already_following: boolean;
        follows_me: boolean;
        actor_name: string | null;
      }
    >(
      `SELECT
         t.is_active,
         t.followers_count,
         t.following_count,
         (SELECT status FROM user_relationships WHERE pair_key = $3) AS relationship_status,
         EXISTS(
           SELECT 1 FROM user_follows ef
           WHERE ef.follower_id = $1 AND ef.following_id = $2
         ) AS already_following,
         EXISTS(
           SELECT 1 FROM user_follows rf
           WHERE rf.follower_id = $2 AND rf.following_id = $1
         ) AS follows_me,
         (SELECT name FROM users WHERE id = $1) AS actor_name,
         q.week_start,
         q.used_count,
         (date_trunc('week', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS current_week_start,
         ((date_trunc('week', NOW() AT TIME ZONE 'UTC') + INTERVAL '7 days') AT TIME ZONE 'UTC') AS next_reset_at
       FROM users t
       LEFT JOIN user_follow_weekly_quotas q ON q.user_id = $1
       WHERE t.id = $2`,
      [followerId, targetUserId, pairKey]
    );

    const pre = preRes.rows[0];
    if (!pre || !pre.is_active) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    if (pre.relationship_status === "blocked") {
      throw new AppError(
        "Cannot follow this user due to block settings",
        403,
        "USER_BLOCKED"
      );
    }

    const followsMe = Boolean(pre.follows_me);

    // Idempotent duplicate follow: return immediately without locking or consuming quota.
    if (pre.already_following) {
      return {
        followersCount: Number(pre.followers_count ?? 0),
        followingCount: Number(pre.following_count ?? 0),
        followsMe,
        actorName: pre.actor_name ?? "Someone",
        notification: null,
        weeklyQuota: buildWeeklyQuota(
          computeEffectiveUsed(pre),
          pre.next_reset_at
        ),
      };
    }

    // Query 2: Acquire row lock on follower's weekly quota without heap/WAL writes.
    // Only insert the initial quota row if missing (first-ever follow).
    if (pre.week_start === null) {
      await client.query(
        `INSERT INTO user_follow_weekly_quotas (user_id, week_start, used_count)
         VALUES ($1, (date_trunc('week', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0)
         ON CONFLICT (user_id) DO NOTHING`,
        [followerId]
      );
    }

    const quotaRes = await client.query<QuotaRow>(
      `SELECT
         week_start,
         used_count,
         (date_trunc('week', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS current_week_start,
         ((date_trunc('week', NOW() AT TIME ZONE 'UTC') + INTERVAL '7 days') AT TIME ZONE 'UTC') AS next_reset_at,
         EXTRACT(EPOCH FROM (((date_trunc('week', NOW() AT TIME ZONE 'UTC') + INTERVAL '7 days') AT TIME ZONE 'UTC') - NOW())) AS retry_after_seconds
       FROM user_follow_weekly_quotas
       WHERE user_id = $1
       FOR UPDATE`,
      [followerId]
    );
    const quotaRow = quotaRes.rows[0];
    const effectiveUsed = computeEffectiveUsed(quotaRow);

    if (effectiveUsed >= WEEKLY_FOLLOW_LIMIT) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil(Number(quotaRow.retry_after_seconds ?? 60))
      );
      throw new AppError(
        "Weekly follow limit reached (30 per week). Please try again after Monday 00:00 UTC.",
        429,
        "WEEKLY_FOLLOW_LIMIT_REACHED",
        buildWeeklyQuota(effectiveUsed, quotaRow.next_reset_at),
        {
          "Retry-After": String(retryAfterSeconds),
          "X-Follow-Weekly-Limit": String(WEEKLY_FOLLOW_LIMIT),
          "X-Follow-Weekly-Remaining": "0",
        }
      );
    }

    const notifType: "follow" | "follow_back" = followsMe
      ? "follow_back"
      : "follow";
    const nextUsed = effectiveUsed + 1;

    // Query 3: Combined CTE for follow insert, quota increment, both user counts, and notification insert.
    const mutRes = await client.query<{
      did_insert: boolean;
      followers_count: number | null;
      following_count: number | null;
      notif_id: string | null;
      notif_created_at: Date | null;
    }>(
      `WITH ins AS (
         INSERT INTO user_follows (follower_id, following_id)
         VALUES ($1, $2)
         ON CONFLICT (follower_id, following_id) DO NOTHING
         RETURNING id
       ),
       upd_quota AS (
         UPDATE user_follow_weekly_quotas
         SET week_start = $3, used_count = $4, updated_at = NOW()
         WHERE user_id = $1 AND EXISTS (SELECT 1 FROM ins)
       ),
       upd_users AS (
         UPDATE users u
         SET
           following_count = CASE WHEN u.id = $1 THEN u.following_count + 1 ELSE u.following_count END,
           followers_count = CASE WHEN u.id = $2 THEN u.followers_count + 1 ELSE u.followers_count END
         WHERE u.id IN ($1, $2) AND EXISTS (SELECT 1 FROM ins)
         RETURNING u.id, u.followers_count, u.following_count
       ),
       ins_notif AS (
         INSERT INTO notifications (recipient_id, actor_id, type)
         SELECT $2, $1, $5
         WHERE EXISTS (SELECT 1 FROM ins)
         ON CONFLICT DO NOTHING
         RETURNING id, created_at
       )
       SELECT
         EXISTS (SELECT 1 FROM ins) AS did_insert,
         (SELECT followers_count FROM upd_users WHERE id = $2) AS followers_count,
         (SELECT following_count FROM upd_users WHERE id = $2) AS following_count,
         (SELECT id FROM ins_notif LIMIT 1) AS notif_id,
         (SELECT created_at FROM ins_notif LIMIT 1) AS notif_created_at`,
      [followerId, targetUserId, quotaRow.current_week_start, nextUsed, notifType]
    );

    const mut = mutRes.rows[0];
    const didInsert = Boolean(mut?.did_insert);
    const usedAfter = didInsert ? nextUsed : effectiveUsed;

    return {
      followersCount: Number(
        mut?.followers_count ?? pre.followers_count ?? 0
      ),
      followingCount: Number(
        mut?.following_count ?? pre.following_count ?? 0
      ),
      followsMe,
      actorName: pre.actor_name ?? "Someone",
      notification:
        didInsert && mut?.notif_id && mut?.notif_created_at
          ? {
              id: mut.notif_id,
              type: notifType,
              createdAt: mut.notif_created_at,
            }
          : null,
      weeklyQuota: buildWeeklyQuota(usedAfter, quotaRow.next_reset_at),
    };
  });

  invalidateSuggestionCache(followerId);

  if (outcome.notification) {
    const io = getSocketIO();
    io?.to(`user:${targetUserId}`).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
      id: outcome.notification.id,
      type: outcome.notification.type,
      actorId: followerId,
      recipientId: targetUserId,
      postId: null,
      statusId: null,
      commentId: null,
      readAt: null,
      createdAt: new Date(outcome.notification.createdAt).toISOString(),
    });

    void sendPushToUsers([targetUserId], {
      title: "beeSky",
      body:
        outcome.notification.type === "follow_back"
          ? `${outcome.actorName} followed you back`
          : `${outcome.actorName} started following you`,
      data: {
        type: outcome.notification.type,
        actorId: followerId,
      },
    }).catch((err) => {
      console.error("Failed to send follow push notification:", err);
    });
  }

  return {
    userId: followerId,
    targetUserId,
    isFollowing: true,
    followsMe: outcome.followsMe,
    status: "following",
    followersCount: outcome.followersCount,
    followingCount: outcome.followingCount,
    weeklyQuota: outcome.weeklyQuota,
  };
}

export async function unfollowUser(
  followerId: string,
  targetUserId: string
): Promise<FollowRelationshipStatus> {
  if (followerId === targetUserId) {
    throw new AppError("You cannot unfollow yourself", 400, "CANNOT_FOLLOW_SELF");
  }

  // Single atomic CTE statement: delete follow, decrement counts if deleted, read target state + quota.
  const res = await query<
    QuotaRow & {
      followers_count: number;
      following_count: number;
      follows_me: boolean;
    }
  >(
    `WITH deleted AS (
       DELETE FROM user_follows
       WHERE follower_id = $1 AND following_id = $2
       RETURNING id
     ),
     upd_users AS (
       UPDATE users u
       SET
         following_count = CASE
           WHEN u.id = $1 THEN GREATEST(u.following_count - 1, 0)
           ELSE u.following_count
         END,
         followers_count = CASE
           WHEN u.id = $2 THEN GREATEST(u.followers_count - 1, 0)
           ELSE u.followers_count
         END
       WHERE u.id IN ($1, $2) AND EXISTS (SELECT 1 FROM deleted)
       RETURNING u.id, u.followers_count, u.following_count
     )
     SELECT
       COALESCE((SELECT followers_count FROM upd_users WHERE id = $2), t.followers_count) AS followers_count,
       COALESCE((SELECT following_count FROM upd_users WHERE id = $2), t.following_count) AS following_count,
       EXISTS(
         SELECT 1 FROM user_follows rf
         WHERE rf.follower_id = $2 AND rf.following_id = $1
       ) AS follows_me,
       q.week_start,
       q.used_count,
       (date_trunc('week', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS current_week_start,
       ((date_trunc('week', NOW() AT TIME ZONE 'UTC') + INTERVAL '7 days') AT TIME ZONE 'UTC') AS next_reset_at
     FROM users t
     LEFT JOIN user_follow_weekly_quotas q ON q.user_id = $1
     WHERE t.id = $2`,
    [followerId, targetUserId]
  );

  const row = res.rows[0];
  if (!row) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  invalidateSuggestionCache(followerId);

  const followsMe = Boolean(row.follows_me);

  return {
    userId: followerId,
    targetUserId,
    isFollowing: false,
    followsMe,
    status: followsMe ? "follow_back" : "follow",
    followersCount: Number(row.followers_count ?? 0),
    followingCount: Number(row.following_count ?? 0),
    weeklyQuota: buildWeeklyQuota(
      computeEffectiveUsed(row),
      row.next_reset_at
    ),
  };
}

export async function getFollowStatus(
  viewerId: string,
  targetUserId: string
): Promise<FollowRelationshipStatus> {
  // Single query combining target user counts, follow states, and viewer's weekly quota.
  const res = await query<
    QuotaRow & {
      followers_count: number;
      following_count: number;
      is_following: boolean;
      follows_me: boolean;
    }
  >(
    `SELECT
       u.followers_count,
       u.following_count,
       EXISTS(
         SELECT 1 FROM user_follows f
         WHERE f.follower_id = $1 AND f.following_id = $2
       ) AS is_following,
       EXISTS(
         SELECT 1 FROM user_follows f2
         WHERE f2.follower_id = $2 AND f2.following_id = $1
       ) AS follows_me,
       q.week_start,
       q.used_count,
       (date_trunc('week', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS current_week_start,
       ((date_trunc('week', NOW() AT TIME ZONE 'UTC') + INTERVAL '7 days') AT TIME ZONE 'UTC') AS next_reset_at
     FROM users u
     LEFT JOIN user_follow_weekly_quotas q ON q.user_id = $1
     WHERE u.id = $2 AND u.is_active = TRUE`,
    [viewerId, targetUserId]
  );

  const row = res.rows[0];
  if (!row) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  const isFollowing = viewerId !== targetUserId && Boolean(row.is_following);
  const followsMe = viewerId !== targetUserId && Boolean(row.follows_me);

  return {
    userId: viewerId,
    targetUserId,
    isFollowing,
    followsMe,
    status: computeFollowStatus(viewerId, targetUserId, isFollowing, followsMe),
    followersCount: Number(row.followers_count ?? 0),
    followingCount: Number(row.following_count ?? 0),
    weeklyQuota: buildWeeklyQuota(
      computeEffectiveUsed(row),
      row.next_reset_at
    ),
  };
}

interface FollowListRow {
  follow_id: string;
  created_at: Date;
  id: string;
  name: string;
  username: string;
  avatar_url: string | null;
  bio: string | null;
  is_verified: boolean | null;
  verified_until: Date | null;
  is_following: boolean;
  follows_me: boolean;
}

function mapFollowListRow(row: FollowListRow, viewerId: string): FollowUserItem {
  const isFollowing = viewerId !== row.id && Boolean(row.is_following);
  const followsMe = viewerId !== row.id && Boolean(row.follows_me);

  return {
    id: row.follow_id,
    user: {
      id: row.id,
      name: row.name,
      username: row.username,
      avatarUrl: row.avatar_url,
      bio: row.bio ?? "",
      online: false,
      lastSeen: null,
      isVerified: isVerifiedUntilActive(
        row.verified_until,
        Boolean(row.is_verified)
      ),
      verifiedUntil: verifiedUntilToIso(row.verified_until),
    },
    isFollowing,
    followsMe,
    followStatus: computeFollowStatus(viewerId, row.id, isFollowing, followsMe),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function listFollowRelation(
  viewerId: string,
  targetUserId: string,
  direction: "followers" | "following",
  page: number,
  limit: number
): Promise<PaginatedFollowUsers> {
  const offset = (page - 1) * limit;
  const joinCol = direction === "followers" ? "f.follower_id" : "f.following_id";
  const filterCol = direction === "followers" ? "f.following_id" : "f.follower_id";

  const where = `
    ${filterCol} = $2
    AND u.is_active = TRUE
    AND NOT EXISTS (
      SELECT 1 FROM user_relationships ur
      WHERE ur.status = 'blocked'
        AND (
          (ur.user_one_id = LEAST($1::uuid, u.id) AND ur.user_two_id = GREATEST($1::uuid, u.id))
        )
    )`;

  const [countRes, rowsRes] = await Promise.all([
    query<{ total: string }>(
      `SELECT COUNT(*)::text AS total
       FROM user_follows f
       JOIN users u ON u.id = ${joinCol}
       WHERE ${where}`,
      [viewerId, targetUserId]
    ),
    query<FollowListRow>(
      `SELECT
         f.id AS follow_id,
         f.created_at,
         u.id,
         u.name,
         u.username,
         u.avatar_url,
         u.bio,
         u.is_verified,
         u.verified_until,
         EXISTS(
           SELECT 1 FROM user_follows vf
           WHERE vf.follower_id = $1 AND vf.following_id = u.id
         ) AS is_following,
         EXISTS(
           SELECT 1 FROM user_follows rf
           WHERE rf.follower_id = u.id AND rf.following_id = $1
         ) AS follows_me
       FROM user_follows f
       JOIN users u ON u.id = ${joinCol}
       WHERE ${where}
       ORDER BY f.created_at DESC, f.id DESC
       LIMIT $3 OFFSET $4`,
      [viewerId, targetUserId, limit, offset]
    ),
  ]);

  const total = Number(countRes.rows[0]?.total ?? 0);
  return {
    items: rowsRes.rows.map((row) => mapFollowListRow(row, viewerId)),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function listFollowers(
  viewerId: string,
  targetUserId: string,
  page: number,
  limit: number
): Promise<PaginatedFollowUsers> {
  return listFollowRelation(viewerId, targetUserId, "followers", page, limit);
}

export async function listFollowing(
  viewerId: string,
  targetUserId: string,
  page: number,
  limit: number
): Promise<PaginatedFollowUsers> {
  return listFollowRelation(viewerId, targetUserId, "following", page, limit);
}
