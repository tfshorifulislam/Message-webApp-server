import { z } from "zod";
import {
  FULL_USERNAME_REGEX,
  USERNAME_PREFIX,
  USERNAME_SUFFIX_REGEX,
} from "../../utils/username";

export const updateProfileSchema = z
  .object({
    name: z.string().trim().min(1, "Name cannot be empty").max(120).optional(),
    username: z
      .string()
      .trim()
      .transform((val) => val.replace(/^@+/, "").toLowerCase())
      .refine((val) => !val.includes(".") || val.startsWith(USERNAME_PREFIX), {
        message: "Username must start with beesky.",
      })
      .transform((val) =>
        val.startsWith(USERNAME_PREFIX) ? val : `${USERNAME_PREFIX}${val}`
      )
      .refine(
        (val) =>
          FULL_USERNAME_REGEX.test(val) &&
          USERNAME_SUFFIX_REGEX.test(val.slice(USERNAME_PREFIX.length)),
        {
          message:
            "Username suffix must be 3-30 characters (letters, numbers, underscores)",
        }
      )
      .optional(),
    bio: z
      .string()
      .trim()
      .max(200, "Bio must be 200 characters or less")
      .optional(),
    avatarUrl: z.string().url("Invalid avatar URL").nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one field must be provided for update",
  });

export const searchUsersQuerySchema = z.object({
  q: z.string().trim().max(100).optional().default(""),
  limit: z.coerce.number().int().min(1).optional().default(10),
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

export const registerPushTokenSchema = z.object({
  token: z.string().trim().min(10).max(255),
  platform: z.enum(["android", "ios", "web"]).optional().default("android"),
});

export const unregisterPushTokenSchema = z.object({
  token: z.string().trim().min(10).max(255),
});


export const updateUserSettingsSchema = z
  .object({
    showLastSeen: z.boolean().optional(),
    showOnlineStatus: z.boolean().optional(),
    showReadReceipts: z.boolean().optional(),
    soundsEnabled: z.boolean().optional(),
    desktopNotifications: z.boolean().optional(),
    previewText: z.boolean().optional(),
    spaceOnboardingCompleted: z.boolean().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "At least one setting must be provided",
  });

export const reportUserSchema = z.object({
  reason: z.string().trim().min(2, "Reason is required").max(120),
  details: z.string().trim().max(1000).optional().default(""),
  conversationId: z.string().uuid("Invalid conversation ID").optional(),
});
