import { Server, Socket } from "socket.io";
import { z } from "zod";
import { query } from "../config/database";
import {
  acceptCall,
  assertCallParticipant,
  CALL_RING_TIMEOUT_MS,
  finalizeCall,
  getActiveCallForUser,
  getPendingIncomingCallForUser,
  initiateCall,
  markCallConnected,
  markCallDeliveredToRecipient,
} from "../modules/calls/calls.service";
import {
  assertGroupCallRelayTargets,
  finalizeGroupCall,
  getActiveGroupCallForUser,
  joinGroupCall,
  leaveGroupCall,
  startGroupCall,
  toGroupCallSummary,
  updateGroupCallCamera,
  updateGroupCallMute,
  updateGroupCallParticipantStatus,
} from "../modules/calls/group-calls.service";
import {
  callIceCandidatePayloadSchema,
  callIdPayloadSchema,
  callInitiateSchema,
  callSdpPayloadSchema,
  groupCallCameraSchema,
  groupCallJoinSchema,
  groupCallMuteSchema,
  groupCallParticipantUpdateSchema,
  groupCallRelayIceSchema,
  groupCallRelaySdpSchema,
  groupCallStartSchema,
} from "../modules/calls/calls.validation";
import {
  assertConversationParticipant,
  getPresenceAudienceUserIds,
  getUserActiveConversationIds,
} from "../modules/conversations/conversations.service";
import {
  markConversationAsRead,
  markMessageAsRead,
  markPendingMessagesDelivered,
  sendMessage,
} from "../modules/messages/messages.service";
import { sendMessageSchema } from "../modules/messages/messages.validation";
import {
  sendCallEndedPushToUsers,
  sendPushToUsers,
} from "../modules/notifications/push.service";
import { updateLastSeen } from "../modules/users/users.service";
import { canAccessStatusRoom } from "../modules/statuses/statuses.service";
import { addOnlineSocket, removeOnlineSocket } from "./presence";

export const SOCKET_EVENTS = {
  CONVERSATION_JOIN: "conversation:join",
  CONVERSATION_LEAVE: "conversation:leave",
  CONVERSATION_READ: "conversation:read",
  CONVERSATION_DELETED: "conversation:deleted",
  CONVERSATION_REQUEST_UPDATED: "conversation:request_updated",
  CONVERSATION_MUTE_UPDATED: "conversation:mute_updated",
  RELATIONSHIP_UPDATED: "relationship:updated",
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
  MESSAGE_EXPIRED: "message:expired",
  MESSAGE_READ: "message:read",
  MESSAGE_STATUS: "message:status",
  TYPING_START: "typing:start",
  TYPING_STOP: "typing:stop",
  USER_ONLINE: "user:online",
  USER_OFFLINE: "user:offline",
  CALL_INITIATE: "call:initiate",
  CALL_INCOMING: "call:incoming",
  CALL_OUTGOING: "call:outgoing",
  CALL_RINGING: "call:ringing",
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
  CALL_CONNECTED: "call:connected",
  CALL_ICE_CANDIDATE: "call:ice-candidate",
  CALL_ICE_RESTART: "call:ice-restart",
  CALL_PARTICIPANT_DISCONNECTED: "call:participant-disconnected",
  GROUP_CALL_START: "group-call:start",
  GROUP_CALL_INCOMING: "group-call:incoming",
  GROUP_CALL_JOIN: "group-call:join",
  GROUP_CALL_LEAVE: "group-call:leave",
  GROUP_CALL_PARTICIPANT_JOINED: "group-call:participant-joined",
  GROUP_CALL_PARTICIPANT_LEFT: "group-call:participant-left",
  GROUP_CALL_OFFER: "group-call:offer",
  GROUP_CALL_ANSWER: "group-call:answer",
  GROUP_CALL_ICE_CANDIDATE: "group-call:ice-candidate",
  GROUP_CALL_MUTE: "group-call:mute",
  GROUP_CALL_CAMERA: "group-call:camera",
  GROUP_CALL_END: "group-call:end",
  GROUP_CALL_PARTICIPANT_UPDATE: "group-call:participant-update",
  STATUS_JOIN: "status:join",
  STATUS_LEAVE: "status:leave",
} as const;

