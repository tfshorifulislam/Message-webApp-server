import { z } from "zod";
import { MAX_DIRECT_ATTACHMENT_BYTES } from "./cloudinary.service";
import {
  isAllowedReactionEmoji,
  normalizeReactionEmoji,
} from "./messages.types";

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
  clientMessageId: z.string().uuid("Invalid client message ID").optional(),
});

export const uploadAttachmentQuerySchema = z.object({
  fileName: z.string().trim().min(1).max(255).optional().default("attachment"),
  replyToId: z.string().uuid("Invalid reply message ID").optional(),
  clientMessageId: z.string().uuid("Invalid client message ID").optional(),
});

export const authorizeDirectAttachmentSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(120),
  byteSize: z.coerce
    .number()
    .int()
    .min(1, "Attachment file cannot be empty")
    .max(MAX_DIRECT_ATTACHMENT_BYTES, "Attachment exceeds maximum size of 10 MB"),
});

export const finalizeDirectAttachmentSchema = z.object({
  uploadToken: z.string().min(10, "Missing attachment upload authorization token"),
  publicId: z.string().trim().min(1).max(300),
  secureUrl: z
    .string()
    .url("Invalid attachment URL")
    .refine(
      (url) => url.startsWith("https://res.cloudinary.com/"),
      "Attachment URL must be a valid Cloudinary HTTPS URL"
    ),
  bytes: z.coerce
    .number()
    .int()
    .min(1, "Attachment file cannot be empty")
    .max(MAX_DIRECT_ATTACHMENT_BYTES, "Attachment exceeds maximum size of 10 MB"),
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(120),
});

export const listMessagesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .default(15)
    .transform((val) => Math.min(val, 100)),
  /** Opaque keyset cursor (from a previous response's nextCursor) for older messages. */
  before: z.string().trim().min(1).max(500).optional(),
});

const encryptedEnvelopeSchema = z.object({
  recipientUserId: z.string().uuid("Invalid recipient user ID"),
  recipientDeviceId: z.number().int().min(1),
  type: z.number().int().min(1).max(10),
  body: z.string().min(1).max(65_536),
});

export const sendMessageSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "Message content cannot be empty")
    .max(5000, "Message is too long"),
  messageType: z.enum(["text", "image", "file"]).optional().default("text"),
  replyToId: z.string().uuid("Invalid reply message ID").optional(),
  isEncrypted: z.literal(true, {
    message: "End-to-end encryption is required",
  }),
  encryptionVersion: z.number().int().min(1).max(10).optional(),
  senderDeviceId: z.number().int().min(1),
  encryptedEnvelopes: z.array(encryptedEnvelopeSchema).min(1).max(200),
  attachmentToken: z.string().min(1).max(4000).optional(),
  /** Client-generated idempotency key for optimistic-send retries. */
  clientMessageId: z.string().uuid("Invalid client message ID").optional(),
});

export const editMessageSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "Message content cannot be empty")
    .max(5000, "Message is too long"),
  isEncrypted: z.literal(true, {
    message: "End-to-end encryption is required",
  }),
  encryptionVersion: z.number().int().min(1).max(10).optional(),
  senderDeviceId: z.number().int().min(1),
  encryptedEnvelopes: z.array(encryptedEnvelopeSchema).min(1).max(200),
  attachmentToken: z.string().min(1).max(4000).optional(),
});

export const reactionBodySchema = z.object({
  emoji: z
    .string()
    .trim()
    .min(1, "Emoji is required")
    .max(16, "Emoji is too long")
    .transform((val) => normalizeReactionEmoji(val))
    .refine((val) => isAllowedReactionEmoji(val), {
      message: "Unsupported reaction emoji. Allowed: ❤️ 😂 😮 😢 😡 👍 👎",
    }),
});

export const pinMessageBodySchema = z.object({   pinned: z.boolean(),});

export const forwardMessageBodySchema = z.object({
  conversationIds: z
    .array(z.string().uuid("Invalid conversation ID"))
    .min(1, "Select at least one conversation")
    .max(10, "You can forward to at most 10 conversations at once"),
});
