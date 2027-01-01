import type { PoolClient } from "pg";
import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { SOCKET_EVENTS } from "../../sockets/socket.constants";
import { isUserOnline } from "../../sockets/presence";
import { AppError } from "../../utils/app-error";
import { deleteCloudinaryAsset } from "../messages/cloudinary.service";
import { messageBatcher, QueuedMessageRecord } from "../messages/message-batcher";
import { buildPairKey, getBlockedUserIdsForUser } from "../relationships/relationships.queries";
import {
  MAX_DISAPPEARING_TTL_SECONDS,
  MIN_DISAPPEARING_TTL_SECONDS,
} from "./conversations.validation";
import {
  ConversationParticipantInfo,
  ConversationRole,
  ConversationSummary,
  MessageRequestStatus,
  PaginatedConversations,
  RelationshipStatus,
} from "./conversations.types";

type ConversationCleanupHook = (conversationId: string) => void;
const conversationCleanupHooks = new Set<ConversationCleanupHook>();

export function registerConversationCleanupHook(
  hook: ConversationCleanupHook
): void {
  conversationCleanupHooks.add(hook);
}

function runConversationCleanupHooks(
  conversationId: string
): Array<{
  cloudinaryPublicId: string;
  cloudinaryResourceType: string | null;
}> {
  const queuedAttachments = messageBatcher.markConversationDeleted(conversationId);
  for (const hook of conversationCleanupHooks) {
    try {
      hook(conversationId);
    } catch {
      // Ignore in-memory cleanup errors after DB commit
    }
  }
  return queuedAttachments;
}

interface DeletedConversationResult {
  participantIds: string[];
  attachmentAssets: Array<{
    cloudinaryPublicId: string;
    cloudinaryResourceType: string | null;
  }>;
}

