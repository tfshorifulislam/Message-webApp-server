import type { PoolClient } from "pg";
import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { isUserOnline } from "../../sockets/presence";
import { AppError } from "../../utils/app-error";
import {
  isVerifiedUntilActive,
  verifiedUntilToIso,
} from "../subscription/verified-status";
import type { PublicUser } from "../users/users.types";
import type {
  FriendshipRelationshipStatusResult,
  FriendshipRequestRecord,
  FriendshipRequestWithUser,
  ListFriendshipsParams,
  MutualFriendRecord,
  PaginatedFriendships,
} from "./friendships.types";

interface UserSummaryRow {
  id: string;
  name: string;
  username: string;
  avatar_url: string | null;
  bio: string;
  is_active: boolean;
  is_verified: boolean;
  verified_until: Date | null;
  last_seen: Date;
}

interface FriendshipRequestRow {
  id: string;
  sender_id: string;
  recipient_id: string;
  status: FriendshipRequestRecord["status"];
  created_at: Date;
  updated_at: Date;
  responded_at: Date | null;
  recipient_read_at: Date | null;
}

interface RequestWithUserRow extends FriendshipRequestRow {
  user_id: string;
  name: string;
  username: string;
  avatar_url: string | null;
  bio: string;
  is_verified: boolean;
  verified_until: Date | null;
  last_seen: Date;
}

function mapPublicUser(row: {
  user_id?: string;
  id?: string;
  name: string;
  username: string;
  avatar_url: string | null;
  bio: string;
  is_verified?: boolean | null;
  verified_until?: Date | null;
  last_seen: Date;
}): PublicUser {
  const id = row.user_id ?? row.id ?? "";
  return {
    id,
    name: row.name,
    username: row.username,
    avatarUrl: row.avatar_url,
    bio: row.bio,
    isVerified: isVerifiedUntilActive(
      row.verified_until,
      Boolean(row.is_verified)
    ),
    verifiedUntil: verifiedUntilToIso(row.verified_until),
    online: isUserOnline(id),
    lastSeen: row.last_seen ? new Date(row.last_seen).toISOString() : null,
  };
}

function mapRequestRow(row: FriendshipRequestRow): FriendshipRequestRecord {
  return {
    id: row.id,
    senderId: row.sender_id,
    recipientId: row.recipient_id,
    status: row.status,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    respondedAt: row.responded_at
      ? new Date(row.responded_at).toISOString()
      : null,
    recipientReadAt: row.recipient_read_at
      ? new Date(row.recipient_read_at).toISOString()
      : null,
  };
}

function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

const USER_SUMMARY_COLUMNS = "id, name, username, avatar_url, bio, is_active, is_verified, verified_until, last_seen";

/**
 * Locks both user rows in canonical (id) order so concurrent operations on
 * the same pair — in either direction — serialize instead of racing or
 * deadlocking. Returns the locked rows keyed by user id.
 */
async function lockUsers(
  client: PoolClient,
  userIds: string[]
): Promise<Map<string, UserSummaryRow>> {
  const result = await client.query<UserSummaryRow>(
    `SELECT ${USER_SUMMARY_COLUMNS}
     FROM users
     WHERE id = ANY($1::uuid[])
     ORDER BY id
     FOR UPDATE`,
    [userIds]
  );
  return new Map(result.rows.map((row) => [row.id, row]));
}

function assertActiveTarget(
  users: Map<string, UserSummaryRow>,
  targetUserId: string
): UserSummaryRow {
  const target = users.get(targetUserId);
  if (!target || !target.is_active) {
    throw new AppError("Target user not found", 404, "USER_NOT_FOUND");
  }
  return target;
}

