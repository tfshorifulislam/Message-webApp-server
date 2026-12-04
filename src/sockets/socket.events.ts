import { Server, Socket } from "socket.io";
import { z } from "zod";
import {
  acceptCall,
  assertCallParticipant,
  finalizeCall,
  getActiveCallForUser,
  initiateCall,
} from "../modules/calls/calls.service";
import {
  callIceCandidatePayloadSchema,
  callIdPayloadSchema,
  callInitiateSchema,
  callSdpPayloadSchema,
} from "../modules/calls/calls.validation";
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
  CALL_INITIATE: "call:initiate",
  CALL_INCOMING: "call:incoming",
  CALL_OUTGOING: "call:outgoing",
  CALL_ACCEPT: "call:accept",
  CALL_ACCEPTED: "call:accepted",
  CALL_REJECT: "call:reject",
  CALL_REJECTED: "call:rejected",
  CALL_CANCEL: "call:cancel",
  CALL_CANCELLED: "call:cancelled",
  CALL_BUSY: "call:busy",
  CALL_END: "call:end",
  CALL_ENDED: "call:ended",
  CALL_OFFER: "call:offer",
  CALL_ANSWER: "call:answer",
  CALL_ICE_CANDIDATE: "call:ice-candidate",
  CALL_PARTICIPANT_DISCONNECTED: "call:participant-disconnected",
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

  const activeCallOnConnect = getActiveCallForUser(user.id);
  if (activeCallOnConnect?.disconnectTimer) {
    clearTimeout(activeCallOnConnect.disconnectTimer);
    activeCallOnConnect.disconnectTimer = null;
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

  socket.on(
    SOCKET_EVENTS.CALL_INITIATE,
    async (
      payload: { conversationId?: string; callType?: "audio" | "video" },
      ack
    ) => {
      try {
        const validated = callInitiateSchema.parse(payload);
        const result = await initiateCall({
          conversationId: validated.conversationId,
          callerId: user.id,
          callerSocketId: socket.id,
          callType: validated.callType,
        });

        if (result.outcome === "busy") {
          socket.emit(SOCKET_EVENTS.CALL_BUSY, {
            callId: result.call.id,
            conversationId: validated.conversationId,
            receiverId: result.receiverId,
            call: result.call,
          });
          replyAck(ack, {
            ok: false,
            error: "User is busy on another call",
            data: result.call,
          });
          return;
        }

        if (result.outcome !== "ringing") {
          replyAck(ack, {
            ok: false,
            error: "User is currently offline",
            data: result.call,
          });
          return;
        }

        io.to(`user:${result.session.receiverId}`).emit(
          SOCKET_EVENTS.CALL_INCOMING,
          {
            call: result.call,
            caller: result.caller,
          }
        );

        socket.emit(SOCKET_EVENTS.CALL_OUTGOING, {
          call: result.call,
          receiver: result.receiver,
        });

        replyAck(ack, { ok: true, data: result.call });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to start call",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.CALL_ACCEPT,
    async (payload: { callId?: string }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const { session, call } = await acceptCall(callId, user.id, socket.id);

        io.to(`user:${session.callerId}`).emit(SOCKET_EVENTS.CALL_ACCEPTED, {
          callId,
          conversationId: session.conversationId,
          call,
          acceptedBy: user.id,
        });

        replyAck(ack, { ok: true, data: call });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to accept call",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.CALL_REJECT,
    async (payload: { callId?: string }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const result = await finalizeCall(callId, user.id, "rejected");
        if (!result) {
          replyAck(ack, { ok: false, error: "Call not found" });
          return;
        }

        const eventPayload = {
          callId,
          conversationId: result.session.conversationId,
          call: result.call,
          rejectedBy: user.id,
        };
        io.to(`user:${result.session.callerId}`).emit(
          SOCKET_EVENTS.CALL_REJECTED,
          eventPayload
        );
        io.to(`user:${result.session.receiverId}`).emit(
          SOCKET_EVENTS.CALL_REJECTED,
          eventPayload
        );
        replyAck(ack, { ok: true, data: result.call });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to reject call",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.CALL_CANCEL,
    async (payload: { callId?: string }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const session = assertCallParticipant(callId, user.id);
        if (session.callerId !== user.id) {
          replyAck(ack, { ok: false, error: "Only the caller can cancel" });
          return;
        }

        const result = await finalizeCall(callId, user.id, "cancelled");
        if (!result) {
          replyAck(ack, { ok: false, error: "Call not found" });
          return;
        }

        const eventPayload = {
          callId,
          conversationId: result.session.conversationId,
          call: result.call,
          cancelledBy: user.id,
        };
        io.to(`user:${result.session.receiverId}`).emit(
          SOCKET_EVENTS.CALL_CANCELLED,
          eventPayload
        );
        io.to(`user:${result.session.callerId}`).emit(
          SOCKET_EVENTS.CALL_CANCELLED,
          eventPayload
        );
        replyAck(ack, { ok: true, data: result.call });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to cancel call",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.CALL_BUSY,
    async (payload: { callId?: string }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const result = await finalizeCall(callId, user.id, "busy");
        if (!result) {
          replyAck(ack, { ok: false, error: "Call not found" });
          return;
        }

        io.to(`user:${result.session.callerId}`).emit(SOCKET_EVENTS.CALL_BUSY, {
          callId,
          conversationId: result.session.conversationId,
          receiverId: user.id,
          call: result.call,
        });
        replyAck(ack, { ok: true, data: result.call });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to report busy",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.CALL_END,
    async (payload: { callId?: string; reason?: "completed" | "failed" }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const nextStatus = payload?.reason === "failed" ? "failed" : "completed";
        const result = await finalizeCall(callId, user.id, nextStatus);
        if (!result) {
          replyAck(ack, { ok: false, error: "Call not found" });
          return;
        }

        const eventPayload = {
          callId,
          conversationId: result.session.conversationId,
          call: result.call,
          endedBy: user.id,
        };
        io.to(`user:${result.session.callerId}`).emit(
          SOCKET_EVENTS.CALL_ENDED,
          eventPayload
        );
        io.to(`user:${result.session.receiverId}`).emit(
          SOCKET_EVENTS.CALL_ENDED,
          eventPayload
        );
        replyAck(ack, { ok: true, data: result.call });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to end call",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.CALL_OFFER,
    (payload: { callId?: string; sdp?: unknown }, ack) => {
      try {
        const validated = callSdpPayloadSchema.parse(payload);
        const session = assertCallParticipant(validated.callId, user.id);
        const peerId =
          session.callerId === user.id ? session.receiverId : session.callerId;

        io.to(`user:${peerId}`).emit(SOCKET_EVENTS.CALL_OFFER, {
          callId: validated.callId,
          sdp: validated.sdp,
          fromUserId: user.id,
        });
        replyAck(ack, { ok: true });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to relay offer",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.CALL_ANSWER,
    (payload: { callId?: string; sdp?: unknown }, ack) => {
      try {
        const validated = callSdpPayloadSchema.parse(payload);
        const session = assertCallParticipant(validated.callId, user.id);
        const peerId =
          session.callerId === user.id ? session.receiverId : session.callerId;

        io.to(`user:${peerId}`).emit(SOCKET_EVENTS.CALL_ANSWER, {
          callId: validated.callId,
          sdp: validated.sdp,
          fromUserId: user.id,
        });
        replyAck(ack, { ok: true });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error: error instanceof Error ? error.message : "Failed to relay answer",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.CALL_ICE_CANDIDATE,
    (payload: { callId?: string; candidate?: unknown }, ack) => {
      try {
        const validated = callIceCandidatePayloadSchema.parse(payload);
        const session = assertCallParticipant(validated.callId, user.id);
        const peerId =
          session.callerId === user.id ? session.receiverId : session.callerId;

        io.to(`user:${peerId}`).emit(SOCKET_EVENTS.CALL_ICE_CANDIDATE, {
          callId: validated.callId,
          candidate: validated.candidate,
          fromUserId: user.id,
        });
        replyAck(ack, { ok: true });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to relay ICE candidate",
        });
      }
    }
  );

  socket.on("disconnect", async () => {
    const becameOffline = removeOnlineSocket(user.id, socket.id);
    if (!becameOffline) {
      return;
    }

    try {
      const activeCall = getActiveCallForUser(user.id);
      if (activeCall) {
        const peerId =
          activeCall.callerId === user.id
            ? activeCall.receiverId
            : activeCall.callerId;

        if (activeCall.status === "ringing") {
          const finalStatus =
            activeCall.callerId === user.id ? "cancelled" : "missed";
          const finalized = await finalizeCall(activeCall.id, null, finalStatus);
          if (finalized) {
            const eventName =
              finalStatus === "cancelled"
                ? SOCKET_EVENTS.CALL_CANCELLED
                : SOCKET_EVENTS.CALL_ENDED;
            io.to(`user:${peerId}`).emit(eventName, {
              callId: activeCall.id,
              conversationId: activeCall.conversationId,
              call: finalized.call,
              endedBy: user.id,
            });
          }
        } else {
          io.to(`user:${peerId}`).emit(
            SOCKET_EVENTS.CALL_PARTICIPANT_DISCONNECTED,
            {
              callId: activeCall.id,
              userId: user.id,
            }
          );

          activeCall.disconnectTimer = setTimeout(() => {
            void finalizeCall(activeCall.id, null, "failed")
              .then((finalized) => {
                if (finalized) {
                  io.to(`user:${peerId}`).emit(SOCKET_EVENTS.CALL_ENDED, {
                    callId: activeCall.id,
                    conversationId: activeCall.conversationId,
                    call: finalized.call,
                    endedBy: user.id,
                  });
                }
              })
              .catch(() => {});
          }, 15000);
        }
      }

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
}