function destroyConversationAttachmentAssets(
  assets: Array<{
    cloudinaryPublicId: string;
    cloudinaryResourceType: string | null;
  }>
): void {
  for (const asset of assets) {
    const resourceType =
      asset.cloudinaryResourceType === "video" ||
      asset.cloudinaryResourceType === "image" ||
      asset.cloudinaryResourceType === "raw"
        ? asset.cloudinaryResourceType
        : "raw";
    void deleteCloudinaryAsset(
      asset.cloudinaryPublicId,
      resourceType,
      "authenticated"
    ).catch((err) => {
      console.error("[Conversations] Failed to delete Cloudinary attachment:", {
        publicId: asset.cloudinaryPublicId,
        resourceType,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

async function permanentlyDeleteConversationRecords(
  client: PoolClient,
  conversationId: string
): Promise<DeletedConversationResult> {
  // Lock the conversation row exclusively so concurrent sends (which acquire
  // FOR SHARE OF c) serialize cleanly and cannot enqueue after deletion.
  await client.query(
    "SELECT id FROM conversations WHERE id = $1 FOR UPDATE",
    [conversationId]
  );

  const participantRes = await client.query<{ user_id: string }>(
    "SELECT user_id FROM conversation_participants WHERE conversation_id = $1",
    [conversationId]
  );
  const participantIds = participantRes.rows.map((row) => row.user_id);

  const attachmentAssetsRes = await client.query<{
    cloudinary_public_id: string;
    cloudinary_resource_type: string | null;
  }>(
    `SELECT cloudinary_public_id, cloudinary_resource_type
     FROM message_attachments
     WHERE conversation_id = $1
       AND cloudinary_public_id IS NOT NULL`,
    [conversationId]
  );
  const attachmentAssets = attachmentAssetsRes.rows.map((row) => ({
    cloudinaryPublicId: row.cloudinary_public_id,
    cloudinaryResourceType: row.cloudinary_resource_type,
  }));

  await client.query(
    `DELETE FROM call_participants
     WHERE call_id IN (
       SELECT id FROM calls WHERE conversation_id = $1
     )`,
    [conversationId]
  );

  await client.query(
    "DELETE FROM calls WHERE conversation_id = $1",
    [conversationId]
  );

  await client.query(
    `DELETE FROM voice_messages
     WHERE conversation_id = $1`,
    [conversationId]
  );

  await client.query(
    `DELETE FROM message_attachments
     WHERE conversation_id = $1`,
    [conversationId]
  );

  await client.query(
    `DELETE FROM message_reactions
     WHERE message_id IN (
       SELECT id FROM messages WHERE conversation_id = $1
     )`,
    [conversationId]
  );

  await client.query(
    `DELETE FROM starred_messages
     WHERE message_id IN (
       SELECT id FROM messages WHERE conversation_id = $1
     )`,
    [conversationId]
  );

  await client.query(
    `DELETE FROM message_statuses
     WHERE message_id IN (
       SELECT id FROM messages WHERE conversation_id = $1
     )`,
    [conversationId]
  );

  await client.query(
    `UPDATE messages
     SET reply_to_id = NULL,
         forwarded_from_id = NULL
     WHERE conversation_id = $1
       AND (reply_to_id IS NOT NULL OR forwarded_from_id IS NOT NULL)`,
    [conversationId]
  );

  await client.query(
    "DELETE FROM messages WHERE conversation_id = $1",
    [conversationId]
  );

  await client.query(
    "DELETE FROM conversation_participants WHERE conversation_id = $1",
    [conversationId]
  );

  await client.query(
    "DELETE FROM conversations WHERE id = $1",
    [conversationId]
  );

  return { participantIds, attachmentAssets };
}

interface ConversationRow {
  id: string;
  type: "private" | "group";
  name: string | null;
  description: string | null;
  group_avatar_url: string | null;
  created_by: string | null;
  current_user_role: ConversationRole | null;
  relationship_status: RelationshipStatus | null;
  blocked_by: string | null;
  request_status: MessageRequestStatus | null;
  request_initiator_id: string | null;
  request_message_count: string | number | null;
  request_char_count: string | number | null;
  member_count: string;
  is_pinned: boolean;
  is_muted: boolean;
  is_archived?: boolean;
  history_cleared_at?: Date | null;
  disappearing_ttl_seconds?: number | null;
  created_at: Date;
  updated_at: Date;
  other_user_id: string | null;
  other_user_name: string | null;
  other_user_username: string | null;
  other_user_avatar: string | null;
  other_user_last_seen: Date | null;
  last_message_content: string | null;
  last_message_deleted_at: Date | null;
  last_message_created_at: Date | null;
  unread_count: string;
}

function mapConversationRow(row: ConversationRow): ConversationSummary {
  const isGroup = row.type === "group";

  let lastMessage = "";
  if (row.last_message_created_at) {
    lastMessage = row.last_message_deleted_at
      ? "Message deleted"
      : (row.last_message_content ?? "");
  }

  const relationshipStatus: RelationshipStatus =
    row.type === "group"
      ? "accepted"
      : (row.relationship_status ??
        (row.request_status === "rejected"
          ? "blocked"
          : (row.request_status ?? "accepted")));
  const requestStatus: MessageRequestStatus =
    relationshipStatus === "blocked" ? "rejected" : relationshipStatus;
  const blockedBy = isGroup ? null : (row.blocked_by ?? null);
  const isBlocked = !isGroup && relationshipStatus === "blocked";
  const online =
    !isGroup && !isBlocked && row.other_user_id
      ? isUserOnline(row.other_user_id)
      : false;

  const summary: ConversationSummary = {
    id: row.id,
    type: row.type,
    name: isGroup
      ? row.name || "Untitled Group"
      : row.other_user_name || row.name || "Unknown",
    username: isGroup ? "" : row.other_user_username || "",
    avatar: isGroup ? row.group_avatar_url : row.other_user_avatar,
    description: row.description ?? "",
    createdBy: row.created_by ?? null,
    memberCount: Number(row.member_count || 0),
    currentUserRole: row.current_user_role ?? null,
    relationshipStatus,
    blockedBy,
    requestStatus,
    requestInitiatorId: row.type === "group" ? null : (row.request_initiator_id ?? null),
    requestMessageCount: Number(row.request_message_count || 0),
    requestCharCount: Number(row.request_char_count || 0),
    lastMessage,
    lastMessageAt: row.last_message_created_at
      ? row.last_message_created_at.toISOString()
      : null,
    unreadCount: Number(row.unread_count || 0),
    online,
    pinned: row.is_pinned,
    muted: Boolean(row.is_muted),
    archived: Boolean(row.is_archived),
    disappearingTtlSeconds: row.disappearing_ttl_seconds ?? null,
    participant:
      !isGroup && row.other_user_id
        ? {
            id: row.other_user_id,
            name: row.other_user_name || "Unknown",
            username: row.other_user_username || "",
            avatarUrl: row.other_user_avatar,
            online,
            lastSeen: isBlocked
              ? null
              : row.other_user_last_seen
                ? row.other_user_last_seen.toISOString()
                : new Date().toISOString(),
          }
        : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };

  return summary;
}

function applyQueuedSummaryOverlay(
  summary: ConversationSummary,
  queuedMessages: QueuedMessageRecord[] | undefined,
  currentUserId: string,
  historyClearedAt?: Date | null
): ConversationSummary {
  if (!queuedMessages || queuedMessages.length === 0) {
    return summary;
  }

  const nowMs = messageBatcher.nowAligned().getTime();
  const clearedMs = historyClearedAt ? historyClearedAt.getTime() : null;
  const visible = queuedMessages.filter(
    (m) =>
      (clearedMs === null || m.createdAt.getTime() > clearedMs) &&
      (!m.expiresAt || m.expiresAt.getTime() > nowMs)
  );
  if (visible.length === 0) {
    return summary;
  }

  let latestMsg: QueuedMessageRecord | null = null;
  let extraUnread = 0;

  for (const m of visible) {
    if (!latestMsg || m.createdAt.getTime() > latestMsg.createdAt.getTime()) {
      latestMsg = m;
    }
    const status = m.recipientStatuses.get(currentUserId);
    if (!m.deletedAt && status && status !== "read") {
      extraUnread += 1;
    }
  }

  const currentLastMs = summary.lastMessageAt
    ? Date.parse(summary.lastMessageAt)
    : 0;
  const shouldReplaceLast =
    latestMsg !== null && latestMsg.createdAt.getTime() >= currentLastMs;

  return {
    ...summary,
    lastMessage: shouldReplaceLast
      ? latestMsg!.deletedAt
        ? "Message deleted"
        : latestMsg!.content
      : summary.lastMessage,
    lastMessageAt: shouldReplaceLast
      ? latestMsg!.createdAt.toISOString()
      : summary.lastMessageAt,
    unreadCount: summary.unreadCount + extraUnread,
  };
}

export async function assertConversationParticipant(
  conversationId: string,
  userId: string
): Promise<{
  role: ConversationRole;
  type: "private" | "group";
  is_hidden?: boolean;
  history_cleared_at?: Date | null;
}> {
  const result = await query<{
    role: ConversationRole;
    type: "private" | "group";
    is_hidden: boolean;
    history_cleared_at: Date | null;
  }>(
    `SELECT cp.role, c.type, cp.is_hidden, cp.history_cleared_at
     FROM conversation_participants cp
     JOIN conversations c ON c.id = cp.conversation_id
     WHERE cp.conversation_id = $1 AND cp.user_id = $2`,
    [conversationId, userId]
  );

  const row = result.rows[0];
  if (!row) {
    throw new AppError(
      "You do not have access to this conversation",
      403,
      "FORBIDDEN_CONVERSATION"
    );
  }

  return row;
}

export async function assertGroupAdmin(
  conversationId: string,
  userId: string
): Promise<void> {
  const convResult = await query<{ type: "private" | "group" }>(
    "SELECT type FROM conversations WHERE id = $1",
    [conversationId]
  );

  const conv = convResult.rows[0];
  if (!conv) {
    throw new AppError("Conversation not found", 404, "CONVERSATION_NOT_FOUND");
  }

  if (conv.type !== "group") {
    throw new AppError(
      "This action is only supported for group conversations",
      400,
      "NOT_A_GROUP"
    );
  }

  const membership = await assertConversationParticipant(conversationId, userId);
  if (membership.role !== "admin") {
    throw new AppError(
      "Only group admins can perform this action",
      403,
      "ADMIN_REQUIRED"
    );
  }
}

export async function assertGroupConversation(
  conversationId: string,
  userId: string
): Promise<{ role: ConversationRole }> {
  const convResult = await query<{ type: "private" | "group" }>(
    "SELECT type FROM conversations WHERE id = $1",
    [conversationId]
  );

  const conv = convResult.rows[0];
  if (!conv) {
    throw new AppError("Conversation not found", 404, "CONVERSATION_NOT_FOUND");
  }

  if (conv.type !== "group") {
    throw new AppError(
      "This action is only supported for group conversations",
      400,
      "NOT_A_GROUP"
    );
  }

  const membership = await assertConversationParticipant(conversationId, userId);
  return { role: membership.role };
}

export async function getUserConversationIds(userId: string): Promise<string[]> {
  const result = await query<{ conversation_id: string }>(
    "SELECT conversation_id FROM conversation_participants WHERE user_id = $1",
    [userId]
  );
  return result.rows.map((row) => row.conversation_id);
}

export async function getUserActiveConversationIds(userId: string): Promise<string[]> {
  const result = await query<{ conversation_id: string }>(
    "SELECT conversation_id FROM conversation_participants WHERE user_id = $1 AND is_hidden = FALSE",
    [userId]
  );
  return result.rows.map((row) => row.conversation_id);
}

export async function getVisiblePresenceConversationIds(
  userId: string
): Promise<string[]> {
  const result = await query<{ conversation_id: string }>(
    `SELECT cp.conversation_id
     FROM conversation_participants cp
     JOIN conversations c ON c.id = cp.conversation_id
     LEFT JOIN user_relationships ur ON ur.id = c.relationship_id
     WHERE cp.user_id = $1
       AND (
         c.type = 'group'
         OR COALESCE(
              ur.status,
              CASE WHEN c.request_status = 'rejected' THEN 'blocked' ELSE c.request_status END
            ) != 'blocked'
       )`,
    [userId]
  );
  return result.rows.map((row) => row.conversation_id);
}

export async function getPresenceAudienceUserIds(
  userId: string
): Promise<string[]> {
  const result = await query<{ user_id: string }>(
    `SELECT DISTINCT cp_other.user_id
     FROM conversation_participants cp_self
     JOIN conversation_participants cp_other
       ON cp_other.conversation_id = cp_self.conversation_id
      AND cp_other.user_id != $1
     WHERE cp_self.user_id = $1
       AND NOT EXISTS (
         SELECT 1
         FROM user_relationships ur
         WHERE (
             (ur.user_one_id = $1 AND ur.user_two_id = cp_other.user_id)
             OR (ur.user_one_id = cp_other.user_id AND ur.user_two_id = $1)
           )
           AND ur.status = 'blocked'
       )`,
    [userId]
  );
  return result.rows.map((row) => row.user_id);
}

export async function isPrivateConversationBlocked(
  conversationId: string
): Promise<boolean> {
  const result = await query<{
    type: "private" | "group";
    relationship_status: RelationshipStatus | null;
    request_status: MessageRequestStatus | null;
  }>(
    `SELECT
       c.type,
       ur.status AS relationship_status,
       c.request_status
     FROM conversations c
     LEFT JOIN user_relationships ur ON ur.id = c.relationship_id
     WHERE c.id = $1`,
    [conversationId]
  );

  const row = result.rows[0];
  if (!row || row.type !== "private") {
    return false;
  }

  return row.relationship_status === "blocked" || row.request_status === "rejected";
}

export async function getConversationParticipantIds(
  conversationId: string
): Promise<string[]> {
  const result = await query<{ user_id: string }>(
    "SELECT user_id FROM conversation_participants WHERE conversation_id = $1",
    [conversationId]
  );
  return result.rows.map((row) => row.user_id);
}

export async function getConversationById(
  conversationId: string,
  currentUserId: string
): Promise<ConversationSummary> {
  await assertConversationParticipant(conversationId, currentUserId);

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await messageBatcher.waitForActiveFlush();
    }
    const epochBefore = messageBatcher.getFlushEpoch();

    const result = await query<ConversationRow>(
      `SELECT
         c.id,
         c.type,
         c.name,
         c.description,
         c.avatar_url AS group_avatar_url,
         c.created_by,
         cp_self.role AS current_user_role,
         COALESCE(
           ur.status,
           CASE WHEN c.request_status = 'rejected' THEN 'blocked' ELSE c.request_status END
         ) AS relationship_status,
         ur.blocked_by,
         c.request_status,
         COALESCE(ur.initiator_id, c.request_initiator_id) AS request_initiator_id,
         COALESCE(ur.pending_message_count, req_stats.message_count, 0) AS request_message_count,
         COALESCE(ur.pending_char_count, req_stats.char_count, 0) AS request_char_count,
         (
           SELECT COUNT(*)
           FROM conversation_participants cp_cnt
           WHERE cp_cnt.conversation_id = c.id
         ) AS member_count,
         cp_self.is_pinned,
         cp_self.is_muted,
         cp_self.is_archived,
         cp_self.history_cleared_at,
         c.disappearing_ttl_seconds,
         c.created_at,
         c.updated_at,
         u.id AS other_user_id,
         u.name AS other_user_name,
         u.username AS other_user_username,
         u.avatar_url AS other_user_avatar,
         u.last_seen AS other_user_last_seen,
         lm.content AS last_message_content,
         lm.deleted_at AS last_message_deleted_at,
         lm.created_at AS last_message_created_at,
         (
           SELECT COUNT(*)
           FROM message_statuses ms
           JOIN messages m2 ON m2.id = ms.message_id
           WHERE m2.conversation_id = c.id
             AND m2.deleted_at IS NULL
             AND (m2.expires_at IS NULL OR m2.expires_at > NOW())
             AND (cp_self.history_cleared_at IS NULL OR m2.created_at > cp_self.history_cleared_at)
             AND ms.user_id = $2
             AND ms.status != 'read'
         ) AS unread_count
       FROM conversations c
       JOIN conversation_participants cp_self
         ON cp_self.conversation_id = c.id AND cp_self.user_id = $2
       LEFT JOIN user_relationships ur
         ON ur.id = c.relationship_id
       LEFT JOIN conversation_participants cp_other
         ON c.type = 'private' AND cp_other.conversation_id = c.id AND cp_other.user_id != $2
       LEFT JOIN users u ON u.id = cp_other.user_id
       LEFT JOIN LATERAL (
         SELECT m.content, m.deleted_at, m.created_at
         FROM messages m
         WHERE m.conversation_id = c.id
           AND (m.expires_at IS NULL OR m.expires_at > NOW())
           AND (cp_self.history_cleared_at IS NULL OR m.created_at > cp_self.history_cleared_at)
         ORDER BY m.created_at DESC
         LIMIT 1
       ) lm ON TRUE
       LEFT JOIN LATERAL (
         SELECT
           COUNT(*)::int AS message_count,
           COALESCE(SUM(CHAR_LENGTH(m_req.content)), 0)::int AS char_count
         FROM messages m_req
         WHERE m_req.conversation_id = c.id
           AND c.request_initiator_id IS NOT NULL
           AND m_req.sender_id = c.request_initiator_id
       ) req_stats ON c.type = 'private' AND ur.id IS NULL AND c.request_status = 'pending'
       WHERE c.id = $1 AND cp_self.is_hidden = FALSE`,
      [conversationId, currentUserId]
    );

    if (attempt === 0 && messageBatcher.getFlushEpoch() !== epochBefore) {
      continue;
    }

    const row = result.rows[0];
    if (!row) {
      throw new AppError("Conversation not found", 404, "CONVERSATION_NOT_FOUND");
    }

    const summary = mapConversationRow(row);
    const queued = messageBatcher.getForConversation(conversationId);
    return applyQueuedSummaryOverlay(
      summary,
      queued,
      currentUserId,
      row.history_cleared_at ?? null
    );
  }

  throw new AppError("Conversation not found", 404, "CONVERSATION_NOT_FOUND");
}

export async function listUserConversations(
  currentUserId: string,
  search: string,
  page: number,
  limit: number
): Promise<PaginatedConversations> {
  const cleanedSearch = search.replace(/^@+/, "").trim();
  const offset = (page - 1) * limit;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await messageBatcher.waitForActiveFlush();
    }

    const epochBefore = messageBatcher.getFlushEpoch();
    const queuedByConv = messageBatcher.getQueuedForUserInConversations(currentUserId);
    const queuedConvIds = Array.from(queuedByConv.keys());

    const cleanedLike = cleanedSearch
      ? `%${cleanedSearch.replace(/[\\%_]/g, "\\$&")}%`
      : "";

    const whereSearch = cleanedSearch
      ? `AND (
           LOWER(COALESCE(u.name, '')) LIKE LOWER($2) ESCAPE '\\'
           OR LOWER(COALESCE(u.username, '')) LIKE LOWER($2) ESCAPE '\\'
           OR (c.type = 'group' AND LOWER(COALESCE(c.name, '')) LIKE LOWER($2) ESCAPE '\\')
         )`
      : "";

    const countQueuedParamIdx = cleanedSearch ? "$3" : "$2";

    const buildVisibilityClause = (queuedParamExpr: string | null) => `
      AND NOT (
        c.type = 'private'
        AND COALESCE(ur.status, c.request_status) = 'pending'
        AND COALESCE(ur.initiator_id, c.request_initiator_id) IS NOT NULL
        AND COALESCE(ur.initiator_id, c.request_initiator_id) != $1
        AND NOT (
          EXISTS (
            SELECT 1
            FROM messages m_vis
            WHERE m_vis.conversation_id = c.id
              AND (cp_self.history_cleared_at IS NULL OR m_vis.created_at > cp_self.history_cleared_at)
          )
          ${queuedParamExpr ? `OR c.id = ANY(${queuedParamExpr}::uuid[])` : ""}
        )
      )
      AND NOT (
        c.type = 'private'
        AND ur.accepted_at IS NULL
        AND COALESCE(ur.status, CASE WHEN c.request_status = 'rejected' THEN 'blocked' ELSE c.request_status END) = 'blocked'
        AND COALESCE(ur.initiator_id, c.request_initiator_id) IS NOT NULL
        AND COALESCE(ur.initiator_id, c.request_initiator_id) != $1
      )
    `;

    const countVisibilityClause = buildVisibilityClause(
      queuedConvIds.length > 0 ? countQueuedParamIdx : null
    );

    const countParams: unknown[] = cleanedSearch
      ? [currentUserId, cleanedLike]
      : [currentUserId];
    if (queuedConvIds.length > 0) {
      countParams.push(queuedConvIds);
    }

    const listParams: unknown[] = cleanedSearch
      ? [currentUserId, cleanedLike, limit, offset]
      : [currentUserId, limit, offset];

    const limitParamIdx = cleanedSearch ? "$3" : "$2";
    const offsetParamIdx = cleanedSearch ? "$4" : "$3";
    let listQueuedParamIdx: string | null = null;
    if (queuedConvIds.length > 0) {
      listParams.push(queuedConvIds);
      listQueuedParamIdx = `$${listParams.length}`;
    }
    const listVisibilityClause = buildVisibilityClause(listQueuedParamIdx);

    const [countResult, result] = await Promise.all([
      query<{ total: string }>(
        `SELECT COUNT(DISTINCT c.id) AS total
         FROM conversations c
         JOIN conversation_participants cp_self
           ON cp_self.conversation_id = c.id AND cp_self.user_id = $1
         LEFT JOIN user_relationships ur
           ON ur.id = c.relationship_id
         LEFT JOIN conversation_participants cp_other
           ON c.type = 'private' AND cp_other.conversation_id = c.id AND cp_other.user_id != $1
         LEFT JOIN users u ON u.id = cp_other.user_id
         WHERE cp_self.is_hidden = FALSE ${countVisibilityClause} ${whereSearch}`,
        countParams
      ),
      query<ConversationRow>(
        `SELECT
           c.id,
           c.type,
           c.name,
           c.description,
           c.avatar_url AS group_avatar_url,
           c.created_by,
           cp_self.role AS current_user_role,
           COALESCE(
             ur.status,
             CASE WHEN c.request_status = 'rejected' THEN 'blocked' ELSE c.request_status END
           ) AS relationship_status,
           ur.blocked_by,
           c.request_status,
           COALESCE(ur.initiator_id, c.request_initiator_id) AS request_initiator_id,
           COALESCE(ur.pending_message_count, req_stats.message_count, 0) AS request_message_count,
           COALESCE(ur.pending_char_count, req_stats.char_count, 0) AS request_char_count,
           (
             SELECT COUNT(*)
             FROM conversation_participants cp_cnt
             WHERE cp_cnt.conversation_id = c.id
           ) AS member_count,
           cp_self.is_pinned,
           cp_self.is_muted,
           cp_self.is_archived,
           cp_self.history_cleared_at,
           c.disappearing_ttl_seconds,
           c.created_at,
           c.updated_at,
           u.id AS other_user_id,
           u.name AS other_user_name,
           u.username AS other_user_username,
           u.avatar_url AS other_user_avatar,
           u.last_seen AS other_user_last_seen,
           lm.content AS last_message_content,
           lm.deleted_at AS last_message_deleted_at,
           lm.created_at AS last_message_created_at,
           (
             SELECT COUNT(*)
             FROM message_statuses ms
             JOIN messages m2 ON m2.id = ms.message_id
             WHERE m2.conversation_id = c.id
               AND m2.deleted_at IS NULL
               AND (m2.expires_at IS NULL OR m2.expires_at > NOW())
               AND (cp_self.history_cleared_at IS NULL OR m2.created_at > cp_self.history_cleared_at)
               AND ms.user_id = $1
               AND ms.status != 'read'
           ) AS unread_count
         FROM conversations c
         JOIN conversation_participants cp_self
           ON cp_self.conversation_id = c.id AND cp_self.user_id = $1
         LEFT JOIN user_relationships ur
           ON ur.id = c.relationship_id
         LEFT JOIN conversation_participants cp_other
           ON c.type = 'private' AND cp_other.conversation_id = c.id AND cp_other.user_id != $1
         LEFT JOIN users u ON u.id = cp_other.user_id
         LEFT JOIN LATERAL (
           SELECT m.content, m.deleted_at, m.created_at
           FROM messages m
           WHERE m.conversation_id = c.id
             AND (m.expires_at IS NULL OR m.expires_at > NOW())
             AND (cp_self.history_cleared_at IS NULL OR m.created_at > cp_self.history_cleared_at)
           ORDER BY m.created_at DESC
           LIMIT 1
         ) lm ON TRUE
         LEFT JOIN LATERAL (
           SELECT
             COUNT(*)::int AS message_count,
             COALESCE(SUM(CHAR_LENGTH(m_req.content)), 0)::int AS char_count
           FROM messages m_req
           WHERE m_req.conversation_id = c.id
             AND c.request_initiator_id IS NOT NULL
             AND m_req.sender_id = c.request_initiator_id
         ) req_stats ON c.type = 'private' AND ur.id IS NULL AND c.request_status = 'pending'
         WHERE cp_self.is_hidden = FALSE ${listVisibilityClause} ${whereSearch}
         ORDER BY cp_self.is_pinned DESC, COALESCE(lm.created_at, c.updated_at) DESC
         LIMIT ${limitParamIdx} OFFSET ${offsetParamIdx}`,
        listParams
      ),
    ]);

    const total = Number(countResult.rows[0]?.total || 0);

    if (attempt === 0 && messageBatcher.getFlushEpoch() !== epochBefore) {
      continue;
    }

    const items = result.rows.map((row) => {
      const summary = mapConversationRow(row);
      return applyQueuedSummaryOverlay(
        summary,
        queuedByConv.get(row.id),
        currentUserId,
        row.history_cleared_at ?? null
      );
    });

    if (queuedByConv.size > 0) {
      items.sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        const aTime = Date.parse(a.lastMessageAt ?? a.updatedAt);
        const bTime = Date.parse(b.lastMessageAt ?? b.updatedAt);
        return bTime - aTime;
      });
    }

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

  return {
    items: [],
    pagination: { page, limit, total: 0, totalPages: 1 },
  };
}

export async function createOrGetPrivateConversation(
  currentUserId: string,
  input: { participantId?: string; username?: string }
): Promise<{ conversation: ConversationSummary; created: boolean }> {
  let targetUserId = input.participantId;

  if (!targetUserId && input.username) {
    const userRes = await query<{ id: string; is_active: boolean }>(
      "SELECT id, is_active FROM users WHERE LOWER(username) = LOWER($1)",
      [input.username]
    );
    const target = userRes.rows[0];
    if (!target || !target.is_active) {
      throw new AppError("Target user not found", 404, "USER_NOT_FOUND");
    }
    targetUserId = target.id;
  }

  if (!targetUserId) {
    throw new AppError("Target user is required", 400, "INVALID_INPUT");
  }

  if (targetUserId === currentUserId) {
    throw new AppError(
      "Cannot start a conversation with yourself",
      400,
      "SELF_CONVERSATION_NOT_ALLOWED"
    );
  }

  const targetCheck = await query<{ id: string; is_active: boolean }>(
    "SELECT id, is_active FROM users WHERE id = $1",
    [targetUserId]
  );

  const targetUser = targetCheck.rows[0];
  if (!targetUser || !targetUser.is_active) {
    throw new AppError("Target user not found", 404, "USER_NOT_FOUND");
  }

  const { pairKey: directKey, userOneId, userTwoId } = buildPairKey(
    currentUserId,
    targetUserId
  );

  const { conversationId, created } = await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO user_relationships (pair_key, user_one_id, user_two_id, status, initiator_id)
       VALUES ($1, $2, $3, 'pending', $4)
       ON CONFLICT (pair_key) DO NOTHING`,
      [directKey, userOneId, userTwoId, currentUserId]
    );

    const relRes = await client.query<{
      id: string;
      status: RelationshipStatus;
      initiator_id: string;
      blocked_by: string | null;
    }>(
      `SELECT id, status, initiator_id, blocked_by
       FROM user_relationships
       WHERE pair_key = $1
       FOR UPDATE`,
      [directKey]
    );

    const rel = relRes.rows[0];
    if (!rel) {
      throw new AppError("Failed to resolve relationship", 500, "RELATIONSHIP_ERROR");
    }

    const existingVisible = await client.query<{ id: string }>(
      `SELECT c.id
       FROM conversations c
       JOIN conversation_participants cp_self
         ON cp_self.conversation_id = c.id AND cp_self.user_id = $1 AND cp_self.is_hidden = FALSE
       JOIN conversation_participants cp_other
         ON cp_other.conversation_id = c.id AND cp_other.user_id = $2
       WHERE c.type = 'private'
       ORDER BY c.updated_at DESC
       LIMIT 1`,
      [currentUserId, targetUserId]
    );

    if (existingVisible.rows[0]) {
      const convId = existingVisible.rows[0].id;
      if (rel.status === "accepted") {
        await client.query(
          `UPDATE conversations
           SET relationship_id = COALESCE(relationship_id, $1),
               request_status = 'accepted',
               updated_at = NOW()
           WHERE id = $2 AND (relationship_id IS NULL OR request_status != 'accepted')`,
          [rel.id, convId]
        );
      }
      return { conversationId: convId, created: false };
    }

    if (rel.status === "blocked") {
      if (rel.blocked_by !== currentUserId) {
        throw new AppError(
          "You cannot message this user",
          403,
          "RELATIONSHIP_BLOCKED"
        );
      }

      const hiddenConv = await client.query<{ id: string }>(
        `SELECT c.id
         FROM conversations c
         JOIN conversation_participants cp_self
           ON cp_self.conversation_id = c.id AND cp_self.user_id = $1
         JOIN conversation_participants cp_other
           ON cp_other.conversation_id = c.id AND cp_other.user_id = $2
         WHERE c.type = 'private'
         ORDER BY c.updated_at DESC
         LIMIT 1`,
        [currentUserId, targetUserId]
      );

      if (hiddenConv.rows[0]) {
        await client.query(
          `UPDATE conversation_participants
           SET is_hidden = FALSE
           WHERE conversation_id = $1 AND user_id = $2`,
          [hiddenConv.rows[0].id, currentUserId]
        );
        return { conversationId: hiddenConv.rows[0].id, created: false };
      }

      throw new AppError(
        "Unblock this user before starting a new conversation",
        403,
        "RELATIONSHIP_BLOCKED"
      );
    }

    const convRequestStatus: MessageRequestStatus =
      rel.status === "accepted" ? "accepted" : "pending";

    const inserted = await client.query<{ id: string }>(
      `INSERT INTO conversations (type, direct_key, relationship_id, request_status, request_initiator_id)
       VALUES ('private', $1, $2, $3, $4)
       RETURNING id`,
      [directKey, rel.id, convRequestStatus, rel.initiator_id]
    );

    const convId = inserted.rows[0]?.id;
    if (!convId) {
      throw new AppError("Failed to create conversation", 500, "CONVERSATION_ERROR");
    }

    await client.query(
      `INSERT INTO conversation_participants (conversation_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')
       ON CONFLICT (conversation_id, user_id) DO NOTHING`,
      [convId, currentUserId, targetUserId]
    );

    return { conversationId: convId, created: true };
  });

  const conversation = await getConversationById(conversationId, currentUserId);

  if (created) {
    const io = getSocketIO();
    if (io) {
      io.in(`user:${currentUserId}`).socketsJoin(
        `conversation:${conversationId}`
      );
      io.in(`user:${targetUserId}`).socketsJoin(
        `conversation:${conversationId}`
      );
    }
  }

  return { conversation, created };
}

export async function createGroupConversation(
  currentUserId: string,
  input: {
    name: string;
    description?: string;
    avatarUrl?: string | null;
    memberIds: string[];
  }
): Promise<ConversationSummary> {
  const uniqueMemberIds = Array.from(
    new Set(input.memberIds.filter((id) => id !== currentUserId))
  );

  if (uniqueMemberIds.length === 0) {
    throw new AppError(
      "At least one other member is required to create a group",
      400,
      "GROUP_MEMBERS_REQUIRED"
    );
  }

  const usersCheck = await query<{ id: string }>(
    "SELECT id FROM users WHERE id = ANY($1::uuid[]) AND is_active = TRUE",
    [uniqueMemberIds]
  );

  if (usersCheck.rows.length !== uniqueMemberIds.length) {
    throw new AppError(
      "One or more selected users were not found",
      404,
      "USER_NOT_FOUND"
    );
  }

  const conversationId = await withTransaction(async (client) => {
    const convRes = await client.query<{ id: string }>(
      `INSERT INTO conversations (type, name, description, avatar_url, created_by)
       VALUES ('group', $1, $2, $3, $4)
       RETURNING id`,
      [
        input.name.trim(),
        (input.description ?? "").trim(),
        input.avatarUrl ?? null,
        currentUserId,
      ]
    );

    const convId = convRes.rows[0].id;

    await client.query(
      `INSERT INTO conversation_participants (conversation_id, user_id, role)
       VALUES ($1, $2, 'admin')`,
      [convId, currentUserId]
    );

    if (uniqueMemberIds.length > 0) {
      await client.query(
        `INSERT INTO conversation_participants (conversation_id, user_id, role)
         SELECT $1, user_id, 'member'
         FROM unnest($2::uuid[]) AS t(user_id)
         ON CONFLICT (conversation_id, user_id) DO NOTHING`,
        [convId, uniqueMemberIds]
      );
    }

    return convId;
  });

  const conversation = await getConversationById(conversationId, currentUserId);

  const io = getSocketIO();
  if (io) {
    const allMemberIds = [currentUserId, ...uniqueMemberIds];
    for (const uid of allMemberIds) {
      io.in(`user:${uid}`).socketsJoin(`conversation:${conversationId}`);
    }
    io.to(`conversation:${conversationId}`).emit(SOCKET_EVENTS.GROUP_UPDATED, {
      conversationId,
      conversation,
    });
  }

  return conversation;
}

export async function updateGroupConversation(
  conversationId: string,
  currentUserId: string,
  input: {
    name?: string;
    description?: string;
    avatarUrl?: string | null;
  }
): Promise<ConversationSummary> {
  await assertGroupAdmin(conversationId, currentUserId);

  const updates: string[] = [];
  const values: unknown[] = [];

  if (input.name !== undefined) {
    values.push(input.name.trim());
    updates.push(`name = $${values.length}`);
  }
  if (input.description !== undefined) {
    values.push(input.description.trim());
    updates.push(`description = $${values.length}`);
  }
  if (input.avatarUrl !== undefined) {
    values.push(input.avatarUrl);
    updates.push(`avatar_url = $${values.length}`);
  }

  values.push(conversationId);
  await query(
    `UPDATE conversations
     SET ${updates.join(", ")}, updated_at = NOW()
     WHERE id = $${values.length} AND type = 'group'`,
    values
  );

  const conversation = await getConversationById(conversationId, currentUserId);

  const io = getSocketIO();
  if (io) {
    io.to(`conversation:${conversationId}`).emit(SOCKET_EVENTS.GROUP_UPDATED, {
      conversationId,
      conversation,
    });
  }

  return conversation;
}

export async function deleteGroupConversation(
  conversationId: string,
  currentUserId: string
): Promise<void> {
  await assertGroupAdmin(conversationId, currentUserId);
  if (messageBatcher.isFlushingConversation(conversationId)) {
    await messageBatcher.waitForActiveFlush();
  }

  const { participantIds, attachmentAssets } = await withTransaction((client) =>
    permanentlyDeleteConversationRecords(client, conversationId)
  );
  const queuedAttachments = runConversationCleanupHooks(conversationId);
  if (messageBatcher.isFlushingConversation(conversationId)) {
    await messageBatcher.waitForActiveFlush();
  }
  destroyConversationAttachmentAssets([
    ...attachmentAssets,
    ...queuedAttachments,
  ]);

  const io = getSocketIO();
  if (io) {
    for (const uid of participantIds) {
      io.to(`user:${uid}`).emit(SOCKET_EVENTS.GROUP_MEMBER_REMOVED, {
        conversationId,
        userId: uid,
        groupDeleted: true,
      });
    }
    io.in(`conversation:${conversationId}`).socketsLeave(
      `conversation:${conversationId}`
    );
  }
}

export async function getConversationParticipants(
  conversationId: string,
  currentUserId: string
): Promise<ConversationParticipantInfo[]> {
  await assertConversationParticipant(conversationId, currentUserId);

  const result = await query<{
    id: string;
    name: string;
    username: string;
    avatar_url: string | null;
    role: ConversationRole;
    last_seen: Date;
    joined_at: Date;
    last_read_at: Date | null;
  }>(
    `SELECT u.id, u.name, u.username, u.avatar_url, cp.role, u.last_seen, cp.joined_at, cp.last_read_at
     FROM conversation_participants cp
     JOIN users u ON u.id = cp.user_id
     WHERE cp.conversation_id = $1
     ORDER BY CASE WHEN cp.role = 'admin' THEN 0 ELSE 1 END, cp.joined_at ASC`,
    [conversationId]
  );

  const blockedIds = await getBlockedUserIdsForUser(currentUserId);

  return result.rows.map((row) => {
    const isBlocked = row.id !== currentUserId && blockedIds.has(row.id);
    return {
      id: row.id,
      name: row.name,
      username: row.username,
      avatarUrl: row.avatar_url,
      role: row.role,
      online: isBlocked ? false : isUserOnline(row.id),
      lastSeen: isBlocked ? null : row.last_seen.toISOString(),
      joinedAt: row.joined_at.toISOString(),
      lastReadAt: row.last_read_at ? row.last_read_at.toISOString() : null,
    };
  });
}

export async function addGroupParticipants(
  conversationId: string,
  currentUserId: string,
  memberIds: string[]
): Promise<ConversationParticipantInfo[]> {
  await assertGroupAdmin(conversationId, currentUserId);

  const uniqueIds = Array.from(new Set(memberIds));

  const usersCheck = await query<{ id: string }>(
    "SELECT id FROM users WHERE id = ANY($1::uuid[]) AND is_active = TRUE",
    [uniqueIds]
  );

  if (usersCheck.rows.length !== uniqueIds.length) {
    throw new AppError(
      "One or more users were not found",
      404,
      "USER_NOT_FOUND"
    );
  }

  const existingCheck = await query<{ user_id: string }>(
    `SELECT user_id
     FROM conversation_participants
     WHERE conversation_id = $1 AND user_id = ANY($2::uuid[])`,
    [conversationId, uniqueIds]
  );

  if (existingCheck.rowCount && existingCheck.rowCount > 0) {
    throw new AppError(
      "One or more users are already members of this group",
      409,
      "ALREADY_A_MEMBER"
    );
  }

  await withTransaction(async (client) => {
    if (uniqueIds.length > 0) {
      await client.query(
        `INSERT INTO conversation_participants (conversation_id, user_id, role)
         SELECT $1, user_id, 'member'
         FROM unnest($2::uuid[]) AS t(user_id)
         ON CONFLICT (conversation_id, user_id) DO NOTHING`,
        [conversationId, uniqueIds]
      );
    }

    await client.query(
      "UPDATE conversations SET updated_at = NOW() WHERE id = $1",
      [conversationId]
    );
  });

  const participants = await getConversationParticipants(conversationId, currentUserId);

  const io = getSocketIO();
  if (io) {
    for (const uid of uniqueIds) {
      io.in(`user:${uid}`).socketsJoin(`conversation:${conversationId}`);
    }
    io.to(`conversation:${conversationId}`).emit(SOCKET_EVENTS.GROUP_MEMBER_ADDED, {
      conversationId,
      addedUserIds: uniqueIds,
      participants,
    });
  }

  return participants;
}

export async function removeGroupParticipant(
  conversationId: string,
  currentUserId: string,
  targetUserId: string
): Promise<void> {
  await assertGroupAdmin(conversationId, currentUserId);

  if (targetUserId === currentUserId) {
    await leaveGroupConversation(conversationId, currentUserId);
    return;
  }

  const targetRes = await query<{ role: ConversationRole }>(
    `SELECT role
     FROM conversation_participants
     WHERE conversation_id = $1 AND user_id = $2`,
    [conversationId, targetUserId]
  );

  const target = targetRes.rows[0];
  if (!target) {
    throw new AppError(
      "User is not a member of this group",
      404,
      "PARTICIPANT_NOT_FOUND"
    );
  }

  if (target.role === "admin") {
    const otherAdmins = await query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM conversation_participants
       WHERE conversation_id = $1 AND role = 'admin' AND user_id != $2`,
      [conversationId, targetUserId]
    );

    if (Number(otherAdmins.rows[0]?.count || 0) === 0) {
      throw new AppError(
        "Cannot remove the last admin of the group",
        400,
        "LAST_ADMIN_REQUIRED"
      );
    }
  }

  await query(
    `DELETE FROM conversation_participants
     WHERE conversation_id = $1 AND user_id = $2`,
    [conversationId, targetUserId]
  );

  const io = getSocketIO();
  if (io) {
    io.to(`conversation:${conversationId}`).emit(SOCKET_EVENTS.GROUP_MEMBER_REMOVED, {
      conversationId,
      userId: targetUserId,
    });
    io.to(`user:${targetUserId}`).emit(SOCKET_EVENTS.GROUP_MEMBER_REMOVED, {
      conversationId,
      userId: targetUserId,
    });
    io.in(`user:${targetUserId}`).socketsLeave(`conversation:${conversationId}`);
  }
}

