import { query, withTransaction } from "../../config/database";
import { isUserOnline } from "../../sockets/presence";
import { AppError } from "../../utils/app-error";
import {
  ConversationParticipantInfo,
  ConversationSummary,
  PaginatedConversations,
} from "./conversations.types";

interface ConversationRow {
  id: string;
  type: "private" | "group";
  name: string | null;
  is_pinned: boolean;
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
  const online = row.other_user_id ? isUserOnline(row.other_user_id) : false;

  let lastMessage = "";
  if (row.last_message_created_at) {
    lastMessage = row.last_message_deleted_at
      ? "Message deleted"
      : (row.last_message_content ?? "");
  }

  return {
    id: row.id,
    type: row.type,
    name: row.other_user_name || row.name || "Unknown",
    username: row.other_user_username || "",
    avatar: row.other_user_avatar,
    lastMessage,
    lastMessageAt: row.last_message_created_at
      ? row.last_message_created_at.toISOString()
      : null,
    unreadCount: Number(row.unread_count || 0),
    online,
    pinned: row.is_pinned,
    participant: row.other_user_id
      ? {
          id: row.other_user_id,
          name: row.other_user_name || "Unknown",
          username: row.other_user_username || "",
          avatarUrl: row.other_user_avatar,
          online,
          lastSeen: row.other_user_last_seen
            ? row.other_user_last_seen.toISOString()
            : new Date().toISOString(),
        }
      : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export async function assertConversationParticipant(
  conversationId: string,
  userId: string
): Promise<void> {
  const result = await query<{ id: string }>(
    `SELECT id
     FROM conversation_participants
     WHERE conversation_id = $1 AND user_id = $2`,
    [conversationId, userId]
  );

  if (!result.rowCount || result.rowCount === 0) {
    throw new AppError(
      "You do not have access to this conversation",
      403,
      "FORBIDDEN_CONVERSATION"
    );
  }
}

export async function getUserConversationIds(userId: string): Promise<string[]> {
  const result = await query<{ conversation_id: string }>(
    "SELECT conversation_id FROM conversation_participants WHERE user_id = $1",
    [userId]
  );
  return result.rows.map((row) => row.conversation_id);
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

  const result = await query<ConversationRow>(
    `SELECT
       c.id,
       c.type,
       c.name,
       cp_self.is_pinned,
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
           AND ms.user_id = $2
           AND ms.status != 'read'
       ) AS unread_count
     FROM conversations c
     JOIN conversation_participants cp_self
       ON cp_self.conversation_id = c.id AND cp_self.user_id = $2
     LEFT JOIN conversation_participants cp_other
       ON cp_other.conversation_id = c.id AND cp_other.user_id != $2
     LEFT JOIN users u ON u.id = cp_other.user_id
     LEFT JOIN LATERAL (
       SELECT m.content, m.deleted_at, m.created_at
       FROM messages m
       WHERE m.conversation_id = c.id
       ORDER BY m.created_at DESC
       LIMIT 1
     ) lm ON TRUE
     WHERE c.id = $1`,
    [conversationId, currentUserId]
  );

  const row = result.rows[0];
  if (!row) {
    throw new AppError("Conversation not found", 404, "CONVERSATION_NOT_FOUND");
  }

  return mapConversationRow(row);
}

export async function listUserConversations(
  currentUserId: string,
  search: string,
  page: number,
  limit: number
): Promise<PaginatedConversations> {
  const cleanedSearch = search.replace(/^@+/, "").trim();
  const offset = (page - 1) * limit;

  const whereSearch = cleanedSearch
    ? `AND (LOWER(u.name) LIKE LOWER($2) OR LOWER(u.username) LIKE LOWER($2))`
    : "";

  const countParams: unknown[] = cleanedSearch
    ? [currentUserId, `%${cleanedSearch}%`]
    : [currentUserId];

  const countResult = await query<{ total: string }>(
    `SELECT COUNT(DISTINCT c.id) AS total
     FROM conversations c
     JOIN conversation_participants cp_self
       ON cp_self.conversation_id = c.id AND cp_self.user_id = $1
     LEFT JOIN conversation_participants cp_other
       ON cp_other.conversation_id = c.id AND cp_other.user_id != $1
     LEFT JOIN users u ON u.id = cp_other.user_id
     WHERE 1 = 1 ${whereSearch}`,
    countParams
  );

  const total = Number(countResult.rows[0]?.total || 0);

  const listParams: unknown[] = cleanedSearch
    ? [currentUserId, `%${cleanedSearch}%`, limit, offset]
    : [currentUserId, limit, offset];

  const limitParamIdx = cleanedSearch ? "$3" : "$2";
  const offsetParamIdx = cleanedSearch ? "$4" : "$3";

  const result = await query<ConversationRow>(
    `SELECT
       c.id,
       c.type,
       c.name,
       cp_self.is_pinned,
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
           AND ms.user_id = $1
           AND ms.status != 'read'
       ) AS unread_count
     FROM conversations c
     JOIN conversation_participants cp_self
       ON cp_self.conversation_id = c.id AND cp_self.user_id = $1
     LEFT JOIN conversation_participants cp_other
       ON cp_other.conversation_id = c.id AND cp_other.user_id != $1
     LEFT JOIN users u ON u.id = cp_other.user_id
     LEFT JOIN LATERAL (
       SELECT m.content, m.deleted_at, m.created_at
       FROM messages m
       WHERE m.conversation_id = c.id
       ORDER BY m.created_at DESC
       LIMIT 1
     ) lm ON TRUE
     WHERE 1 = 1 ${whereSearch}
     ORDER BY cp_self.is_pinned DESC, COALESCE(lm.created_at, c.updated_at) DESC
     LIMIT ${limitParamIdx} OFFSET ${offsetParamIdx}`,
    listParams
  );

  return {
    items: result.rows.map(mapConversationRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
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

  const directKey = [currentUserId, targetUserId].sort().join(":");

  const { conversationId, created } = await withTransaction(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO conversations (type, direct_key)
       VALUES ('private', $1)
       ON CONFLICT (direct_key) DO NOTHING
       RETURNING id`,
      [directKey]
    );

    if (inserted.rows[0]) {
      const convId = inserted.rows[0].id;
      await client.query(
        `INSERT INTO conversation_participants (conversation_id, user_id)
         VALUES ($1, $2), ($1, $3)
         ON CONFLICT (conversation_id, user_id) DO NOTHING`,
        [convId, currentUserId, targetUserId]
      );
      return { conversationId: convId, created: true };
    }

    const existing = await client.query<{ id: string }>(
      "SELECT id FROM conversations WHERE direct_key = $1",
      [directKey]
    );

    if (!existing.rows[0]) {
      throw new AppError("Failed to resolve conversation", 500, "CONVERSATION_ERROR");
    }

    return { conversationId: existing.rows[0].id, created: false };
  });

  const conversation = await getConversationById(conversationId, currentUserId);
  return { conversation, created };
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
    last_seen: Date;
    joined_at: Date;
    last_read_at: Date | null;
  }>(
    `SELECT u.id, u.name, u.username, u.avatar_url, u.last_seen, cp.joined_at, cp.last_read_at
     FROM conversation_participants cp
     JOIN users u ON u.id = cp.user_id
     WHERE cp.conversation_id = $1
     ORDER BY cp.joined_at ASC`,
    [conversationId]
  );

  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    username: row.username,
    avatarUrl: row.avatar_url,
    online: isUserOnline(row.id),
    lastSeen: row.last_seen.toISOString(),
    joinedAt: row.joined_at.toISOString(),
    lastReadAt: row.last_read_at ? row.last_read_at.toISOString() : null,
  }));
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
