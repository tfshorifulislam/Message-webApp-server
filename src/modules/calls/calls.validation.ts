import { z } from "zod";

export const conversationCallsParamSchema = z.object({
  conversationId: z.string().uuid("Invalid conversation ID"),
});

export const listCallsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(10).optional().default(10),
});

export const callInitiateSchema = z.object({
  conversationId: z.string().uuid("Invalid conversation ID"),
  callType: z.enum(["audio", "video"]),
});

export const callIdPayloadSchema = z.object({
  callId: z.string().uuid("Invalid call ID"),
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