export async function sendFriendshipRequest(
  senderId: string,
  recipientId: string
): Promise<FriendshipRequestRecord> {
  if (senderId === recipientId) {
    throw new AppError(
      "You cannot send a mutual request to yourself",
      400,
      "SELF_FRIENDSHIP_REQUEST"
    );
  }

  try {
    const record = await withTransaction(async (client) => {
      const users = await lockUsers(client, [senderId, recipientId]);
      assertActiveTarget(users, recipientId);

      const [userOneId, userTwoId] = canonicalPair(senderId, recipientId);
      const checkRes = await client.query<{
        already_friends: boolean;
        has_pending: boolean;
        is_blocked: boolean;
      }>(
        `SELECT
           EXISTS (
             SELECT 1 FROM mutual_friendships
             WHERE user_one_id = $3 AND user_two_id = $4
           ) AS already_friends,
           EXISTS (
             SELECT 1 FROM friendship_requests
             WHERE status = 'pending'
               AND (
                 (sender_id = $1 AND recipient_id = $2)
                 OR (sender_id = $2 AND recipient_id = $1)
               )
           ) AS has_pending,
           EXISTS (
             SELECT 1 FROM user_relationships
             WHERE user_one_id = $3 AND user_two_id = $4
               AND status = 'blocked'
           ) AS is_blocked`,
        [senderId, recipientId, userOneId, userTwoId]
      );
      if (checkRes.rows[0].is_blocked) {
        throw new AppError(
          "Cannot send mutual request because this user is blocked",
          403,
          "RELATIONSHIP_BLOCKED"
        );
      }
      if (checkRes.rows[0].already_friends) {
        throw new AppError(
          "You are already mutual friends with this user",
          409,
          "ALREADY_MUTUAL_FRIENDS"
        );
      }
      if (checkRes.rows[0].has_pending) {
        throw new AppError(
          "A mutual request is already pending between you and this user",
          409,
          "FRIENDSHIP_REQUEST_ALREADY_PENDING"
        );
      }

      const weeklyCountRes = await client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count
         FROM friendship_requests
         WHERE sender_id = $1
           AND created_at >= NOW() - INTERVAL '7 days'`,
        [senderId]
      );
      if ((weeklyCountRes.rows[0]?.count ?? 0) >= 30) {
        const oldestRes = await client.query<{
          oldest_created_at: Date | string | null;
        }>(
          `SELECT MIN(created_at) AS oldest_created_at
           FROM friendship_requests
           WHERE sender_id = $1
             AND created_at >= NOW() - INTERVAL '7 days'`,
          [senderId]
        );
        const oldestCreatedAt = oldestRes.rows[0]?.oldest_created_at;
        let headers: Record<string, string> = {
          "X-Mutual-Weekly-RateLimit-Limit": "30",
          "X-Mutual-Weekly-RateLimit-Remaining": "0",
        };
        if (oldestCreatedAt) {
          const resetMs =
            new Date(oldestCreatedAt).getTime() + 7 * 24 * 60 * 60 * 1000;
          const retryAfterSeconds = Math.max(
            1,
            Math.ceil((resetMs - Date.now()) / 1000)
          );
          headers = {
            ...headers,
            "Retry-After": String(retryAfterSeconds),
            "X-Mutual-Weekly-RateLimit-Reset": String(retryAfterSeconds),
          };
        }
        throw new AppError(
          "Weekly mutual request limit reached",
          429,
          "WEEKLY_MUTUAL_REQUEST_LIMIT_REACHED",
          undefined,
          headers
        );
      }

      const insertRes = await client.query<FriendshipRequestRow>(
        `INSERT INTO friendship_requests (sender_id, recipient_id)
         VALUES ($1, $2)
         RETURNING id, sender_id, recipient_id, status, created_at, updated_at, responded_at, recipient_read_at`,
        [senderId, recipientId]
      );

      return mapRequestRow(insertRes.rows[0]);
    });

    // Notify the recipient in realtime (user:<id> room, same pattern as
    // notification:new) so their unread Mutual badge updates instantly.
    getSocketIO()
      ?.to(`user:${record.recipientId}`)
      .emit("friendship:request_new", {
        requestId: record.id,
        senderId: record.senderId,
        recipientId: record.recipientId,
        createdAt: record.createdAt,
      });

    return record;
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new AppError(
        "A mutual request is already pending between you and this user",
        409,
        "FRIENDSHIP_REQUEST_ALREADY_PENDING"
      );
    }
    throw error;
  }
}

async function respondToFriendshipRequest(
  requestId: string,
  actorId: string,
  action: "accepted" | "rejected"
): Promise<{
  request: FriendshipRequestRecord;
  friendshipId: string | null;
}> {
  return withTransaction(async (client) => {
    const requestRes = await client.query<FriendshipRequestRow>(
      `SELECT id, sender_id, recipient_id, status, created_at, updated_at, responded_at
       FROM friendship_requests
       WHERE id = $1
       FOR UPDATE`,
      [requestId]
    );
    const request = requestRes.rows[0];
    if (!request) {
      throw new AppError(
        "Friendship request not found",
        404,
        "FRIENDSHIP_REQUEST_NOT_FOUND"
      );
    }

    if (request.recipient_id !== actorId) {
      throw new AppError(
        "Only the recipient can respond to this mutual request",
        403,
        "FORBIDDEN_FRIENDSHIP_RESPONSE"
      );
    }

    if (request.status !== "pending") {
      throw new AppError(
        "This mutual request is no longer pending",
        409,
        "FRIENDSHIP_REQUEST_NOT_PENDING"
      );
    }

    let friendshipId: string | null = null;

    if (action === "accepted") {
      const users = await lockUsers(client, [
        request.sender_id,
        request.recipient_id,
      ]);
      assertActiveTarget(users, request.sender_id);
      assertActiveTarget(users, request.recipient_id);

      const [userOneId, userTwoId] = canonicalPair(
        request.sender_id,
        request.recipient_id
      );
      const friendshipRes = await client.query<{ id: string }>(
        `INSERT INTO mutual_friendships (user_one_id, user_two_id, accepted_request_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (user_one_id, user_two_id) DO NOTHING
         RETURNING id`,
        [userOneId, userTwoId, request.id]
      );
      if (!friendshipRes.rows[0]) {
        throw new AppError(
          "You are already mutual friends with this user",
          409,
          "ALREADY_MUTUAL_FRIENDS"
        );
      }
      friendshipId = friendshipRes.rows[0].id;
    }

    const updateRes = await client.query<FriendshipRequestRow>(
      `UPDATE friendship_requests
       SET status = $2, responded_at = NOW(), updated_at = NOW()
       WHERE id = $1
       RETURNING id, sender_id, recipient_id, status, created_at, updated_at, responded_at, recipient_read_at`,
      [request.id, action]
    );

    return { request: mapRequestRow(updateRes.rows[0]), friendshipId };
  });
}

export async function acceptFriendshipRequest(requestId: string, actorId: string) {
  const { request, friendshipId } = await respondToFriendshipRequest(
    requestId,
    actorId,
    "accepted"
  );
  return { ...request, friendshipId, mutual: true };
}

export async function rejectFriendshipRequest(requestId: string, actorId: string) {
  const { request } = await respondToFriendshipRequest(
    requestId,
    actorId,
    "rejected"
  );
  return { ...request, mutual: false };
}

function formatRemainingCooldown(totalSeconds: number): string {
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  if (minutes > 0) {
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  return `${seconds}s`;
}

export async function cancelFriendshipRequest(
  requestId: string,
  actorId: string
): Promise<FriendshipRequestRecord> {
  return withTransaction(async (client) => {
    // Lock the request row first (matching respondToFriendshipRequest's
    // friendship_requests -> users lock order to prevent deadlocks), then
    // lock the sender's user row so concurrent withdrawals by the same user
    // serialize and cannot bypass the 1-per-7-days limit.
    const requestRes = await client.query<FriendshipRequestRow>(
      `SELECT id, sender_id, recipient_id, status, created_at, updated_at, responded_at, recipient_read_at
       FROM friendship_requests
       WHERE id = $1
       FOR UPDATE`,
      [requestId]
    );
    const existing = requestRes.rows[0];
    if (!existing) {
      throw new AppError(
        "Friendship request not found",
        404,
        "FRIENDSHIP_REQUEST_NOT_FOUND"
      );
    }
    if (existing.sender_id !== actorId) {
      throw new AppError(
        "Only the sender can cancel this mutual request",
        403,
        "FORBIDDEN_FRIENDSHIP_CANCEL"
      );
    }
    if (existing.status !== "pending") {
      throw new AppError(
        "This mutual request is no longer pending",
        409,
        "FRIENDSHIP_REQUEST_NOT_PENDING"
      );
    }

    await lockUsers(client, [actorId]);

    const recentWithdrawalRes = await client.query<{
      responded_at: Date;
      next_available_at: Date;
      retry_after_seconds: number;
    }>(
      `SELECT
         responded_at,
         responded_at + INTERVAL '7 days' AS next_available_at,
         GREATEST(
           1,
           CEIL(EXTRACT(EPOCH FROM ((responded_at + INTERVAL '7 days') - NOW())))
         )::int AS retry_after_seconds
       FROM friendship_requests
       WHERE sender_id = $1
         AND status = 'cancelled'
         AND responded_at > NOW() - INTERVAL '7 days'
       ORDER BY responded_at DESC
       LIMIT 1`,
      [actorId]
    );
    const recentWithdrawal = recentWithdrawalRes.rows[0];
    if (recentWithdrawal) {
      const retryAfterSeconds = recentWithdrawal.retry_after_seconds;
      const nextAvailableAt = new Date(
        recentWithdrawal.next_available_at
      ).toISOString();
      throw new AppError(
        `Weekly mutual request withdrawal limit reached. Try again in ${formatRemainingCooldown(retryAfterSeconds)}.`,
        429,
        "WEEKLY_MUTUAL_WITHDRAWAL_LIMIT_REACHED",
        {
          limit: 1,
          windowDays: 7,
          retryAfterSeconds,
          nextAvailableAt,
        },
        {
          "Retry-After": String(retryAfterSeconds),
          "X-Mutual-Withdrawal-Limit": "1",
          "X-Mutual-Withdrawal-Remaining": "0",
          "X-Mutual-Withdrawal-Reset": String(retryAfterSeconds),
        }
      );
    }

    const updateRes = await client.query<FriendshipRequestRow>(
      `UPDATE friendship_requests
       SET status = 'cancelled', responded_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND sender_id = $2 AND status = 'pending'
       RETURNING id, sender_id, recipient_id, status, created_at, updated_at, responded_at, recipient_read_at`,
      [requestId, actorId]
    );
    return mapRequestRow(updateRes.rows[0]);
  });
}

export async function unmutualFriendship(
  actorId: string,
  targetUserId: string
): Promise<{
  userId: string;
  targetUserId: string;
  status: "none";
  isMutual: false;
  removedFriendshipId: string;
}> {
  if (actorId === targetUserId) {
    throw new AppError(
      "You cannot unmutual yourself",
      400,
      "SELF_FRIENDSHIP_REQUEST"
    );
  }

  return withTransaction(async (client) => {
    const users = await lockUsers(client, [actorId, targetUserId]);
    assertActiveTarget(users, targetUserId);

    const [userOneId, userTwoId] = canonicalPair(actorId, targetUserId);
    const deleteRes = await client.query<{ id: string }>(
      `DELETE FROM mutual_friendships
       WHERE user_one_id = $1 AND user_two_id = $2
       RETURNING id`,
      [userOneId, userTwoId]
    );
    if (!deleteRes.rows[0]) {
      throw new AppError(
        "You are not mutual friends with this user",
        404,
        "NOT_MUTUAL_FRIENDS"
      );
    }

    return {
      userId: actorId,
      targetUserId,
      status: "none" as const,
      isMutual: false as const,
      removedFriendshipId: deleteRes.rows[0].id,
    };
  });
}

function buildPaginated<T>(
  items: T[],
  total: number,
  { page, limit }: ListFriendshipsParams
): PaginatedFriendships<T> {
  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function listMutualFriends(
  userId: string,
  { page, limit }: ListFriendshipsParams
): Promise<PaginatedFriendships<MutualFriendRecord>> {
  const offset = (page - 1) * limit;

  const countRes = await query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM mutual_friendships
     WHERE user_one_id = $1 OR user_two_id = $1`,
    [userId]
  );
  const total = Number(countRes.rows[0]?.total ?? 0);

  const result = await query<{
    friendship_id: string;
    created_at: Date;
    user_id: string;
    name: string;
    username: string;
    avatar_url: string | null;
    bio: string;
    is_verified: boolean;
    verified_until: Date | null;
    last_seen: Date;
  }>(
    `SELECT
       mf.id AS friendship_id,
       mf.created_at,
       u.id AS user_id,
       u.name,
       u.username,
       u.avatar_url,
       u.bio,
       u.is_verified,
       u.verified_until,
       u.last_seen
     FROM mutual_friendships mf
     JOIN users u
       ON u.id = CASE WHEN mf.user_one_id = $1 THEN mf.user_two_id ELSE mf.user_one_id END
     WHERE (mf.user_one_id = $1 OR mf.user_two_id = $1)
       AND u.is_active = TRUE
     ORDER BY mf.created_at DESC
     LIMIT $2 OFFSET $3`,
    [userId, limit, offset]
  );

  return buildPaginated(
    result.rows.map((row) => ({
      id: row.friendship_id,
      user: mapPublicUser(row),
      createdAt: new Date(row.created_at).toISOString(),
    })),
    total,
    { page, limit }
  );
}

async function listPendingRequests(
  userId: string,
  direction: "incoming" | "outgoing",
  { page, limit }: ListFriendshipsParams
): Promise<PaginatedFriendships<FriendshipRequestWithUser>> {
  const offset = (page - 1) * limit;
  const ownerColumn = direction === "incoming" ? "recipient_id" : "sender_id";
  const otherColumn = direction === "incoming" ? "sender_id" : "recipient_id";

  const countRes = await query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM friendship_requests
     WHERE ${ownerColumn} = $1 AND status = 'pending'`,
    [userId]
  );
  const total = Number(countRes.rows[0]?.total ?? 0);

  const result = await query<RequestWithUserRow>(
    `SELECT
       fr.id,
       fr.sender_id,
       fr.recipient_id,
       fr.status,
       fr.created_at,
       fr.updated_at,
       fr.responded_at,
       fr.recipient_read_at,
       u.id AS user_id,
       u.name,
       u.username,
       u.avatar_url,
       u.bio,
       u.is_verified,
       u.verified_until,
       u.last_seen
     FROM friendship_requests fr
     JOIN users u ON u.id = fr.${otherColumn}
     WHERE fr.${ownerColumn} = $1 AND fr.status = 'pending' AND u.is_active = TRUE
     ORDER BY fr.created_at DESC
     LIMIT $2 OFFSET $3`,
    [userId, limit, offset]
  );

  return buildPaginated(
    result.rows.map((row) => ({
      ...mapRequestRow(row),
      user: mapPublicUser(row),
      direction,
    })),
    total,
    { page, limit }
  );
}

export async function listIncomingFriendshipRequests(
  userId: string,
  params: ListFriendshipsParams
): Promise<PaginatedFriendships<FriendshipRequestWithUser>> {
  return listPendingRequests(userId, "incoming", params);
}

export async function listOutgoingFriendshipRequests(
  userId: string,
  params: ListFriendshipsParams
): Promise<PaginatedFriendships<FriendshipRequestWithUser>> {
  return listPendingRequests(userId, "outgoing", params);
}

/**
 * Authoritative unread count for the recipient's pending incoming
 * requests (recipient_read_at IS NULL, migration 022). Drives the
 * bottom-navigation Mutual badge; never derived from list totals.
 */
export async function getUnreadIncomingFriendshipRequestsCount(
  userId: string
): Promise<{ unreadCount: number }> {
  const countRes = await query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM friendship_requests
     WHERE recipient_id = $1 AND status = 'pending' AND recipient_read_at IS NULL`,
    [userId]
  );
  return { unreadCount: Number(countRes.rows[0]?.total ?? 0) };
}

/**
 * Stamp recipient_read_at the first time the recipient views a request
 * (idempotent via COALESCE). Scoped to the recipient, so marking another
 * user's request read is indistinguishable from not-found. Returns the
 * updated record plus the fresh authoritative unread count.
 */
export async function markFriendshipRequestAsRead(
  requestId: string,
  actorId: string
): Promise<{ request: FriendshipRequestRecord; unreadCount: number }> {
  const updateRes = await query<FriendshipRequestRow>(
    `UPDATE friendship_requests
     SET recipient_read_at = COALESCE(recipient_read_at, NOW()), updated_at = NOW()
     WHERE id = $1 AND recipient_id = $2
     RETURNING id, sender_id, recipient_id, status, created_at, updated_at, responded_at, recipient_read_at`,
    [requestId, actorId]
  );
  const updated = updateRes.rows[0];
  if (!updated) {
    throw new AppError(
      "Friendship request not found",
      404,
      "FRIENDSHIP_REQUEST_NOT_FOUND"
    );
  }
  const { unreadCount } = await getUnreadIncomingFriendshipRequestsCount(actorId);
  return { request: mapRequestRow(updated), unreadCount };
}

export async function getFriendshipStatus(
  actorId: string,
  targetUserId: string
): Promise<FriendshipRelationshipStatusResult> {
  const base = {
    userId: actorId,
    targetUserId,
    requestId: null as string | null,
    friendshipId: null as string | null,
    friendsSince: null as string | null,
  };

  if (actorId === targetUserId) {
    return { ...base, status: "self", isMutual: false };
  }

  const [userOneId, userTwoId] = canonicalPair(actorId, targetUserId);

  // The three lookups are independent; run them concurrently instead of
  // paying three sequential round trips. Error precedence is unchanged:
  // the target-existence check still runs before any result is returned.
  const [targetRes, friendshipRes, pendingRes, blockRes] = await Promise.all([
    query<{ id: string; is_active: boolean }>(
      "SELECT id, is_active FROM users WHERE id = $1",
      [targetUserId]
    ),
    query<{ id: string; created_at: Date }>(
      `SELECT id, created_at
       FROM mutual_friendships
       WHERE user_one_id = $1 AND user_two_id = $2`,
      [userOneId, userTwoId]
    ),
    query<{ id: string; sender_id: string }>(
      `SELECT id, sender_id
       FROM friendship_requests
       WHERE status = 'pending'
         AND (
           (sender_id = $1 AND recipient_id = $2)
           OR (sender_id = $2 AND recipient_id = $1)
         )
       LIMIT 1`,
      [actorId, targetUserId]
    ),
    query<{ id: string }>(
      `SELECT id
       FROM user_relationships
       WHERE user_one_id = $1 AND user_two_id = $2
         AND status = 'blocked'
       LIMIT 1`,
      [userOneId, userTwoId]
    ),
  ]);

  const target = targetRes.rows[0];
  if (!target || !target.is_active || blockRes.rows[0]) {
    throw new AppError("Target user not found", 404, "USER_NOT_FOUND");
  }

  const friendship = friendshipRes.rows[0];
  if (friendship) {
    return {
      ...base,
      status: "mutual",
      isMutual: true,
      friendshipId: friendship.id,
      friendsSince: new Date(friendship.created_at).toISOString(),
    };
  }

  const pending = pendingRes.rows[0];
  if (pending) {
    return {
      ...base,
      status:
        pending.sender_id === actorId ? "outgoing_pending" : "incoming_pending",
      isMutual: false,
      requestId: pending.id,
    };
  }

  return { ...base, status: "none", isMutual: false };
}

export async function getWeeklyMutualRequestCount(
  senderId: string
): Promise<number> {
  const res = await query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
     FROM friendship_requests
     WHERE sender_id = $1
       AND created_at >= NOW() - INTERVAL '7 days'`,
    [senderId]
  );
  return res.rows[0]?.count ?? 0;
}
