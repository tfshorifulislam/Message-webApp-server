import { z } from "zod";

export const followUserIdParamSchema = z.object({
  userId: z.string().uuid("Invalid user ID"),
});

export const listFollowsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(20).optional().default(20),
});
