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
