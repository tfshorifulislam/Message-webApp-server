import { z } from "zod";

function isValidStatusMediaUrl(url: string): boolean {
  if (!url) return false;
  if (url.includes("backblazeb2.com")) return true;
  return false;
}

export const statusIdParamSchema = z.object({
  statusId: z.string().uuid("Invalid status ID"),
});

export const MAX_TEXT_STATUS_LENGTH = 350;
export const MAX_STATUS_CAPTION_LENGTH = 700;

export const editStatusCaptionSchema = z
  .object({
    caption: z
      .string()
      .trim()
      .max(MAX_STATUS_CAPTION_LENGTH, "Caption cannot exceed 700 characters")
      .nullable()
      .optional(),
    textContent: z
      .string()
      .trim()
      .max(MAX_STATUS_CAPTION_LENGTH, "Caption cannot exceed 700 characters")
      .nullable()
      .optional(),
  })
  .refine(
    (val) => val.caption !== undefined || val.textContent !== undefined,
    "Caption is required"
  );

export const createTextStatusSchema = z.object({
  textContent: z
    .string()
    .max(MAX_TEXT_STATUS_LENGTH, "Text Status cannot exceed 350 characters")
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
    .min(1, "Caption is required for image posts")
    .max(MAX_STATUS_CAPTION_LENGTH, "Caption cannot exceed 700 characters"),
  fileName: z.string().trim().min(1).max(255).optional().default("status"),
  musicTrackId: z.string().uuid("Invalid music track ID").optional(),
  musicStartSeconds: z.coerce.number().int().min(0).optional(),
  musicEndSeconds: z.coerce.number().int().min(1).optional(),
});

export const listStatusesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .default(10)
    .transform((val) => Math.min(val, 10)),
  userId: z.string().uuid("Invalid user ID").optional(),
  // Optional media-type filter (Reels requests video-only posts).
  type: z.enum(["text", "image", "video", "audio"]).optional(),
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

export const listStatusReactionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(10).optional().default(10),
});

export const MAX_STATUS_VIDEO_BYTES = 15 * 1024 * 1024;
export const MAX_STATUS_VIDEO_DURATION_SECONDS = 30;

export const authorizeVideoStatusSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(120),
  byteSize: z.coerce
    .number()
    .int()
    .min(1, "Video file cannot be empty")
    .max(MAX_STATUS_VIDEO_BYTES, "Optimized video exceeds maximum size of 15 MB"),
  durationSeconds: z.coerce
    .number()
    .positive("Video duration must be greater than 0")
    .max(
      MAX_STATUS_VIDEO_DURATION_SECONDS,
      "Video duration cannot exceed 30 seconds"
    ),
});

export const createVideoStatusSchema = z.object({
  uploadToken: z.string().min(10, "Missing video upload authorization token"),
  publicId: z.string().trim().min(1).max(300),
  secureUrl: z
    .string()
    .url("Invalid video URL")
    .refine(
      isValidStatusMediaUrl,
      "Video URL must be a valid Cloudinary or Backblaze B2 HTTPS URL"
    ),
  bytes: z.coerce
    .number()
    .int()
    .min(1, "Video file cannot be empty")
    .max(MAX_STATUS_VIDEO_BYTES, "Optimized video exceeds maximum size of 15 MB"),
  durationSeconds: z.coerce
    .number()
    .positive("Video duration must be greater than 0")
    .max(
      MAX_STATUS_VIDEO_DURATION_SECONDS,
      "Video duration cannot exceed 30 seconds"
    ),
  width: z.coerce.number().int().min(1).max(10000),
  height: z.coerce.number().int().min(1).max(10000),
  mimeType: z.string().trim().min(1).max(120),
  caption: z
    .string()
    .trim()
    .min(1, "Caption is required for video posts")
    .max(MAX_STATUS_CAPTION_LENGTH, "Caption cannot exceed 700 characters"),
  musicTrackId: z.string().uuid("Invalid music track ID").optional(),
  musicStartSeconds: z.coerce.number().int().min(0).optional(),
  musicEndSeconds: z.coerce.number().int().min(1).optional(),
});

export const MAX_STATUS_AUDIO_BYTES = 3 * 1024 * 1024;
export const MAX_STATUS_AUDIO_DURATION_SECONDS = 180;

export const authorizeAudioStatusSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(120),
  byteSize: z.coerce
    .number()
    .int()
    .min(1, "Audio file cannot be empty")
    .max(MAX_STATUS_AUDIO_BYTES, "Audio file exceeds maximum size of 3 MB"),
  durationSeconds: z.coerce
    .number()
    .positive("Audio duration must be greater than 0")
    .max(
      MAX_STATUS_AUDIO_DURATION_SECONDS,
      "Audio duration cannot exceed 3 minutes"
    ),
});

export const createAudioStatusSchema = z.object({
  uploadToken: z.string().min(10, "Missing audio upload authorization token"),
  publicId: z.string().trim().min(1).max(300),
  secureUrl: z
    .string()
    .url("Invalid audio URL")
    .refine(
      isValidStatusMediaUrl,
      "Audio URL must be a valid Cloudinary or Backblaze B2 HTTPS URL"
    ),
  bytes: z.coerce
    .number()
    .int()
    .min(1, "Audio file cannot be empty")
    .max(MAX_STATUS_AUDIO_BYTES, "Audio file exceeds maximum size of 3 MB"),
  durationSeconds: z.coerce
    .number()
    .positive("Audio duration must be greater than 0")
    .max(
      MAX_STATUS_AUDIO_DURATION_SECONDS,
      "Audio duration cannot exceed 3 minutes"
    ),
  mimeType: z.string().trim().min(1).max(120),
  fileName: z.string().trim().min(1).max(255).optional(),
  caption: z
    .string()
    .trim()
    .min(1, "Caption is required for audio posts")
    .max(MAX_STATUS_CAPTION_LENGTH, "Caption cannot exceed 700 characters"),
  waveform: z
    .array(z.coerce.number().min(0).max(1))
    .min(4)
    .max(64)
    .optional(),
});

export const batchRecordStatusViewsSchema = z.object({
  postIds: z
    .array(z.string().uuid("Invalid status ID"))
    .min(1, "At least one postId is required")
    .max(80, "Cannot record more than 80 post views at once"),
});
