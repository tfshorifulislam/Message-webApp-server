import { Server, Socket } from "socket.io";
import { z } from "zod";
import {
  assertConversationParticipant,
  getUserConversationIds,
} from "../modules/conversations/conversations.service";
import {
  markConversationAsRead,
  markMessageAsRead,
  markPendingMessagesDelivered,
  sendMessage,
} from "../modules/messages/messages.service";
import { sendMessageSchema } from "../modules/messages/messages.validation";
import { updateLastSeen } from "../modules/users/users.service";
import { addOnlineSocket, removeOnlineSocket } from "./presence";

export const SOCKET_EVENTS = {
  CONVERSATION_JOIN: "conversation:join",
  CONVERSATION_LEAVE: "conversation:leave",
  CONVERSATION_READ: "conversation:read",
  GROUP_JOIN: "group:join",
  GROUP_LEAVE: "group:leave",
  GROUP_UPDATED: "group:updated",
  GROUP_MEMBER_ADDED: "group:member_added",
  GROUP_MEMBER_REMOVED: "group:member_removed",
  GROUP_MEMBER_ROLE_UPDATED: "group:member_role_updated",
  MESSAGE_SEND: "message:send",
  MESSAGE_NEW: "message:new",
  MESSAGE_UPDATED: "message:updated",
  MESSAGE_DELETED: "message:deleted",
  MESSAGE_READ: "message:read",
  MESSAGE_STATUS: "message:status",
  TYPING_START: "typing:start",
  TYPING_STOP: "typing:stop",
  USER_ONLINE: "user:online",
  USER_OFFLINE: "user:offline",
} as const;

const uuidSchema = z.string().uuid();

type AckCallback = (response: { ok: boolean; data?: unknown; error?: string }) => void;

function replyAck(ack: unknown, payload: { ok: boolean; data?: unknown; error?: string }): void {
  if (typeof ack === "function") {
    (ack as AckCallback)(payload);
  }
}

export async function registerSocketEvents(io: Server, socket: Socket): Promise<void> {
  const user = socket.data.user as {
    id: string;
    email: string;
    name: string;
    username: string;
  };

  const becameOnline = addOnlineSocket(user.id, socket.id);
  socket.join(`user:${user.id}`);

  try {
    const conversationIds = await getUserConversationIds(user.id);
    for (const conversationId of conversationIds) {
      socket.join(`conversation:${conversationId}`);
    }

    await markPendingMessagesDelivered(user.id);

    if (becameOnline) {
      for (const conversationId of conversationIds) {
        socket.to(`conversation:${conversationId}`).emit(SOCKET_EVENTS.USER_ONLINE, {
          userId: user.id,
        });
      }
    }
  } catch (error) {
    console.error("Error initializing socket rooms:", error);
  }

  const handleJoinRoom = async (payload: { conversationId?: string }, ack: unknown) => {
    try {
      const conversationId = uuidSchema.parse(payload?.conversationId);
      await assertConversationParticipant(conversationId, user.id);
      socket.join(`conversation:${conversationId}`);
      replyAck(ack, { ok: true, data: { conversationId } });
    } catch (error) {
      replyAck(ack, {
        ok: false,
        error: error instanceof Error ? error.message : "Failed to join conversation",
      });
    }
  };

  const handleLeaveRoom = (payload: { conversationId?: string }, ack: unknown) => {
    const parsed = uuidSchema.safeParse(payload?.conversationId);
    if (!parsed.success) {
      replyAck(ack, { ok: false, error: "Invalid conversationId" });
      return;
    }
    socket.leave(`conversation:${parsed.data}`);
    replyAck(ack, { ok: true });
  };

  socket.on(SOCKET_EVENTS.CONVERSATION_JOIN, handleJoinRoom);
  socket.on(SOCKET_EVENTS.CONVERSATION_LEAVE, handleLeaveRoom);
  socket.on(SOCKET_EVENTS.GROUP_JOIN, handleJoinRoom);
  socket.on(SOCKET_EVENTS.GROUP_LEAVE, handleLeaveRoom);

  socket.on(
    SOCKET_EVENTS.MESSAGE_SEND,
    async (
      payload: {
        conversationId?: string;
        content?: string;
        messageType?: "text" | "image" | "file";
        replyToId?: string;
      },
      ack
    ) => {
      try {
        const conversationId = uuidSchema.parse(payload?.conversationId);
        const validated = sendMessageSchema.parse({
          content: payload?.content,
          messageType: payload?.messageType,
          replyToId: payload?.replyToId,
        });

        const message = await sendMessage(conversationId, user.id, validated);
        replyAck(ack, { ok: true, data: message });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to send message",
        });
      }
    }
  );

  socket.on(SOCKET_EVENTS.MESSAGE_READ, async (payload: { messageId?: string }, ack) => {
    try {
      const messageId = uuidSchema.parse(payload?.messageId);
      const result = await markMessageAsRead(messageId, user.id);
      replyAck(ack, { ok: true, data: result });
    } catch (error) {
      replyAck(ack, {
        ok: false,
        error: error instanceof Error ? error.message : "Failed to mark message read",
      });
    }
  });

  socket.on(
    SOCKET_EVENTS.CONVERSATION_READ,
    async (payload: { conversationId?: string }, ack) => {
      try {
        const conversationId = uuidSchema.parse(payload?.conversationId);
        const result = await markConversationAsRead(conversationId, user.id);
        replyAck(ack, { ok: true, data: result });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to mark conversation read",
        });
      }
    }
  );

  socket.on(SOCKET_EVENTS.TYPING_START, async (payload: { conversationId?: string }) => {
    const parsed = uuidSchema.safeParse(payload?.conversationId);
    if (!parsed.success) return;

    try {
      await assertConversationParticipant(parsed.data, user.id);
      socket.to(`conversation:${parsed.data}`).emit(SOCKET_EVENTS.TYPING_START, {
        conversationId: parsed.data,
        userId: user.id,
        userName: user.name,
      });
    } catch {
      // Ignore unauthorized typing events
    }
  });

  socket.on(SOCKET_EVENTS.TYPING_STOP, async (payload: { conversationId?: string }) => {
    const parsed = uuidSchema.safeParse(payload?.conversationId);
    if (!parsed.success) return;

    try {
      await assertConversationParticipant(parsed.data, user.id);
      socket.to(`conversation:${parsed.data}`).emit(SOCKET_EVENTS.TYPING_STOP, {
        conversationId: parsed.data,
        userId: user.id,
        userName: user.name,
      });
    } catch {
      // Ignore unauthorized typing events
    }
  });

  socket.on("disconnect", async () => {
    const becameOffline = removeOnlineSocket(user.id, socket.id);
    if (!becameOffline) {
      return;
    }

    try {
      const lastSeen = await updateLastSeen(user.id);
      const conversationIds = await getUserConversationIds(user.id);

      for (const conversationId of conversationIds) {
        io.to(`conversation:${conversationId}`).emit(SOCKET_EVENTS.USER_OFFLINE, {
          userId: user.id,
          lastSeen: lastSeen.toISOString(),
        });
      }
    } catch (error) {
      console.error("Error handling socket disconnect:", error);
    }
  });
}
