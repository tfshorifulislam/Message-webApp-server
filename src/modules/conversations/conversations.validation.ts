import { z } from "zod";

export const createConversationSchema = z
  .object({
    participantId: z.string().uuid("Invalid participant ID").optional(),
    username: z
      .string()
      .trim()
      .transform((val) => val.replace(/^@+/, "").toLowerCase())
      .optional(),
  })
  .refine((data) => Boolean(data.participantId || data.username), {
    message: "Either participantId or username is required",
  });

export const listConversationsQuerySchema = z.object({
  search: z.string().trim().max(100).optional().default(""),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});

export const conversationIdParamSchema = z.object({
  conversationId: z.string().uuid("Invalid conversation ID"),
});

export const pinConversationSchema = z.object({
  pinned: z.boolean(),
});