export async function leaveGroupConversation(
  conversationId: string,
  currentUserId: string
): Promise<{ groupDeleted: boolean; promotedUserId: string | null }> {
  const { role } = await assertGroupConversation(conversationId, currentUserId);

  const result = await withTransaction(async (client) => {
    await client.query(
      `DELETE FROM conversation_participants
       WHERE conversation_id = $1 AND user_id = $2`,
      [conversationId, currentUserId]
    );

    let promotedUserId: string | null = null;
    let groupDeleted = false;

    const remainingRes = await client.query<{ user_id: string; role: ConversationRole }>(
      `SELECT user_id, role
       FROM conversation_participants
       WHERE conversation_id = $1
       ORDER BY joined_at ASC, id ASC`,
      [conversationId]
    );

    let attachmentAssets: DeletedConversationResult["attachmentAssets"] = [];

    if (remainingRes.rows.length === 0) {
      const deleted = await permanentlyDeleteConversationRecords(
        client,
        conversationId
      );
      attachmentAssets = deleted.attachmentAssets;
      groupDeleted = true;
    } else if (role === "admin") {
      const hasAdmin = remainingRes.rows.some((r) => r.role === "admin");
      if (!hasAdmin) {
        promotedUserId = remainingRes.rows[0].user_id;
        await client.query(
          `UPDATE conversation_participants
           SET role = 'admin'
           WHERE conversation_id = $1 AND user_id = $2`,
          [conversationId, promotedUserId]
        );
      }
    }

    return { groupDeleted, promotedUserId, attachmentAssets };
  });

  if (result.groupDeleted) {
    const queuedAttachments = runConversationCleanupHooks(conversationId);
    destroyConversationAttachmentAssets([
      ...result.attachmentAssets,
      ...queuedAttachments,
    ]);
  }

  const io = getSocketIO();
  if (io) {
    io.in(`user:${currentUserId}`).socketsLeave(`conversation:${conversationId}`);
    io.to(`conversation:${conversationId}`).emit(SOCKET_EVENTS.GROUP_MEMBER_REMOVED, {
      conversationId,
      userId: currentUserId,
      groupDeleted: result.groupDeleted,
    });
    io.to(`user:${currentUserId}`).emit(SOCKET_EVENTS.GROUP_MEMBER_REMOVED, {
      conversationId,
      userId: currentUserId,
      groupDeleted: result.groupDeleted,
    });

    if (result.promotedUserId) {
      io.to(`conversation:${conversationId}`).emit(SOCKET_EVENTS.GROUP_MEMBER_ROLE_UPDATED, {
        conversationId,
        userId: result.promotedUserId,
        role: "admin",
      });
    }
  }

  return result;
}

