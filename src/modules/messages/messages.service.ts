import type { PoolClient } from "pg";
import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { isUserOnline } from "../../sockets/presence";
import { AppError } from "../../utils/app-error";
import { assertConversationParticipant } from "../conversations/conversations.service";
import type {
  MessageRequestStatus,
  RelationshipStatus,
} from "../conversations/conversations.types";
import {
  MessageContentType,
  MessageResponse,
  MessageStatusType,
  PaginatedMessages,
  VoiceMessageMetadata,
} from "./messages.types";

export const MESSAGE_REQUEST_MAX_MESSAGES = 3;
export const MESSAGE_REQUEST_MAX_CHARS = 50;
export const MAX_VOICE_MESSAGE_BYTES = 5 * 1024 * 1024;

const ALLOWED_VOICE_BASE_MIMES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/aac",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-m4a",
  "video/webm",
]);

export function normalizeVoiceMimeType(rawContentType: string | undefined): string {
  const base = (rawContentType || "").split(";")[0]?.trim().toLowerCase() || "";
  if (!ALLOWED_VOICE_BASE_MIMES.has(base)) {
    throw new AppError(
      "Unsupported voice audio format",
      400,
      "UNSUPPORTED_VOICE_FORMAT"
    );
  }
  return base === "video/webm" ? "audio/webm" : base;
}

export function normalizeVoiceWaveform(raw: unknown): number[] {
  let values: unknown[] = [];
  if (Array.isArray(raw)) {
    values = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        values = parsed;
      }
    } catch {
      values = [];
    }
  }

  return values
    .slice(0, 48)
    .map((val) => {
      const num = Number(val);
      if (!Number.isFinite(num)) return 0.15;
      return Math.min(1, Math.max(0.08, Math.round(num * 100) / 100));
    });
}

function countChars(value: string): number {
  return [...value].length;
}

async function assertMessageRequestAllowed(
  client: PoolClient,
  input: {
    conversationId: string;
    userId: string;
    additionalMessages: number;
    charDelta: number;
  }
): Promise<void> {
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
    [input.conversationId]
  );

  const conv = convRes.rows[0];
  if (!conv) {
    throw new AppError("Conversation not found", 404, "CONVERSATION_NOT_FOUND");
  }

  if (conv.type !== "private") {
    return;
  }

  let relationshipId = conv.relationship_id;
  let status: RelationshipStatus =
    conv.request_status === "rejected" ? "blocked" : conv.request_status;
  let initiatorId = conv.request_initiator_id;
  let relMessageCount: number | null = null;
  let relCharCount: number | null = null;

  if (relationshipId) {
    const relRes = await client.query<{
      id: string;
      status: RelationshipStatus;
      initiator_id: string;
      pending_message_count: number;
      pending_char_count: number;
    }>(
      `SELECT id, status, initiator_id, pending_message_count, pending_char_count
       FROM user_relationships
       WHERE id = $1
       FOR UPDATE`,
      [relationshipId]
    );
    const rel = relRes.rows[0];
    if (rel) {
      status = rel.status;
      initiatorId = rel.initiator_id;
      relMessageCount = Number(rel.pending_message_count || 0);
      relCharCount = Number(rel.pending_char_count || 0);
    } else {
      relationshipId = null;
    }
  }

  if (status === "accepted") {
    return;
  }

  if (status === "blocked") {
    throw new AppError(
      "Messaging is disabled because this conversation is blocked",
      403,
      "RELATIONSHIP_BLOCKED"
    );
  }

  if (initiatorId && initiatorId !== input.userId) {
    throw new AppError(
      "Accept this message request before replying",
      403,
      "MESSAGE_REQUEST_PENDING_ACCEPTANCE"
    );
  }

  let messageCount = relMessageCount ?? 0;
  let totalChars = relCharCount ?? 0;

  if (relMessageCount === null || relCharCount === null) {
    const statsRes = await client.query<{
      message_count: number;
      total_chars: number;
    }>(
      `SELECT
         COUNT(*)::int AS message_count,
         COALESCE(SUM(CHAR_LENGTH(content)), 0)::int AS total_chars
       FROM messages
       WHERE conversation_id = $1 AND sender_id = $2`,
      [input.conversationId, input.userId]
    );
    messageCount = Number(statsRes.rows[0]?.message_count || 0);
    totalChars = Number(statsRes.rows[0]?.total_chars || 0);
  }

  if (
    input.additionalMessages > 0 &&
    messageCount + input.additionalMessages > MESSAGE_REQUEST_MAX_MESSAGES
  ) {
    throw new AppError(
      `Message request limit reached: maximum ${MESSAGE_REQUEST_MAX_MESSAGES} messages allowed before acceptance`,
      403,
      "MESSAGE_REQUEST_LIMIT_REACHED"
    );
  }

  if (
    input.charDelta > 0 &&
    totalChars + input.charDelta > MESSAGE_REQUEST_MAX_CHARS
  ) {
    throw new AppError(
      `Message request limit reached: combined messages cannot exceed ${MESSAGE_REQUEST_MAX_CHARS} characters before acceptance`,
      403,
      "MESSAGE_REQUEST_CHAR_LIMIT_REACHED"
    );
  }

  if (relationshipId && (input.additionalMessages !== 0 || input.charDelta !== 0)) {
    await client.query(
      `UPDATE user_relationships
       SET pending_message_count = GREATEST(0, pending_message_count + $1),
           pending_char_count = GREATEST(0, pending_char_count + $2),
           updated_at = NOW()
       WHERE id = $3`,
      [input.additionalMessages, input.charDelta, relationshipId]
    );
  }
}

