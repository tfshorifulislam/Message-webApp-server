import { z } from "zod";

export const monetizationRequestIdParamSchema = z.object({
  requestId: z.string().uuid("Invalid request ID"),
});

export const reviewMonetizationRequestSchema = z.object({
  status: z.enum(["approved", "rejected"]),
});

/**
 * Foreground activity tracking. Schemas are strict: clients may only
 * identify the server-issued session and a monotonic sequence number.
 * Durations, timestamps and dates are never accepted from the client —
 * the server measures elapsed time itself — so any extra field (e.g. a
 * claimed `durationSeconds`) is rejected rather than trusted.
 */
export const startActivitySessionSchema = z.object({}).strict();

export const activityHeartbeatSchema = z
  .object({
    sessionId: z.string().uuid("Invalid activity session ID"),
    sequence: z.number().int().positive("Sequence must be a positive integer"),
    interactive: z.boolean().optional(),
  })
  .strict();

export const endActivitySessionSchema = z
  .object({
    sessionId: z.string().uuid("Invalid activity session ID"),
    sequence: z.number().int().positive("Sequence must be a positive integer").optional(),
    interactive: z.boolean().optional(),
  })
  .strict();
