import { z } from "zod";

export const statusIdParamSchema = z.object({
  statusId: z.string().uuid("Invalid status ID"),
});

export const MAX_TEXT_STATUS_LENGTH = 500;

export const createTextStatusSchema = z.object({
  textContent: z
    .string()
    .max(MAX_TEXT_STATUS_LENGTH, "Text Status cannot exceed 500 characters")
    .refine((val) => val.trim().length >= 1, "Status text cannot be empty")
    .transform((val) => val.trim()),
  backgroundColor: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{3,8}$/, "Invalid background color hex")
    .optional(),
  musicTrackId: z.string().uuid("Invalid music track ID").optional(),
  musicStartSeconds: z.coerce.number().int().min(0).optional(),
  musicEndSeconds: z.coerce.number().int().min(1).optional(),
});

export const uploadImageStatusQuerySchema = z.object({
  caption: z
    .string()
    .trim()
    .max(700, "Caption cannot exceed 700 characters")
    .optional(),
  fileName: z.string().trim().min(1).max(255).optional().default("status"),
  musicTrackId: z.string().uuid("Invalid music track ID").optional(),
  musicStartSeconds: z.coerce.number().int().min(0).optional(),
  musicEndSeconds: z.coerce.number().int().min(1).optional(),
});

export const listStatusesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  userId: z.string().uuid("Invalid user ID").optional(),
  excludeMine: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .optional()
    .transform((val) => val === true || val === "true"),
});

export const shareStatusSchema = z.object({
  conversationIds: z
    .array(z.string().uuid("Invalid conversation ID"))
    .min(1, "Select at least one conversation")
    .max(10, "Cannot share to more than 10 conversations at once"),
});

export const toggleStatusReactionSchema = z.object({
  reacted: z.boolean().optional(),
});