export async function deleteConversationForUser(
  conversationId: string,
  userId: string
): Promise<void> {
  const membership = await assertConversationParticipant(conversationId, userId);
  if (
    membership.type === "private" &&
    messageBatcher.isFlushingConversation(conversationId)
  ) {
    await messageBatcher.waitForActiveFlush();
  }

  const cleanupOutcome = await withTransaction(async (client) => {
    if (membership.type === "private") {
      const deleted = await permanentlyDeleteConversationRecords(
        client,
        conversationId
      );
      return {
        fullyCleaned: true,
        participantIds: deleted.participantIds,
        attachmentAssets: deleted.attachmentAssets,
      };
    }

    await client.query(
      `DELETE FROM message_statuses
       WHERE user_id = $1
         AND message_id IN (
           SELECT id FROM messages WHERE conversation_id = $2
         )`,
      [userId, conversationId]
    );

    await client.query(
      `DELETE FROM starred_messages
       WHERE user_id = $1
         AND message_id IN (
           SELECT id FROM messages WHERE conversation_id = $2
         )`,
      [userId, conversationId]
    );

    await client.query(
      `DELETE FROM message_reactions
       WHERE user_id = $1
         AND message_id IN (
           SELECT id FROM messages WHERE conversation_id = $2
         )`,
      [userId, conversationId]
    );

    await client.query(
      `UPDATE conversation_participants
       SET is_hidden = TRUE,
           is_pinned = FALSE,
           history_cleared_at = NOW(),
           last_read_at = NOW()
       WHERE conversation_id = $1 AND user_id = $2`,
      [conversationId, userId]
    );

    const remainingVisible = await client.query<{ active_count: number }>(
      `SELECT COUNT(*)::int AS active_count
       FROM conversation_participants
       WHERE conversation_id = $1 AND is_hidden = FALSE`,
      [conversationId]
    );

    if (Number(remainingVisible.rows[0]?.active_count || 0) === 0) {
      const deleted = await permanentlyDeleteConversationRecords(
        client,
        conversationId
      );
      return {
        fullyCleaned: true,
        participantIds: deleted.participantIds,
        attachmentAssets: deleted.attachmentAssets,
      };
    }

    return {
      fullyCleaned: false,
      participantIds: [userId],
      attachmentAssets: [] as DeletedConversationResult["attachmentAssets"],
    };
  });

  if (cleanupOutcome.fullyCleaned) {
    const queuedAttachments = runConversationCleanupHooks(conversationId);
    if (messageBatcher.isFlushingConversation(conversationId)) {
      await messageBatcher.waitForActiveFlush();
    }
    destroyConversationAttachmentAssets([
      ...cleanupOutcome.attachmentAssets,
      ...queuedAttachments,
    ]);
  } else {
    messageBatcher.clearUserHistoryInConversation(conversationId, userId);
  }

  const io = getSocketIO();
  if (io) {
    if (cleanupOutcome.fullyCleaned) {
      for (const pid of cleanupOutcome.participantIds) {
        io.to(`user:${pid}`).emit(SOCKET_EVENTS.CONVERSATION_DELETED, {
          conversationId,
          deletedBy: userId,
        });
        io.in(`user:${pid}`).socketsLeave(`conversation:${conversationId}`);
      }
    } else {
      io.in(`user:${userId}`).socketsLeave(`conversation:${conversationId}`);
    }
  }
}

