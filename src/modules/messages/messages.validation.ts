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

export const attachmentIdParamSchema = z.object({
  attachmentId: z.string().uuid("Invalid attachment ID"),
});

export const uploadVoiceQuerySchema = z.object({
  durationMs: z.coerce.number().int().min(0).max(600_000).optional().default(0),
  waveform: z.string().max(1000).optional(),
  replyToId: z.string().uuid("Invalid reply message ID").optional(),
});

export const uploadAttachmentQuerySchema = z.object({
  fileName: z.string().trim().min(1).max(255).optional().default("attachment"),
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

export const reactionBodySchema = z.object({
  emoji: z
    .string()
    .trim()
    .min(1, "Emoji is required")
    .max(16, "Emoji is too long"),
});

export const pinMessageBodySchema = z.object({
  pinned: z.boolean(),
});

export const forwardMessageBodySchema = z.object({
  conversationIds: z
    .array(z.string().uuid("Invalid conversation ID"))
    .min(1, "Select at least one conversation")
    .max(10, "You can forward to at most 10 conversations at once"),
});
