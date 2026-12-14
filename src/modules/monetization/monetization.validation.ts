import { z } from "zod";

export const monetizationRequestIdParamSchema = z.object({
  requestId: z.string().uuid("Invalid request ID"),
});

export const reviewMonetizationRequestSchema = z.object({
  status: z.enum(["approved", "rejected"]),
});

