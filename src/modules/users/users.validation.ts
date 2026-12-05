import { z } from "zod";

export const updateProfileSchema = z
  .object({
    name: z.string().trim().min(1, "Name cannot be empty").max(120).optional(),
    username: z
      .string()
      .trim()
      .transform((val) => val.replace(/^@+/, "").toLowerCase())
      .refine((val) => /^[a-z0-9_]{3,30}$/.test(val), {
        message: "Username must be 3-30 characters (letters, numbers, underscores)",
      })
      .optional(),
    bio: z.string().trim().max(300).optional(),
    avatarUrl: z.string().url("Invalid avatar URL").nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided for update",
  });

export const searchUsersQuerySchema = z.object({
  q: z.string().trim().max(100).optional().default(""),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});

export const usernameParamSchema = z.object({
  username: z
    .string()
    .trim()
    .transform((val) => val.replace(/^@+/, "").toLowerCase())
    .refine((val) => val.length >= 1 && val.length <= 50, {
      message: "Invalid username",
    }),
});

export const userIdParamSchema = z.object({
  userId: z.string().uuid("Invalid user id"),
});
