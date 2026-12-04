import { z } from "zod";

export const conversationCallsParamSchema = z.object({
  conversationId: z.string().uuid("Invalid conversation ID"),
});

export const listCallsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});

export const callInitiateSchema = z.object({
  conversationId: z.string().uuid("Invalid conversation ID"),
  callType: z.enum(["audio", "video"]),
});

export const callIdPayloadSchema = z.object({
  callId: z.string().uuid("Invalid call ID"),
});

export const callSdpPayloadSchema = z.object({
  callId: z.string().uuid("Invalid call ID"),
  sdp: z.object({
    type: z.enum(["offer", "answer", "pranswer", "rollback"]),
    sdp: z.string().min(1).optional(),
  }),
});

export const callIceCandidatePayloadSchema = z.object({
  callId: z.string().uuid("Invalid call ID"),
  candidate: z.object({
    candidate: z.string(),
    sdpMid: z.string().nullable().optional(),
    sdpMLineIndex: z.number().int().nullable().optional(),
    usernameFragment: z.string().nullable().optional(),
  }),
});

export const groupCallStartSchema = z.object({
  conversationId: z.string().uuid("Invalid conversation ID"),
  callType: z.enum(["audio", "video"]),
});

export const groupCallJoinSchema = z
  .object({
    callId: z.string().uuid("Invalid call ID").optional(),
    conversationId: z.string().uuid("Invalid conversation ID").optional(),
  })
  .refine((data) => Boolean(data.callId || data.conversationId), {
    message: "Either callId or conversationId is required",
  });

export const groupCallRelaySdpSchema = z.object({
  callId: z.string().uuid("Invalid call ID"),
  targetUserId: z.string().uuid("Invalid target user ID"),
  sdp: z.object({
    type: z.enum(["offer", "answer", "pranswer", "rollback"]),
    sdp: z.string().min(1).optional(),
  }),
});

export const groupCallRelayIceSchema = z.object({
  callId: z.string().uuid("Invalid call ID"),
  targetUserId: z.string().uuid("Invalid target user ID"),
  candidate: z.object({
    candidate: z.string(),
    sdpMid: z.string().nullable().optional(),
    sdpMLineIndex: z.number().int().nullable().optional(),
    usernameFragment: z.string().nullable().optional(),
  }),
});

export const groupCallMuteSchema = z.object({
  callId: z.string().uuid("Invalid call ID"),
  isMuted: z.boolean(),
});

export const groupCallCameraSchema = z.object({
  callId: z.string().uuid("Invalid call ID"),
  isCameraOff: z.boolean(),
});

export const groupCallParticipantUpdateSchema = z.object({
  callId: z.string().uuid("Invalid call ID"),
  connectionStatus: z
    .enum(["connecting", "connected", "reconnecting", "disconnected"])
    .optional(),
  isSpeaking: z.boolean().optional(),
});
