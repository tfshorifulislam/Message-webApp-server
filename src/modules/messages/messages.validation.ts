import { z } from "zod";

export const conversationMessagesParamSchema = z.object({
  conversationId: z.string().uuid("Invalid conversation ID"),
});

export const messageIdParamSchema = z.object({
  messageId: z.string().uuid("Invalid message ID"),
});

export const voiceIdParamSchema = z.object({
  voiceId: z.string().uuid("Invalid voice message ID"),
});

export const uploadVoiceQuerySchema = z.object({
  durationMs: z.coerce.number().int().min(0).max(600_000).optional().default(0),
  waveform: z.string().max(1000).optional(),
  replyToId: z.string().uuid("Invalid reply message ID").optional(),
});

export const listMessagesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(30),
});

export const sendMessageSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "Message content cannot be empty")
    .max(5000, "Message is too long"),
  messageType: z.enum(["text", "image", "file"]).optional().default("text"),
  replyToId: z.string().uuid("Invalid reply message ID").optional(),
});

export const editMessageSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "Message content cannot be empty")
    .max(5000, "Message is too long"),
});
