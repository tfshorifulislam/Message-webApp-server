import { z } from "zod";

export const spaceIdParamSchema = z.object({
  spaceId: z.string().uuid("Invalid space ID"),
});

export const userIdParamSchema = z.object({
  userId: z.string().uuid("Invalid user ID"),
});

export const listSpacesQuerySchema = z.object({
  q: z.string().trim().max(60).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .default(20)
    .transform((val) => Math.min(val, 50)),
});

export const createSpaceSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Space name must be at least 2 characters")
    .max(60, "Space name cannot exceed 60 characters")
    .refine(
      (val) => !/[\x00-\x1f\x7f]/.test(val),
      "Space name contains invalid characters"
    ),
  description: z
    .string()
    .trim()
    .max(300, "Description cannot exceed 300 characters")
    .optional()
    .default(""),
});

export const updateSpaceSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Space name must be at least 2 characters")
      .max(60, "Space name cannot exceed 60 characters")
      .refine(
        (val) => !/[\x00-\x1f\x7f]/.test(val),
        "Space name contains invalid characters"
      )
      .optional(),
    description: z
      .string()
      .trim()
      .max(300, "Description cannot exceed 300 characters")
      .optional(),
  })
  .refine(
    (data) => data.name !== undefined || data.description !== undefined,
    { message: "At least one field must be provided for update" }
  );

export const listSpacePostsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .default(10)
    .transform((val) => Math.min(val, 20)),
});