export async function setConversationPinned(
  conversationId: string,
  userId: string,
  pinned: boolean
): Promise<void> {
  await assertConversationParticipant(conversationId, userId);

  await query(
    `UPDATE conversation_participants
     SET is_pinned = $1
     WHERE conversation_id = $2 AND user_id = $3`,
    [pinned, conversationId, userId]
  );
}

export async function setConversationMuted(
  conversationId: string,
  userId: string,
  muted: boolean
): Promise<void> {
  await assertConversationParticipant(conversationId, userId);

  await query(
    `UPDATE conversation_participants
     SET is_muted = $1
     WHERE conversation_id = $2 AND user_id = $3`,
    [muted, conversationId, userId]
  );

  const io = getSocketIO();
  if (io) {
    io.to(`user:${userId}`).emit(SOCKET_EVENTS.CONVERSATION_MUTE_UPDATED, {
      conversationId,
      muted,
    });
  }
}

async function resolvePrivateRequestAction(
  conversationId: string,
  userId: string,
  nextStatus: "accepted" | "rejected"
): Promise<string[]> {
  await assertConversationParticipant(conversationId, userId);

  return withTransaction(async (client) => {
    const convRes = await client.query<{
      id: string;
      type: "private" | "group";
      relationship_id: string | null;
      request_status: MessageRequestStatus;
      request_initiator_id: string | null;
    }>(
      `SELECT id, type, relationship_id, request_status, request_initiator_id
       FROM conversations
       WHERE id = $1
       FOR UPDATE`,
      [conversationId]
    );

    const conv = convRes.rows[0];
    if (!conv) {
      throw new AppError("Conversation not found", 404, "CONVERSATION_NOT_FOUND");
    }

    if (conv.type !== "private") {
      throw new AppError(
        "Message requests apply only to private conversations",
        400,
        "PRIVATE_CONVERSATION_REQUIRED"
      );
    }

    let relStatus: RelationshipStatus =
      conv.request_status === "rejected" ? "blocked" : conv.request_status;
    let initiatorId = conv.request_initiator_id;

    if (conv.relationship_id) {
      const relRes = await client.query<{
        id: string;
        status: RelationshipStatus;
        initiator_id: string;
      }>(
        `SELECT id, status, initiator_id
         FROM user_relationships
         WHERE id = $1
         FOR UPDATE`,
        [conv.relationship_id]
      );
      if (relRes.rows[0]) {
        relStatus = relRes.rows[0].status;
        initiatorId = relRes.rows[0].initiator_id;
      }
    }

    if (initiatorId === userId) {
      throw new AppError(
        "Only the recipient can respond to a message request",
        403,
        "FORBIDDEN_REQUEST_ACTION"
      );
    }

    const mappedCurrent: "pending" | "accepted" | "rejected" =
      relStatus === "blocked" ? "rejected" : relStatus;

    if (mappedCurrent === nextStatus) {
      return getConversationParticipantIds(conversationId);
    }

    if (relStatus === "accepted" && nextStatus === "rejected") {
      throw new AppError(
        "Cannot reject an already accepted conversation",
        409,
        "REQUEST_ALREADY_ACCEPTED"
      );
    }

    const nextRelationshipStatus: RelationshipStatus =
      nextStatus === "accepted" ? "accepted" : "blocked";

    if (conv.relationship_id) {
      if (nextRelationshipStatus === "accepted") {
        await client.query(
          `UPDATE user_relationships
           SET status = 'accepted',
               blocked_by = NULL,
               accepted_at = COALESCE(accepted_at, NOW()),
               updated_at = NOW()
           WHERE id = $1`,
          [conv.relationship_id]
        );
      } else {
        await client.query(
          `UPDATE user_relationships
           SET status = 'blocked',
               blocked_by = $1,
               updated_at = NOW()
           WHERE id = $2`,
          [userId, conv.relationship_id]
        );
      }
    }

    await client.query(
      `UPDATE conversations
       SET request_status = $1, updated_at = NOW()
       WHERE id = $2`,
      [nextStatus, conversationId]
    );

    if (nextStatus === "accepted") {
      await client.query(
        `UPDATE conversation_participants
         SET is_hidden = FALSE
         WHERE conversation_id = $1`,
        [conversationId]
      );
    } else {
      await client.query(
        `UPDATE conversation_participants
         SET is_hidden = TRUE,
             history_cleared_at = COALESCE(history_cleared_at, NOW())
         WHERE conversation_id = $1 AND user_id = $2`,
        [conversationId, userId]
      );
    }

    const participantsRes = await client.query<{ user_id: string }>(
      "SELECT user_id FROM conversation_participants WHERE conversation_id = $1",
      [conversationId]
    );
    return participantsRes.rows.map((r) => r.user_id);
  });
}

