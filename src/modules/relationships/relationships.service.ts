import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { SOCKET_EVENTS } from "../../sockets/socket.constants";
import { AppError } from "../../utils/app-error";
import { terminateActiveCallBetweenUsers } from "../calls/calls.service";
import { invalidateSuggestionCache } from "../follows/suggestions.service";
import type {
  MessageRequestStatus,
  RelationshipStatus,
} from "../conversations/conversations.types";
import {
  isVerifiedUntilActive,
  verifiedUntilToIso,
} from "../subscription/verified-status";
import type { PublicUser } from "../users/users.types";
import {
  buildPairKey,
  getBlockedStatusMapForUser,
  getBlockedUserIdsForUser,
  getRelationshipBetweenUsers,
  type RelationshipRecord,
} from "./relationships.queries";

export {
  buildPairKey,
  getBlockedStatusMapForUser,
  getBlockedUserIdsForUser,
  getRelationshipBetweenUsers,
  type RelationshipRecord,
};

export interface BlockStatusResult {
  userId: string;
  targetUserId: string;
  relationshipStatus: RelationshipStatus;
  requestStatus: MessageRequestStatus;
  blockedBy: string | null;
  conversationIds: string[];
}

export async function blockUser(
  currentUserId: string,
  targetUserId: string
): Promise<BlockStatusResult> {
  if (currentUserId === targetUserId) {
    throw new AppError("You cannot block yourself", 400, "CANNOT_BLOCK_SELF");
  }

  const targetRes = await query<{ id: string; is_active: boolean }>(
    "SELECT id, is_active FROM users WHERE id = $1",
    [targetUserId]
  );
  const target = targetRes.rows[0];
  if (!target || !target.is_active) {
    throw new AppError("Target user not found", 404, "USER_NOT_FOUND");
  }

  const { pairKey, userOneId, userTwoId } = buildPairKey(
    currentUserId,
    targetUserId
  );

  const { conversationIds } = await withTransaction(async (client) => {
    const relRes = await client.query<{ id: string }>(
      `INSERT INTO user_relationships (
         pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by
       )
       VALUES ($1, $2, $3, 'blocked', $4, $4)
       ON CONFLICT (pair_key) DO UPDATE
       SET status = 'blocked',
           blocked_by = $4,
           updated_at = NOW()
       RETURNING id`,
      [pairKey, userOneId, userTwoId, currentUserId]
    );

    const relationshipId = relRes.rows[0]?.id;

    const convRes = await client.query<{ id: string }>(
      `UPDATE conversations c
       SET relationship_id = COALESCE(c.relationship_id, $1),
           request_status = 'rejected',
           updated_at = NOW()
       FROM conversation_participants cp1, conversation_participants cp2
       WHERE c.type = 'private'
         AND cp1.conversation_id = c.id AND cp1.user_id = $2
         AND cp2.conversation_id = c.id AND cp2.user_id = $3
       RETURNING c.id`,
      [relationshipId, currentUserId, targetUserId]
    );

    return {
      conversationIds: convRes.rows.map((row) => row.id),
    };
  });

  invalidateSuggestionCache(currentUserId);
  invalidateSuggestionCache(targetUserId);

  const endedCall = await terminateActiveCallBetweenUsers(
    currentUserId,
    targetUserId
  );

  const io = getSocketIO();
  if (io) {
    const payload = {
      userOneId,
      userTwoId,
      relationshipStatus: "blocked" as RelationshipStatus,
      requestStatus: "rejected" as MessageRequestStatus,
      blockedBy: currentUserId,
      conversationIds,
    };

    io.to(`user:${currentUserId}`).emit(SOCKET_EVENTS.RELATIONSHIP_UPDATED, payload);
    io.to(`user:${targetUserId}`).emit(SOCKET_EVENTS.RELATIONSHIP_UPDATED, payload);

    if (endedCall) {
      const endPayload = {
        callId: endedCall.id,
        conversationId: endedCall.conversationId,
        status: endedCall.status,
        durationSeconds: endedCall.durationSeconds,
        endedBy: currentUserId,
      };
      io.to(`user:${currentUserId}`).emit(SOCKET_EVENTS.CALL_ENDED, endPayload);
      io.to(`user:${targetUserId}`).emit(SOCKET_EVENTS.CALL_ENDED, endPayload);
    }
  }

  return {
    userId: currentUserId,
    targetUserId,
    relationshipStatus: "blocked",
    requestStatus: "rejected",
    blockedBy: currentUserId,
    conversationIds,
  };
}

