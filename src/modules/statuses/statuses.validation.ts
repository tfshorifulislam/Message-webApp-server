import { z } from "zod";

export const statusIdParamSchema = z.object({
  statusId: z.string().uuid("Invalid status ID"),
});

export const createTextStatusSchema = z.object({
  textContent: z
    .string()
    .trim()
    .min(1, "Status text cannot be empty")
    .max(700, "Status text cannot exceed 700 characters"),
  backgroundColor: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{3,8}$/, "Invalid background color hex")
    .optional(),
});

export const uploadImageStatusQuerySchema = z.object({
  caption: z
    .string()
    .trim()
    .max(700, "Caption cannot exceed 700 characters")
    .optional(),
  fileName: z.string().trim().min(1).max(255).optional().default("status"),
});

export const listStatusesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(30),
  userId: z.string().uuid("Invalid user ID").optional(),
});
