import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { isUserOnline } from "../../sockets/presence";
import { AppError } from "../../utils/app-error";
import { assertConversationParticipant } from "../conversations/conversations.service";
import {
  MessageContentType,
  MessageResponse,
  MessageStatusType,
  PaginatedMessages,
} from "./messages.types";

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
}

function mapMessageRow(row: MessageRow): MessageResponse {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    replyToId: row.reply_to_id,
    content: row.deleted_at ? "This message was deleted" : row.content,
    messageType: row.message_type,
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
    "SELECT COUNT(*) AS total FROM messages WHERE conversation_id = $1",
    [conversationId]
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
       WHERE m.conversation_id = $1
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

  const message = await withTransaction(async (client) => {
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
        input.content.trim(),
        input.messageType || "text",
      ]
    );

    const createdMessage = inserted.rows[0];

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
    return mapMessageRow(createdMessage);
  });

  const io = getSocketIO();
  if (io) {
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
      "You can only edit your own messages",
      403,
      "FORBIDDEN_MESSAGE_EDIT"
    );
  }

  if (message.deleted_at) {
    throw new AppError("Cannot edit a deleted message", 400, "MESSAGE_DELETED");
  }

  const updated = await query<MessageRow>(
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
    [content.trim(), messageId]
  );

  const mapped = mapMessageRow(updated.rows[0]);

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