export async function unblockUser(
  currentUserId: string,
  targetUserId: string
): Promise<BlockStatusResult> {
  if (currentUserId === targetUserId) {
    throw new AppError("You cannot unblock yourself", 400, "CANNOT_UNBLOCK_SELF");
  }

  const { pairKey, userOneId, userTwoId } = buildPairKey(
    currentUserId,
    targetUserId
  );

  const { nextStatus, conversationIds } = await withTransaction(async (client) => {
    const relRes = await client.query<{
      id: string;
      status: RelationshipStatus;
      initiator_id: string;
      blocked_by: string | null;
      accepted_at: Date | null;
    }>(
      `SELECT id, status, initiator_id, blocked_by, accepted_at
       FROM user_relationships
       WHERE pair_key = $1
       FOR UPDATE`,
      [pairKey]
    );

    const rel = relRes.rows[0];
    if (!rel || rel.status !== "blocked") {
      throw new AppError("User is not blocked", 400, "USER_NOT_BLOCKED");
    }

    const canUnblock =
      rel.blocked_by === currentUserId ||
      (rel.blocked_by === null && rel.initiator_id !== currentUserId);

    if (!canUnblock) {
      throw new AppError(
        "Only the user who blocked this conversation can unblock it",
        403,
        "FORBIDDEN_UNBLOCK"
      );
    }

    const restoredStatus: RelationshipStatus = rel.accepted_at
      ? "accepted"
      : "pending";

    await client.query(
      `UPDATE user_relationships
       SET status = $2,
           blocked_by = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [rel.id, restoredStatus]
    );

    const convRes = await client.query<{ id: string }>(
      `UPDATE conversations c
       SET relationship_id = COALESCE(c.relationship_id, $1),
           request_status = $2,
           updated_at = NOW()
       FROM conversation_participants cp1, conversation_participants cp2
       WHERE c.type = 'private'
         AND cp1.conversation_id = c.id AND cp1.user_id = $3
         AND cp2.conversation_id = c.id AND cp2.user_id = $4
       RETURNING c.id`,
      [rel.id, restoredStatus, currentUserId, targetUserId]
    );

    return {
      nextStatus: restoredStatus,
      conversationIds: convRes.rows.map((row) => row.id),
    };
  });

  invalidateSuggestionCache(currentUserId);
  invalidateSuggestionCache(targetUserId);

  const io = getSocketIO();
  if (io) {
    const payload = {
      userOneId,
      userTwoId,
      relationshipStatus: nextStatus,
      requestStatus: nextStatus as MessageRequestStatus,
      blockedBy: null,
      conversationIds,
    };

    io.to(`user:${currentUserId}`).emit(SOCKET_EVENTS.RELATIONSHIP_UPDATED, payload);
    io.to(`user:${targetUserId}`).emit(SOCKET_EVENTS.RELATIONSHIP_UPDATED, payload);
  }

  return {
    userId: currentUserId,
    targetUserId,
    relationshipStatus: nextStatus,
    requestStatus: nextStatus as MessageRequestStatus,
    blockedBy: null,
    conversationIds,
  };
}

export async function listBlockedUsers(
  currentUserId: string
): Promise<PublicUser[]> {
  const res = await query<{
    id: string;
    name: string;
    username: string;
    avatar_url: string | null;
    bio: string;
    is_verified: boolean;
    verified_until: Date | null;
  }>(
    `SELECT u.id, u.name, u.username, u.avatar_url, u.bio, u.is_verified, u.verified_until
     FROM user_relationships ur
     JOIN users u
       ON u.id = CASE
         WHEN ur.user_one_id = $1 THEN ur.user_two_id
         ELSE ur.user_one_id
       END
     WHERE (ur.user_one_id = $1 OR ur.user_two_id = $1)
       AND ur.status = 'blocked'
       AND ur.blocked_by = $1
       AND u.is_active = TRUE
     ORDER BY ur.updated_at DESC`,
    [currentUserId]
  );

  return res.rows.map((row) => ({
    id: row.id,
    name: row.name,
    username: row.username,
    avatarUrl: row.avatar_url,
    bio: row.bio,
    isVerified: isVerifiedUntilActive(row.verified_until, row.is_verified),
    verifiedUntil: verifiedUntilToIso(row.verified_until),
    online: false,
    lastSeen: null,
    isBlocked: true,
    blockedByMe: true,
  }));
}
