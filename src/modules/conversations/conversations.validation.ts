import { z } from "zod";

const privateConversationSchema = z
  .object({
    type: z.literal("private").optional(),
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

const groupConversationSchema = z.object({
  type: z.literal("group"),
  name: z
    .string()
    .trim()
    .min(1, "Group name is required")
    .max(120, "Group name must be at most 120 characters"),
  description: z
    .string()
    .trim()
    .max(500, "Description must be at most 500 characters")
    .optional()
    .default(""),
  avatarUrl: z.string().url("Invalid avatar URL").nullable().optional(),
  memberIds: z
    .array(z.string().uuid("Invalid member ID"))
    .min(1, "Select at least one member")
    .max(100, "Too many members"),
});

export const createConversationSchema = z.union([
  groupConversationSchema,
  privateConversationSchema,
]);

export const updateGroupSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, "Group name cannot be empty")
      .max(120, "Group name must be at most 120 characters")
      .optional(),
    description: z
      .string()
      .trim()
      .max(500, "Description must be at most 500 characters")
      .optional(),
    avatarUrl: z.string().url("Invalid avatar URL").nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided for update",
  });

export const listConversationsQuerySchema = z.object({
  search: z.string().trim().max(100).optional().default(""),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .default(10)
    .transform((val) => Math.min(val, 10)),
});

export const conversationIdParamSchema = z.object({
  conversationId: z.string().uuid("Invalid conversation ID"),
});

export const participantUserIdParamSchema = z.object({
  conversationId: z.string().uuid("Invalid conversation ID"),
  userId: z.string().uuid("Invalid user ID"),
});

export const addParticipantsSchema = z.object({
  memberIds: z
    .array(z.string().uuid("Invalid user ID"))
    .min(1, "At least one member ID is required")
    .max(50, "Too many members"),
});

export const updateParticipantRoleSchema = z.object({
  role: z.enum(["admin", "member"]),
});

export const pinConversationSchema = z.object({
  pinned: z.boolean(),
});

export const muteConversationSchema = z.object({
  muted: z.boolean(),
});


export const archiveConversationSchema = z.object({
  archived: z.boolean(),
});

// Custom durations are supported: any whole-second TTL between the
// 30-second minimum and 365 days (null = off). Preset choices in the UI
// (30s, 1m, 5m, 10m, 30m, 1h, 6h, 12h, 24h, 7d, 30d) are a subset.
export const MIN_DISAPPEARING_TTL_SECONDS = 30;
export const MAX_DISAPPEARING_TTL_SECONDS = 31_536_000;

export const disappearingConversationSchema = z.object({
  ttlSeconds: z
    .number()
    .int()
    .min(MIN_DISAPPEARING_TTL_SECONDS)
    .max(MAX_DISAPPEARING_TTL_SECONDS)
    .nullable(),
});