const uuidSchema = z.string().uuid();

type AckCallback = (response: { ok: boolean; data?: unknown; error?: string }) => void;

function replyAck(ack: unknown, payload: { ok: boolean; data?: unknown; error?: string }): void {
  if (typeof ack === "function") {
    (ack as AckCallback)(payload);
  }
}

// Typing indicators are ephemeral UI hints: they must not persist to
// PostgreSQL and must not cost a DB round trip per keystroke-group. We
// cache the (participant AND not-blocked) check per (user, conversation)
// with a short TTL, so typing emits with at most one query per TTL window
// instead of two per event. Real messaging still re-authorizes on every
// send against the database, so security-critical paths are unaffected.
const typingAuthzCache = new Map<string, { expiresAt: number; allowed: boolean }>();
const TYPING_AUTHZ_TTL_MS = 15_000;
const TYPING_AUTHZ_MAX_ENTRIES = 5000;

async function canTypeInConversation(conversationId: string, userId: string): Promise<boolean> {
  const key = `${userId}:${conversationId}`;
  const cached = typingAuthzCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.allowed;
  }

  const res = await query<{ is_participant: boolean; is_blocked: boolean }>(
    `SELECT
       EXISTS(
         SELECT 1 FROM conversation_participants cp
         WHERE cp.conversation_id = $1 AND cp.user_id = $2
       ) AS is_participant,
       CASE
         WHEN c.type = 'group' THEN false
         WHEN COALESCE(
               ur.status,
               CASE WHEN c.request_status = 'rejected'
                    THEN 'blocked' ELSE c.request_status END
             ) = 'blocked' THEN true
         ELSE false
       END AS is_blocked
     FROM conversations c
     LEFT JOIN user_relationships ur ON ur.id = c.relationship_id
     WHERE c.id = $1`,
    [conversationId, userId]
  );
  const row = res.rows[0];
  const allowed = !!row && row.is_participant && !row.is_blocked;

  typingAuthzCache.set(key, { expiresAt: Date.now() + TYPING_AUTHZ_TTL_MS, allowed });
  if (typingAuthzCache.size > TYPING_AUTHZ_MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of typingAuthzCache) {
      if (v.expiresAt <= now) typingAuthzCache.delete(k);
    }
  }
  return allowed;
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
  if (
    activeCallOnConnect &&
    activeCallOnConnect.receiverId === user.id &&
    activeCallOnConnect.status === "ringing" &&
    activeCallOnConnect.callerProfile
  ) {
    activeCallOnConnect.receiverSocketId = socket.id;
    activeCallOnConnect.recipientDelivered = true;
    socket.emit(SOCKET_EVENTS.CALL_INCOMING, {
      call: {
        id: activeCallOnConnect.id,
        conversationId: activeCallOnConnect.conversationId,
        callerId: activeCallOnConnect.callerId,
        receiverId: activeCallOnConnect.receiverId,
        callType: activeCallOnConnect.callType,
        status: activeCallOnConnect.status,
        isGroup: false,
        startedAt: activeCallOnConnect.startedAt
          ? activeCallOnConnect.startedAt.toISOString()
          : null,
        endedAt: null,
        durationSeconds: 0,
        createdAt: new Date().toISOString(),
        caller: activeCallOnConnect.callerProfile,
        receiver: activeCallOnConnect.receiverProfile,
      },
      caller: activeCallOnConnect.callerProfile,
    });
  }

  const activeGroupCallOnConnect = getActiveGroupCallForUser(user.id);
  const groupSelfOnConnect = activeGroupCallOnConnect?.participants.get(user.id);
  if (groupSelfOnConnect) {
    if (groupSelfOnConnect.disconnectTimer) {
      clearTimeout(groupSelfOnConnect.disconnectTimer);
      groupSelfOnConnect.disconnectTimer = null;
    }
    groupSelfOnConnect.socketId = socket.id;
    groupSelfOnConnect.connectionStatus = "connected";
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
    SOCKET_EVENTS.STATUS_JOIN,
    async (payload: { statusId?: string }, ack: unknown) => {
      const parsed = uuidSchema.safeParse(payload?.statusId);
      if (!parsed.success) {
        replyAck(ack, { ok: false, error: "Invalid statusId" });
        return;
      }
      try {
        const allowed = await canAccessStatusRoom(parsed.data, user.id);
        if (!allowed) {
          replyAck(ack, {
            ok: false,
            error: "Not authorized to join this status room",
          });
          return;
        }
        socket.join(`status:${parsed.data}`);
        replyAck(ack, { ok: true });
      } catch {
        replyAck(ack, { ok: false, error: "Failed to join status room" });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.STATUS_LEAVE,
    (payload: { statusId?: string }, ack: unknown) => {
      const parsed = uuidSchema.safeParse(payload?.statusId);
      if (!parsed.success) {
        replyAck(ack, { ok: false, error: "Invalid statusId" });
        return;
      }
      socket.leave(`status:${parsed.data}`);
      replyAck(ack, { ok: true });
    }
  );

  socket.on(
    SOCKET_EVENTS.MESSAGE_SEND,
    async (
      payload: {
        conversationId?: string;
        content?: string;
        messageType?: "text" | "image" | "file";
        replyToId?: string;
        clientMessageId?: string;
        isEncrypted?: boolean;
        encryptionVersion?: number;
        senderDeviceId?: number;
        encryptedEnvelopes?: Parameters<typeof sendMessage>[2]["encryptedEnvelopes"];
      },
      ack
    ) => {
      const timingStartedAt = Date.now();
      try {
        const conversationId = uuidSchema.parse(payload?.conversationId);
        const validated = sendMessageSchema.parse({
          content: payload?.content,
          messageType: payload?.messageType,
          replyToId: payload?.replyToId,
          clientMessageId: payload?.clientMessageId,
          isEncrypted: payload?.isEncrypted,
          encryptionVersion: payload?.encryptionVersion,
          senderDeviceId: payload?.senderDeviceId,
          encryptedEnvelopes: payload?.encryptedEnvelopes,
        });

        const message = await sendMessage(conversationId, user.id, validated);
        if (process.env.MESSAGE_TIMING_LOGS === "1") {
          console.log("[msg-timing] socket_send_ack_ready", {
            elapsedMs: Date.now() - timingStartedAt,
            conversationId,
            messageId: message.id,
          });
        }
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

    if (!(await canTypeInConversation(parsed.data, user.id))) return;

    socket.to(`conversation:${parsed.data}`).emit(SOCKET_EVENTS.TYPING_START, {
      conversationId: parsed.data,
      userId: user.id,
      userName: user.name,
    });
  });

  socket.on(SOCKET_EVENTS.TYPING_STOP, async (payload: { conversationId?: string }) => {
    const parsed = uuidSchema.safeParse(payload?.conversationId);
    if (!parsed.success) return;

    if (!(await canTypeInConversation(parsed.data, user.id))) return;

    socket.to(`conversation:${parsed.data}`).emit(SOCKET_EVENTS.TYPING_STOP, {
      conversationId: parsed.data,
      userId: user.id,
      userName: user.name,
    });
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

        // Start server-side ring timeout so unanswered calls finalize as "missed" ("No answer")
        result.session.ringTimeoutTimer = setTimeout(() => {
          void finalizeCall(result.call.id, null, "missed")
            .then((finalized) => {
              if (!finalized) return;
              const timeoutPayload = {
                callId: result.call.id,
                conversationId: validated.conversationId,
                call: finalized.call,
                reason: "no_answer",
              };
              io.to(`user:${result.session.callerId}`).emit(
                SOCKET_EVENTS.CALL_ENDED,
                timeoutPayload
              );
              io.to(`user:${result.session.receiverId}`).emit(
                SOCKET_EVENTS.CALL_ENDED,
                timeoutPayload
              );
              void sendCallEndedPushToUsers([result.session.receiverId], {
                callId: result.call.id,
                conversationId: validated.conversationId,
                reason: "missed",
              });
              void sendPushToUsers(
                [result.session.receiverId],
                {
                  title: "Missed call",
                  body: `Missed ${validated.callType} call from ${user.name}`,
                  data: {
                    type: "missed_call",
                    callId: result.call.id,
                    conversationId: validated.conversationId,
                    callType: validated.callType,
                  },
                  channelId: "calls_v2",
                  priority: "high",
                  ...(result.caller.avatarUrl
                    ? { imageUrl: result.caller.avatarUrl }
                    : {}),
                },
                { conversationId: validated.conversationId, excludeMuted: true, dedupeKey: `call:${result.call.id}:missed` }
              );
            })
            .catch(() => {});
        }, CALL_RING_TIMEOUT_MS);

        void sendPushToUsers(
          [result.session.receiverId],
          {
            title: `Incoming ${validated.callType} call`,
            body: `${user.name} is calling you on QMeet`,
            data: {
              type: "incoming_call",
              callId: result.call.id,
              conversationId: validated.conversationId,
              callType: validated.callType,
              callerId: user.id,
              callerName: user.name,
              callerUsername: user.username,
              callerAvatarUrl: result.caller.avatarUrl ?? null,
              sentAt: String(Date.now()),
            },
            channelId: "calls_v2",
            priority: "high",
            categoryId: "incoming_call",
            ...(result.caller.avatarUrl
              ? { imageUrl: result.caller.avatarUrl }
              : {}),
            ttl: 45,
          },
          {
            conversationId: validated.conversationId,
            excludeMuted: true,
            dedupeKey: `call:${result.call.id}:incoming`,
            androidDataOnly: true,
          }
        );

        if (result.recipientOnline) {
          io.to(`user:${result.session.receiverId}`).emit(
            SOCKET_EVENTS.CALL_INCOMING,
            {
              call: result.call,
              caller: result.caller,
            }
          );
        }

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
    SOCKET_EVENTS.CALL_RINGING,
    (payload: { callId?: string }, ack) => {
      try {
        const validated = callIdPayloadSchema.parse(payload);
        const delivered = markCallDeliveredToRecipient(
          validated.callId,
          user.id,
          socket.id
        );
        if (!delivered) {
          replyAck(ack, { ok: false, error: "Call not found or already ended" });
          return;
        }
        if (delivered.newlyDelivered) {
          io.to(`user:${delivered.session.callerId}`).emit(
            SOCKET_EVENTS.CALL_RINGING,
            {
              callId: delivered.session.id,
              conversationId: delivered.session.conversationId,
            }
          );
        }
        replyAck(ack, { ok: true });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error ? error.message : "Failed to mark ringing",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.CALL_ACCEPT,
    async (payload: { callId?: string }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const {
          session,
          call,
          roomName,
          callerToken,
          receiverToken,
          livekitUrl,
        } = await acceptCall(callId, user.id, socket.id);

        io.to(`user:${session.callerId}`).emit(SOCKET_EVENTS.CALL_ACCEPTED, {
          callId,
          conversationId: session.conversationId,
          call,
          acceptedBy: user.id,
          roomName,
          token: callerToken,
          livekitUrl,
        });

        void sendCallEndedPushToUsers([session.receiverId], {
          callId,
          conversationId: session.conversationId,
          reason: "accepted",
        });

        replyAck(ack, {
          ok: true,
          data: {
            call,
            roomName,
            token: receiverToken,
            livekitUrl,
          },
        });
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
        void sendCallEndedPushToUsers([result.session.receiverId], {
          callId,
          conversationId: result.session.conversationId,
          reason: "rejected",
        });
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
        void sendCallEndedPushToUsers([result.session.receiverId], {
          callId,
          conversationId: result.session.conversationId,
          reason: "cancelled",
        });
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
        void sendCallEndedPushToUsers(
          [result.session.receiverId, result.session.callerId],
          {
            callId,
            conversationId: result.session.conversationId,
            reason: nextStatus,
          }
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
    SOCKET_EVENTS.CALL_CONNECTED,
    async (payload: { callId?: string }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const call = await markCallConnected(callId, user.id);
        replyAck(ack, { ok: true, data: call });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to record call connection",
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

  socket.on(
    SOCKET_EVENTS.CALL_ICE_RESTART,
    (payload: { callId?: string }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const session = assertCallParticipant(callId, user.id);
        const peerId =
          session.callerId === user.id ? session.receiverId : session.callerId;

        io.to(`user:${peerId}`).emit(SOCKET_EVENTS.CALL_ICE_RESTART, {
          callId,
          fromUserId: user.id,
        });
        replyAck(ack, { ok: true });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to request ICE restart",
        });
      }
    }
  );

  // ==========================
  // Group Call Signaling
  // ==========================

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_START,
    async (
      payload: { conversationId?: string; callType?: "audio" | "video" },
      ack
    ) => {
      try {
        const validated = groupCallStartSchema.parse(payload);
        const result = await startGroupCall({
          conversationId: validated.conversationId,
          callerId: user.id,
          callerSocketId: socket.id,
          callType: validated.callType,
        });

        for (const memberId of result.memberIds) {
          if (memberId === user.id) continue;
          io.to(`user:${memberId}`).emit(SOCKET_EVENTS.GROUP_CALL_INCOMING, {
            call: result.call,
            summary: result.summary,
            caller: result.caller,
          });
        }

        io.to(`conversation:${validated.conversationId}`).emit(
          SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_UPDATE,
          {
            callId: result.session.id,
            conversationId: validated.conversationId,
            summary: result.summary,
          }
        );

        replyAck(ack, {
          ok: true,
          data: {
            call: result.call,
            summary: result.summary,
            token: result.token,
            livekitUrl: result.livekitUrl,
            roomName: result.roomName,
          },
        });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to start group call",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_JOIN,
    async (
      payload: { callId?: string; conversationId?: string },
      ack
    ) => {
      try {
        const validated = groupCallJoinSchema.parse(payload);
        const result = await joinGroupCall({
          callId: validated.callId,
          conversationId: validated.conversationId,
          userId: user.id,
          socketId: socket.id,
        });

        if (!result.alreadyInCall) {
          for (const participant of result.session.participants.values()) {
            if (participant.userId === user.id) continue;
            io.to(participant.socketId).emit(
              SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_JOINED,
              {
                callId: result.session.id,
                conversationId: result.session.conversationId,
                participant: result.joinedParticipant,
                summary: result.summary,
              }
            );
          }
        }

        io.to(`conversation:${result.session.conversationId}`).emit(
          SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_UPDATE,
          {
            callId: result.session.id,
            conversationId: result.session.conversationId,
            summary: result.summary,
          }
        );

        replyAck(ack, {
          ok: true,
          data: {
            summary: result.summary,
            existingParticipants: result.existingParticipants,
            self: result.joinedParticipant,
            token: result.token,
            livekitUrl: result.livekitUrl,
            roomName: result.roomName,
          },
        });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to join group call",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_LEAVE,
    async (payload: { callId?: string }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const result = await leaveGroupCall(callId, user.id);
        if (!result) {
          replyAck(ack, { ok: false, error: "Group call not found" });
          return;
        }

        io.to(`conversation:${result.conversationId}`).emit(
          SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_LEFT,
          {
            callId,
            conversationId: result.conversationId,
            userId: user.id,
            participants: result.remainingParticipants,
            summary: result.summary,
          }
        );

        io.to(`conversation:${result.conversationId}`).emit(
          SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_UPDATE,
          {
            callId,
            conversationId: result.conversationId,
            summary: result.summary,
          }
        );

        if (result.endedCall) {
          io.to(`conversation:${result.conversationId}`).emit(
            SOCKET_EVENTS.GROUP_CALL_END,
            {
              callId,
              conversationId: result.conversationId,
              call: result.endedCall,
              endedBy: user.id,
            }
          );
        }

        replyAck(ack, { ok: true, data: result });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to leave group call",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_OFFER,
    (payload: { callId?: string; targetUserId?: string; sdp?: unknown }, ack) => {
      try {
        const validated = groupCallRelaySdpSchema.parse(payload);
        const { targetParticipant } = assertGroupCallRelayTargets(
          validated.callId,
          user.id,
          validated.targetUserId
        );

        io.to(targetParticipant.socketId).emit(SOCKET_EVENTS.GROUP_CALL_OFFER, {
          callId: validated.callId,
          fromUserId: user.id,
          sdp: validated.sdp,
        });
        replyAck(ack, { ok: true });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to relay group call offer",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_ANSWER,
    (payload: { callId?: string; targetUserId?: string; sdp?: unknown }, ack) => {
      try {
        const validated = groupCallRelaySdpSchema.parse(payload);
        const { targetParticipant } = assertGroupCallRelayTargets(
          validated.callId,
          user.id,
          validated.targetUserId
        );

        io.to(targetParticipant.socketId).emit(SOCKET_EVENTS.GROUP_CALL_ANSWER, {
          callId: validated.callId,
          fromUserId: user.id,
          sdp: validated.sdp,
        });
        replyAck(ack, { ok: true });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to relay group call answer",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_ICE_CANDIDATE,
    (
      payload: {
        callId?: string;
        targetUserId?: string;
        candidate?: unknown;
      },
      ack
    ) => {
      try {
        const validated = groupCallRelayIceSchema.parse(payload);
        const { targetParticipant } = assertGroupCallRelayTargets(
          validated.callId,
          user.id,
          validated.targetUserId
        );

        io.to(targetParticipant.socketId).emit(
          SOCKET_EVENTS.GROUP_CALL_ICE_CANDIDATE,
          {
            callId: validated.callId,
            fromUserId: user.id,
            candidate: validated.candidate,
          }
        );
        replyAck(ack, { ok: true });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to relay group call ICE candidate",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_MUTE,
    (payload: { callId?: string; isMuted?: boolean }, ack) => {
      try {
        const validated = groupCallMuteSchema.parse(payload);
        const { session, participant } = updateGroupCallMute(
          validated.callId,
          user.id,
          validated.isMuted
        );

        for (const p of session.participants.values()) {
          if (p.userId === user.id) continue;
          io.to(p.socketId).emit(SOCKET_EVENTS.GROUP_CALL_MUTE, {
            callId: session.id,
            userId: user.id,
            isMuted: validated.isMuted,
            participant,
          });
        }
        replyAck(ack, { ok: true, data: participant });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to update mute state",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_CAMERA,
    (payload: { callId?: string; isCameraOff?: boolean }, ack) => {
      try {
        const validated = groupCallCameraSchema.parse(payload);
        const { session, participant } = updateGroupCallCamera(
          validated.callId,
          user.id,
          validated.isCameraOff
        );

        for (const p of session.participants.values()) {
          if (p.userId === user.id) continue;
          io.to(p.socketId).emit(SOCKET_EVENTS.GROUP_CALL_CAMERA, {
            callId: session.id,
            userId: user.id,
            isCameraOff: validated.isCameraOff,
            participant,
          });
        }
        replyAck(ack, { ok: true, data: participant });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to update camera state",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_UPDATE,
    (
      payload: {
        callId?: string;
        connectionStatus?:
          | "connecting"
          | "connected"
          | "reconnecting"
          | "disconnected";
        isSpeaking?: boolean;
      },
      ack
    ) => {
      try {
        const validated = groupCallParticipantUpdateSchema.parse(payload);
        const { session, participant } = updateGroupCallParticipantStatus(
          validated.callId,
          user.id,
          {
            connectionStatus: validated.connectionStatus,
            isSpeaking: validated.isSpeaking,
          }
        );

        for (const p of session.participants.values()) {
          if (p.userId === user.id) continue;
          io.to(p.socketId).emit(SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_UPDATE, {
            callId: session.id,
            conversationId: session.conversationId,
            participant,
            summary: toGroupCallSummary(session),
          });
        }
        replyAck(ack, { ok: true, data: participant });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to update participant state",
        });
      }
    }
  );

  socket.on(
    SOCKET_EVENTS.GROUP_CALL_END,
    async (payload: { callId?: string }, ack) => {
      try {
        const { callId } = callIdPayloadSchema.parse(payload);
        const result = await finalizeGroupCall(callId, user.id, "completed");
        if (!result) {
          replyAck(ack, { ok: false, error: "Group call not found" });
          return;
        }

        io.to(`conversation:${result.conversationId}`).emit(
          SOCKET_EVENTS.GROUP_CALL_END,
          {
            callId,
            conversationId: result.conversationId,
            call: result.call,
            endedBy: user.id,
          }
        );

        io.to(`conversation:${result.conversationId}`).emit(
          SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_UPDATE,
          {
            callId,
            conversationId: result.conversationId,
            summary: null,
          }
        );

        replyAck(ack, { ok: true, data: result.call });
      } catch (error) {
        replyAck(ack, {
          ok: false,
          error:
            error instanceof Error
              ? error.message
              : "Failed to end group call",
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

      const activeGroupCall = getActiveGroupCallForUser(user.id);
      if (activeGroupCall) {
        const selfParticipant = activeGroupCall.participants.get(user.id);
        if (selfParticipant) {
          selfParticipant.connectionStatus = "reconnecting";

          for (const p of activeGroupCall.participants.values()) {
            if (p.userId === user.id) continue;
            io.to(p.socketId).emit(
              SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_UPDATE,
              {
                callId: activeGroupCall.id,
                conversationId: activeGroupCall.conversationId,
                participant: {
                  userId: selfParticipant.userId,
                  name: selfParticipant.name,
                  username: selfParticipant.username,
                  avatarUrl: selfParticipant.avatarUrl,
                  isMuted: selfParticipant.isMuted,
                  isCameraOff: selfParticipant.isCameraOff,
                  isSpeaking: false,
                  connectionStatus: "reconnecting",
                  joinedAt: selfParticipant.joinedAt,
                },
                summary: toGroupCallSummary(activeGroupCall),
              }
            );
          }

          selfParticipant.disconnectTimer = setTimeout(() => {
            void leaveGroupCall(activeGroupCall.id, user.id)
              .then((left) => {
                if (!left) return;
                io.to(`conversation:${left.conversationId}`).emit(
                  SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_LEFT,
                  {
                    callId: activeGroupCall.id,
                    conversationId: left.conversationId,
                    userId: user.id,
                    participants: left.remainingParticipants,
                    summary: left.summary,
                  }
                );
                io.to(`conversation:${left.conversationId}`).emit(
                  SOCKET_EVENTS.GROUP_CALL_PARTICIPANT_UPDATE,
                  {
                    callId: activeGroupCall.id,
                    conversationId: left.conversationId,
                    summary: left.summary,
                  }
                );
                if (left.endedCall) {
                  io.to(`conversation:${left.conversationId}`).emit(
                    SOCKET_EVENTS.GROUP_CALL_END,
                    {
                      callId: activeGroupCall.id,
                      conversationId: left.conversationId,
                      call: left.endedCall,
                      endedBy: user.id,
                    }
                  );
                }
              })
              .catch(() => {});
          }, 15000);
        }
      }

      const lastSeen = await updateLastSeen(user.id);
      const audienceUserIds = await getPresenceAudienceUserIds(user.id);

      for (const recipientUserId of audienceUserIds) {
        io.to(`user:${recipientUserId}`).emit(SOCKET_EVENTS.USER_OFFLINE, {
          userId: user.id,
          lastSeen: lastSeen.toISOString(),
        });
      }
    } catch (error) {
      console.error("Error handling socket disconnect:", error);
    }
  });

  try {
    const activeConversationIds = await getUserActiveConversationIds(user.id);
    for (const conversationId of activeConversationIds) {
      socket.join(`conversation:${conversationId}`);
    }

    await markPendingMessagesDelivered(user.id);

    const pendingIncomingCall = await getPendingIncomingCallForUser(user.id);
    if (pendingIncomingCall) {
      socket.emit(SOCKET_EVENTS.CALL_INCOMING, {
        call: pendingIncomingCall.call,
        caller: pendingIncomingCall.caller,
      });
    }

    if (becameOnline) {
      const audienceUserIds = await getPresenceAudienceUserIds(user.id);
      for (const recipientUserId of audienceUserIds) {
        io.to(`user:${recipientUserId}`).emit(SOCKET_EVENTS.USER_ONLINE, {
          userId: user.id,
        });
      }
    }
  } catch (error) {
    console.error("Error initializing socket rooms:", error);
  }
}
