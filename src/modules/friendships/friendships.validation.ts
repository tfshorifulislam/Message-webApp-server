import { z } from "zod";

export const sendFriendshipRequestSchema = z.object({
  recipientId: z.string().uuid("Invalid recipient user ID"),
});

export const friendshipRequestIdParamSchema = z.object({
  requestId: z.string().uuid("Invalid friendship request ID"),
});

export const friendshipUserIdParamSchema = z.object({
  userId: z.string().uuid("Invalid user ID"),
});

export const listFriendshipsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});