interface MessageRow {
  id: string;
  conversation_id: string;
  sender_id: string;
  reply_to_id: string | null;
  content: string;
  message_type: MessageContentType;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  aggregated_status: MessageStatusType | null;
  voice_id?: string | null;
  voice_mime_type?: string | null;
  voice_duration_ms?: number | string | null;
  voice_byte_size?: number | string | null;
  voice_waveform?: unknown;
}

function buildVoiceMetadata(row: MessageRow): VoiceMessageMetadata | null {
  if (row.deleted_at || !row.voice_id || !row.voice_mime_type) {
    return null;
  }
  return {
    id: row.voice_id,
    mimeType: row.voice_mime_type,
    durationMs: Math.max(0, Number(row.voice_duration_ms || 0)),
    byteSize: Math.max(0, Number(row.voice_byte_size || 0)),
    waveform: normalizeVoiceWaveform(row.voice_waveform),
    url: `/messages/voice/${row.voice_id}`,
  };
}

function mapMessageRow(row: MessageRow): MessageResponse {
  const voice = buildVoiceMetadata(row);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    replyToId: row.reply_to_id,
    content: row.deleted_at ? "This message was deleted" : row.content,
    messageType: row.message_type,
    ...(voice ? { voice } : {}),
    status: row.aggregated_status || "sent",
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    deletedAt: row.deleted_at ? row.deleted_at.toISOString() : null,
  };
}