export async function acceptMessageRequest(
  conversationId: string,
  userId: string
): Promise<ConversationSummary> {
  const participantIds = await resolvePrivateRequestAction(
    conversationId,
    userId,
    "accepted"
  );

  const io = getSocketIO();
  if (io) {
    for (const uid of participantIds) {
      io.in(`user:${uid}`).socketsJoin(`conversation:${conversationId}`);
      io.to(`user:${uid}`).emit(SOCKET_EVENTS.CONVERSATION_REQUEST_UPDATED, {
        conversationId,
        requestStatus: "accepted",
        blockedBy: null,
        updatedBy: userId,
      });
    }
  }

  return getConversationById(conversationId, userId);
}

export async function rejectMessageRequest(
  conversationId: string,
  userId: string
): Promise<void> {
  const participantIds = await resolvePrivateRequestAction(
    conversationId,
    userId,
    "rejected"
  );

  const io = getSocketIO();
  if (io) {
    for (const uid of participantIds) {
      io.to(`user:${uid}`).emit(SOCKET_EVENTS.CONVERSATION_REQUEST_UPDATED, {
        conversationId,
        requestStatus: "rejected",
        blockedBy: userId,
        updatedBy: userId,
      });
    }
    io.in(`user:${userId}`).socketsLeave(`conversation:${conversationId}`);
  }
}


export async function setConversationArchived(
  conversationId: string,
  userId: string,
  archived: boolean
): Promise<void> {
  await assertConversationParticipant(conversationId, userId);

  await query(
    `UPDATE conversation_participants
     SET is_archived = $1
     WHERE conversation_id = $2 AND user_id = $3`,
    [archived, conversationId, userId]
  );

  const io = getSocketIO();
  if (io) {
    io.to(`user:${userId}`).emit(SOCKET_EVENTS.CONVERSATION_ARCHIVE_UPDATED, {
      conversationId,
      archived,
    });
  }
}

export async function setConversationDisappearing(
  conversationId: string,
  userId: string,
  ttlSeconds: number | null
): Promise<{ conversationId: string; disappearingTtlSeconds: number | null }> {
  // Backend-authoritative duration validation (custom durations are
  // allowed within bounds; null disables expiry for new messages).
  if (
    ttlSeconds !== null &&
    (!Number.isSafeInteger(ttlSeconds) ||
      ttlSeconds < MIN_DISAPPEARING_TTL_SECONDS ||
      ttlSeconds > MAX_DISAPPEARING_TTL_SECONDS)
  ) {
    throw new AppError(
      "Disappearing message duration must be at least 30 seconds",
      400,
      "INVALID_DISAPPEARING_TTL"
    );
  }

  const convRes = await query<{ type: "private" | "group" }>(
    `SELECT type FROM conversations WHERE id = $1`,
    [conversationId]
  );
  const conv = convRes.rows[0];
  if (!conv) {
    throw new AppError("Conversation not found", 404, "CONVERSATION_NOT_FOUND");
  }

  const membership = await assertConversationParticipant(conversationId, userId);
  if (conv.type === "group" && membership.role !== "admin") {
    throw new AppError(
      "Only group admins can change disappearing messages",
      403,
      "ADMIN_REQUIRED"
    );
  }

  await query(
    `UPDATE conversations
     SET disappearing_ttl_seconds = $1, updated_at = NOW()
     WHERE id = $2`,
    [ttlSeconds, conversationId]
  );

  const payload = {
    conversationId,
    disappearingTtlSeconds: ttlSeconds,
  };

  const io = getSocketIO();
  if (io) {
    io.to(`conversation:${conversationId}`).emit(
      "conversation:disappearing_updated",
      payload
    );
  }

  return payload;
}