export async function getConversationMessages(
  conversationId: string,
  currentUserId: string,
  page: number,
  limit: number
): Promise<PaginatedMessages> {
  await assertConversationParticipant(conversationId, currentUserId);

  const countResult = await query<{ total: string }>(
    `SELECT COUNT(*) AS total
     FROM messages m
     JOIN conversation_participants cp_self
       ON cp_self.conversation_id = m.conversation_id AND cp_self.user_id = $2
     WHERE m.conversation_id = $1
       AND cp_self.is_hidden = FALSE
       AND (cp_self.history_cleared_at IS NULL OR m.created_at > cp_self.history_cleared_at)`,
    [conversationId, currentUserId]
  );

  const total = Number(countResult.rows[0]?.total || 0);
  const offset = (page - 1) * limit;

  const result = await query<MessageRow>(
    `SELECT *
     FROM (
       SELECT
         m.id,
         m.conversation_id,
         m.sender_id,
         m.reply_to_id,
         m.content,
         m.message_type,
         m.created_at,
         m.updated_at,
         m.deleted_at,
         vm.id AS voice_id,
         vm.mime_type AS voice_mime_type,
         vm.duration_ms AS voice_duration_ms,
         vm.byte_size AS voice_byte_size,
         vm.waveform AS voice_waveform,
         CASE
           WHEN m.sender_id = $2 THEN (
             SELECT
               CASE
                 WHEN BOOL_AND(ms.status = 'read') THEN 'read'
                 WHEN BOOL_OR(ms.status IN ('delivered', 'read')) THEN 'delivered'
                 ELSE 'sent'
               END
             FROM message_statuses ms
             WHERE ms.message_id = m.id
           )
           ELSE (
             SELECT ms.status
             FROM message_statuses ms
             WHERE ms.message_id = m.id AND ms.user_id = $2
             LIMIT 1
           )
         END AS aggregated_status
       FROM messages m
       LEFT JOIN voice_messages vm ON vm.message_id = m.id
       JOIN conversation_participants cp_self
         ON cp_self.conversation_id = m.conversation_id AND cp_self.user_id = $2
       WHERE m.conversation_id = $1
         AND cp_self.is_hidden = FALSE
         AND (cp_self.history_cleared_at IS NULL OR m.created_at > cp_self.history_cleared_at)
       ORDER BY m.created_at DESC
       LIMIT $3 OFFSET $4
     ) sub
     ORDER BY sub.created_at ASC`,
    [conversationId, currentUserId, limit, offset]
  );

  return {
    items: result.rows.map(mapMessageRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function sendMessage(
  conversationId: string,
  senderId: string,
  input: {
    content: string;
    messageType?: MessageContentType;
    replyToId?: string;
  }
): Promise<MessageResponse> {
  await assertConversationParticipant(conversationId, senderId);

  const trimmedContent = input.content.trim();

  const { message, unhiddenRecipientIds } = await withTransaction(async (client) => {
    await assertMessageRequestAllowed(client, {
      conversationId,
      userId: senderId,
      additionalMessages: 1,
      charDelta: countChars(trimmedContent),
    });

    if (input.replyToId) {
      const replyCheck = await client.query<{ id: string }>(
        "SELECT id FROM messages WHERE id = $1 AND conversation_id = $2",
        [input.replyToId, conversationId]
      );
      if (!replyCheck.rowCount || replyCheck.rowCount === 0) {
        throw new AppError(
          "Replied message not found in this conversation",
          404,
          "REPLY_MESSAGE_NOT_FOUND"
        );
      }
    }

    const inserted = await client.query<MessageRow>(
      `INSERT INTO messages (conversation_id, sender_id, reply_to_id, content, message_type)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, conversation_id, sender_id, reply_to_id, content, message_type, created_at, updated_at, deleted_at, 'sent'::text AS aggregated_status`,
      [
        conversationId,
        senderId,
        input.replyToId || null,
        trimmedContent,
        input.messageType || "text",
      ]
    );

    const createdMessage = inserted.rows[0];

    const unhiddenRes = await client.query<{ user_id: string }>(
      `UPDATE conversation_participants
       SET is_hidden = FALSE
       WHERE conversation_id = $1 AND user_id != $2 AND is_hidden = TRUE
       RETURNING user_id`,
      [conversationId, senderId]
    );

    const participants = await client.query<{ user_id: string }>(
      "SELECT user_id FROM conversation_participants WHERE conversation_id = $1 AND user_id != $2",
      [conversationId, senderId]
    );

    let overallStatus: MessageStatusType = "sent";

    for (const participant of participants.rows) {
      const recipientStatus: MessageStatusType = isUserOnline(participant.user_id)
        ? "delivered"
        : "sent";

      if (recipientStatus === "delivered") {
        overallStatus = "delivered";
      }

      await client.query(
        `INSERT INTO message_statuses (message_id, user_id, status)
         VALUES ($1, $2, $3)
         ON CONFLICT (message_id, user_id) DO NOTHING`,
        [createdMessage.id, participant.user_id, recipientStatus]
      );
    }

    await client.query(
      "UPDATE conversations SET updated_at = NOW() WHERE id = $1",
      [conversationId]
    );

    createdMessage.aggregated_status = overallStatus;
    return {
      message: mapMessageRow(createdMessage),
      unhiddenRecipientIds: unhiddenRes.rows.map((r) => r.user_id),
    };
  });

  const io = getSocketIO();
  if (io) {
    for (const uid of unhiddenRecipientIds) {
      io.in(`user:${uid}`).socketsJoin(`conversation:${conversationId}`);
    }
    io.to(`conversation:${conversationId}`).emit("message:new", message);
  }

  return message;
}

export async function editMessage(
  messageId: string,
  userId: string,
  content: string
): Promise<MessageResponse> {
  const existing = await query<{
    id: string;
    conversation_id: string;
    sender_id: string;
    content: string;
    deleted_at: Date | null;
  }>(
    "SELECT id, conversation_id, sender_id, content, deleted_at FROM messages WHERE id = $1",
    [messageId]
  );

  const message = existing.rows[0];
  if (!message) {
    throw new AppError("Message not found", 404, "MESSAGE_NOT_FOUND");
  }

  await assertConversationParticipant(message.conversation_id, userId);

  if (message.sender_id !== userId) {
    throw new AppError(
      "You can only edit your own messages",
      403,
      "FORBIDDEN_MESSAGE_EDIT"
    );
  }

  if (message.deleted_at) {
    throw new AppError("Cannot edit a deleted message", 400, "MESSAGE_DELETED");
  }

  const typeCheck = await query<{ message_type: MessageContentType }>(
    "SELECT message_type FROM messages WHERE id = $1",
    [messageId]
  );
  if (typeCheck.rows[0]?.message_type === "voice") {
    throw new AppError(
      "Voice messages cannot be edited",
      400,
      "VOICE_MESSAGE_NOT_EDITABLE"
    );
  }

  const trimmedContent = content.trim();
  const charDelta = countChars(trimmedContent) - countChars(message.content);

  const mapped = await withTransaction(async (client) => {
    await assertMessageRequestAllowed(client, {
      conversationId: message.conversation_id,
      userId,
      additionalMessages: 0,
      charDelta,
    });

    const updated = await client.query<MessageRow>(
      `UPDATE messages
       SET content = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, conversation_id, sender_id, reply_to_id, content, message_type, created_at, updated_at, deleted_at,
         (
           SELECT
             CASE
               WHEN BOOL_AND(ms.status = 'read') THEN 'read'
               WHEN BOOL_OR(ms.status IN ('delivered', 'read')) THEN 'delivered'
               ELSE 'sent'
             END
           FROM message_statuses ms
           WHERE ms.message_id = messages.id
         ) AS aggregated_status`,
      [trimmedContent, messageId]
    );

    return mapMessageRow(updated.rows[0]);
  });

  const io = getSocketIO();
  if (io) {
    io.to(`conversation:${mapped.conversationId}`).emit("message:updated", mapped);
  }

  return mapped;
}

export async function deleteMessage(
  messageId: string,
  userId: string
): Promise<MessageResponse> {
  const existing = await query<{
    id: string;
    conversation_id: string;
    sender_id: string;
    deleted_at: Date | null;
  }>(
    "SELECT id, conversation_id, sender_id, deleted_at FROM messages WHERE id = $1",
    [messageId]
  );

  const message = existing.rows[0];
  if (!message) {
    throw new AppError("Message not found", 404, "MESSAGE_NOT_FOUND");
  }

  await assertConversationParticipant(message.conversation_id, userId);

  if (message.sender_id !== userId) {
    throw new AppError(
      "You can only delete your own messages",
      403,
      "FORBIDDEN_MESSAGE_DELETE"
    );
  }

  const updated = await query<MessageRow>(
    `UPDATE messages
     SET deleted_at = COALESCE(deleted_at, NOW()), updated_at = NOW()
     WHERE id = $1
     RETURNING id, conversation_id, sender_id, reply_to_id, content, message_type, created_at, updated_at, deleted_at, 'read'::text AS aggregated_status`,
    [messageId]
  );

  const mapped = mapMessageRow(updated.rows[0]);

  const io = getSocketIO();
  if (io) {
    io.to(`conversation:${mapped.conversationId}`).emit("message:deleted", {
      id: mapped.id,
      conversationId: mapped.conversationId,
      deletedAt: mapped.deletedAt,
    });
  }

  return mapped;
}

export async function markMessageAsRead(
  messageId: string,
  userId: string
): Promise<{ messageId: string; conversationId: string; status: MessageStatusType }> {
  const existing = await query<{ id: string; conversation_id: string; sender_id: string }>(
    "SELECT id, conversation_id, sender_id FROM messages WHERE id = $1",
    [messageId]
  );

  const message = existing.rows[0];
  if (!message) {
    throw new AppError("Message not found", 404, "MESSAGE_NOT_FOUND");
  }

  await assertConversationParticipant(message.conversation_id, userId);

  if (message.sender_id !== userId) {
    const aggregatedStatus = await withTransaction(async (client) => {
      await client.query(
        `UPDATE message_statuses
         SET status = 'read', updated_at = NOW()
         WHERE message_id = $1 AND user_id = $2 AND status != 'read'`,
        [messageId, userId]
      );

      await client.query(
        `UPDATE conversation_participants
         SET last_read_at = NOW()
         WHERE conversation_id = $1 AND user_id = $2`,
        [message.conversation_id, userId]
      );

      const aggRes = await client.query<{ aggregated_status: MessageStatusType }>(
        `SELECT
           CASE
             WHEN BOOL_AND(status = 'read') THEN 'read'
             WHEN BOOL_OR(status IN ('delivered', 'read')) THEN 'delivered'
             ELSE 'sent'
           END AS aggregated_status
         FROM message_statuses
         WHERE message_id = $1`,
        [messageId]
      );

      return aggRes.rows[0]?.aggregated_status ?? "read";
    });

    const io = getSocketIO();
    if (io) {
      io.to(`conversation:${message.conversation_id}`).emit("message:status", {
        messageId,
        conversationId: message.conversation_id,
        userId,
        status: aggregatedStatus,
      });
    }
  }

  return {
    messageId,
    conversationId: message.conversation_id,
    status: "read",
  };
}

export async function markConversationAsRead(
  conversationId: string,
  userId: string
): Promise<{ conversationId: string; updatedMessageIds: string[] }> {
  await assertConversationParticipant(conversationId, userId);

  const updatedIds = await withTransaction(async (client) => {
    const result = await client.query<{ message_id: string }>(
      `UPDATE message_statuses ms
       SET status = 'read', updated_at = NOW()
       FROM messages m
       WHERE ms.message_id = m.id
         AND m.conversation_id = $1
         AND ms.user_id = $2
         AND ms.status != 'read'
       RETURNING ms.message_id`,
      [conversationId, userId]
    );

    await client.query(
      `UPDATE conversation_participants
       SET last_read_at = NOW()
       WHERE conversation_id = $1 AND user_id = $2`,
      [conversationId, userId]
    );

    return result.rows.map((row) => row.message_id);
  });

  if (updatedIds.length > 0) {
    const aggRes = await query<{
      message_id: string;
      aggregated_status: MessageStatusType;
    }>(
      `SELECT
         message_id,
         CASE
           WHEN BOOL_AND(status = 'read') THEN 'read'
           WHEN BOOL_OR(status IN ('delivered', 'read')) THEN 'delivered'
           ELSE 'sent'
         END AS aggregated_status
       FROM message_statuses
       WHERE message_id = ANY($1::uuid[])
       GROUP BY message_id`,
      [updatedIds]
    );

    const fullyReadIds: string[] = [];
    const deliveredIds: string[] = [];
    for (const row of aggRes.rows) {
      if (row.aggregated_status === "read") {
        fullyReadIds.push(row.message_id);
      } else if (row.aggregated_status === "delivered") {
        deliveredIds.push(row.message_id);
      }
    }

    const io = getSocketIO();
    if (io) {
      if (fullyReadIds.length > 0) {
        io.to(`conversation:${conversationId}`).emit("conversation:read", {
          conversationId,
          userId,
          messageIds: fullyReadIds,
          status: "read",
        });
      }
      for (const msgId of deliveredIds) {
        io.to(`conversation:${conversationId}`).emit("message:status", {
          messageId: msgId,
          conversationId,
          userId,
          status: "delivered",
        });
      }
    }
  }

  return {
    conversationId,
    updatedMessageIds: updatedIds,
  };
}

export async function markPendingMessagesDelivered(userId: string): Promise<void> {
  const result = await query<{ message_id: string; conversation_id: string }>(
    `UPDATE message_statuses ms
     SET status = 'delivered', updated_at = NOW()
     FROM messages m
     WHERE ms.message_id = m.id
       AND ms.user_id = $1
       AND ms.status = 'sent'
     RETURNING ms.message_id, m.conversation_id`,
    [userId]
  );

  const io = getSocketIO();
  if (io && result.rows.length > 0) {
    for (const row of result.rows) {
      io.to(`conversation:${row.conversation_id}`).emit("message:status", {
        messageId: row.message_id,
        conversationId: row.conversation_id,
        userId,
        status: "delivered",
      });
    }
  }
}

export async function sendVoiceMessage(
  conversationId: string,
  senderId: string,
  input: {
    audioBuffer: Buffer;
    mimeType: string;
    durationMs: number;
    waveform?: number[];
    replyToId?: string;
  }
): Promise<MessageResponse> {
  await assertConversationParticipant(conversationId, senderId);

  if (!Buffer.isBuffer(input.audioBuffer) || input.audioBuffer.length === 0) {
    throw new AppError("Voice recording cannot be empty", 400, "EMPTY_VOICE_AUDIO");
  }

  if (input.audioBuffer.length > MAX_VOICE_MESSAGE_BYTES) {
    throw new AppError(
      "Voice recording exceeds maximum size of 5 MB",
      413,
      "VOICE_TOO_LARGE"
    );
  }

  const normalizedMime = normalizeVoiceMimeType(input.mimeType);
  const waveform = normalizeVoiceWaveform(input.waveform ?? []);
  const durationMs = Math.max(0, Math.min(600_000, Math.round(input.durationMs)));

  const { message, unhiddenRecipientIds } = await withTransaction(async (client) => {
    await assertMessageRequestAllowed(client, {
      conversationId,
      userId: senderId,
      additionalMessages: 1,
      charDelta: 0,
    });

    if (input.replyToId) {
      const replyCheck = await client.query<{ id: string }>(
        "SELECT id FROM messages WHERE id = $1 AND conversation_id = $2",
        [input.replyToId, conversationId]
      );
      if (!replyCheck.rowCount || replyCheck.rowCount === 0) {
        throw new AppError(
          "Replied message not found in this conversation",
          404,
          "REPLY_MESSAGE_NOT_FOUND"
        );
      }
    }

    const inserted = await client.query<MessageRow>(
      `INSERT INTO messages (conversation_id, sender_id, reply_to_id, content, message_type)
       VALUES ($1, $2, $3, $4, 'voice')
       RETURNING id, conversation_id, sender_id, reply_to_id, content, message_type, created_at, updated_at, deleted_at, 'sent'::text AS aggregated_status`,
      [conversationId, senderId, input.replyToId || null, "Voice message"]
    );

    const createdMessage = inserted.rows[0];

    const voiceInserted = await client.query<{
      id: string;
      mime_type: string;
      duration_ms: number;
      byte_size: number;
      waveform: unknown;
    }>(
      `INSERT INTO voice_messages (
         message_id, conversation_id, sender_id, mime_type, byte_size, duration_ms, waveform, audio_data
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       RETURNING id, mime_type, duration_ms, byte_size, waveform`,
      [
        createdMessage.id,
        conversationId,
        senderId,
        normalizedMime,
        input.audioBuffer.length,
        durationMs,
        JSON.stringify(waveform),
        input.audioBuffer,
      ]
    );

    const voiceRow = voiceInserted.rows[0];
    createdMessage.voice_id = voiceRow.id;
    createdMessage.voice_mime_type = voiceRow.mime_type;
    createdMessage.voice_duration_ms = voiceRow.duration_ms;
    createdMessage.voice_byte_size = voiceRow.byte_size;
    createdMessage.voice_waveform = voiceRow.waveform;

    const unhiddenRes = await client.query<{ user_id: string }>(
      `UPDATE conversation_participants
       SET is_hidden = FALSE
       WHERE conversation_id = $1 AND user_id != $2 AND is_hidden = TRUE
       RETURNING user_id`,
      [conversationId, senderId]
    );

    const participants = await client.query<{ user_id: string }>(
      "SELECT user_id FROM conversation_participants WHERE conversation_id = $1 AND user_id != $2",
      [conversationId, senderId]
    );

    let overallStatus: MessageStatusType = "sent";
    for (const participant of participants.rows) {
      const recipientStatus: MessageStatusType = isUserOnline(participant.user_id)
        ? "delivered"
        : "sent";

      if (recipientStatus === "delivered") {
        overallStatus = "delivered";
      }

      await client.query(
        `INSERT INTO message_statuses (message_id, user_id, status)
         VALUES ($1, $2, $3)
         ON CONFLICT (message_id, user_id) DO NOTHING`,
        [createdMessage.id, participant.user_id, recipientStatus]
      );
    }

    await client.query(
      "UPDATE conversations SET updated_at = NOW() WHERE id = $1",
      [conversationId]
    );

    createdMessage.aggregated_status = overallStatus;
    return {
      message: mapMessageRow(createdMessage),
      unhiddenRecipientIds: unhiddenRes.rows.map((r) => r.user_id),
    };
  });

  const io = getSocketIO();
  if (io) {
    for (const uid of unhiddenRecipientIds) {
      io.in(`user:${uid}`).socketsJoin(`conversation:${conversationId}`);
    }
    io.to(`conversation:${conversationId}`).emit("message:new", message);
  }

  return message;
}

export async function getVoiceRecordingForUser(
  voiceId: string,
  userId: string
): Promise<{
  id: string;
  mimeType: string;
  byteSize: number;
  durationMs: number;
  audioData: Buffer;
}> {
  const result = await query<{
    id: string;
    mime_type: string;
    byte_size: number;
    duration_ms: number;
    audio_data: Buffer;
    deleted_at: Date | null;
    is_hidden: boolean;
    history_cleared_at: Date | null;
    message_created_at: Date;
  }>(
    `SELECT
       vm.id,
       vm.mime_type,
       vm.byte_size,
       vm.duration_ms,
       vm.audio_data,
       m.deleted_at,
       cp.is_hidden,
       cp.history_cleared_at,
       m.created_at AS message_created_at
     FROM voice_messages vm
     JOIN messages m ON m.id = vm.message_id
     JOIN conversation_participants cp
       ON cp.conversation_id = vm.conversation_id AND cp.user_id = $2
     WHERE vm.id = $1`,
    [voiceId, userId]
  );

  const row = result.rows[0];
  if (
    !row ||
    row.deleted_at ||
    row.is_hidden ||
    (row.history_cleared_at && row.message_created_at <= row.history_cleared_at)
  ) {
    throw new AppError("Voice message not found", 404, "VOICE_NOT_FOUND");
  }

  return {
    id: row.id,
    mimeType: row.mime_type,
    byteSize: Number(row.byte_size),
    durationMs: Number(row.duration_ms),
    audioData: Buffer.isBuffer(row.audio_data)
      ? row.audio_data
      : Buffer.from(row.audio_data),
  };
}
