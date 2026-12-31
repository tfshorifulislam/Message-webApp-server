import { z } from "zod";
import { isValidB2MediaUrl } from "../../services/b2";
import {
  MAX_STATUS_AUDIO_BYTES,
  MAX_STATUS_AUDIO_DURATION_MINUTES,
  MAX_STATUS_AUDIO_DURATION_SECONDS,
  MAX_STATUS_AUDIO_MB,
  MAX_STATUS_CAPTION_LENGTH,
  MAX_STATUS_VIDEO_BYTES,
  MAX_STATUS_VIDEO_DURATION_SECONDS,
  MAX_STATUS_VIDEO_MB,
  MAX_STATUS_VIDEO_PREVIEW_BYTES,
  MAX_TEXT_STATUS_LENGTH,
} from "./statuses.limits";

export {
  MAX_STATUS_AUDIO_BYTES,
  MAX_STATUS_AUDIO_DURATION_SECONDS,
  MAX_STATUS_CAPTION_LENGTH,
  MAX_STATUS_VIDEO_BYTES,
  MAX_STATUS_VIDEO_DURATION_SECONDS,
  MAX_STATUS_VIDEO_PREVIEW_BYTES,
  MAX_TEXT_STATUS_LENGTH,
};

function isValidStatusMediaUrl(url: string): boolean {
  return isValidB2MediaUrl(url);
}

export const statusIdParamSchema = z.object({
  statusId: z.string().uuid("Invalid status ID"),
});

export const editStatusCaptionSchema = z
  .object({
    caption: z
      .string()
      .trim()
      .max(MAX_STATUS_CAPTION_LENGTH, `Caption cannot exceed ${MAX_STATUS_CAPTION_LENGTH} characters`)
      .nullable()
      .optional(),
    textContent: z
      .string()
      .trim()
      .max(MAX_STATUS_CAPTION_LENGTH, `Caption cannot exceed ${MAX_STATUS_CAPTION_LENGTH} characters`)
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
    .trim()
    .min(1, "Status text cannot be empty")
    .max(MAX_TEXT_STATUS_LENGTH, `Text Status cannot exceed ${MAX_TEXT_STATUS_LENGTH} characters`),
  backgroundColor: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{3,8}$/, "Invalid background color hex")
    .optional(),
  spaceId: z.string().uuid("Invalid space ID").nullable().optional(),
});

export const uploadImageStatusQuerySchema = z.object({
  caption: z
    .string()
    .trim()
    .max(MAX_STATUS_CAPTION_LENGTH, `Caption cannot exceed ${MAX_STATUS_CAPTION_LENGTH} characters`)
    .optional(),
  fileName: z.string().trim().min(1).max(255).optional().default("status"),
  spaceId: z.string().uuid("Invalid space ID").nullable().optional(),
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
  type: z.enum(["text", "image", "video", "audio", "poll"]).optional(),
  excludeMine: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .optional()
    .transform((val) => val === true || val === "true"),
});

export const listMyStatusesQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .default(20)
    .transform((val) => Math.min(val, 50)),
});

export const listRepostsQuerySchema = listMyStatusesQuerySchema.extend({
  userId: z.string().uuid("Invalid user ID").optional(),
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

export const authorizeVideoStatusSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(120),
  byteSize: z.coerce
    .number()
    .int()
    .min(1, "Video file cannot be empty")
    .max(
      MAX_STATUS_VIDEO_BYTES,
      `Optimized video exceeds maximum size of ${MAX_STATUS_VIDEO_MB} MB`
    ),
  durationSeconds: z.coerce
    .number()
    .positive("Video duration must be greater than 0")
    .max(
      MAX_STATUS_VIDEO_DURATION_SECONDS,
      `Video duration cannot exceed ${MAX_STATUS_VIDEO_DURATION_SECONDS} seconds`
    ),
  previewByteSize: z.coerce
    .number()
    .int()
    .min(1, "Preview image cannot be empty")
    .max(
      MAX_STATUS_VIDEO_PREVIEW_BYTES,
      `Video preview exceeds maximum size of ${Math.round(MAX_STATUS_VIDEO_PREVIEW_BYTES / 1024)} KB`
    )
    .optional(),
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
    .max(
      MAX_STATUS_VIDEO_BYTES,
      `Optimized video exceeds maximum size of ${MAX_STATUS_VIDEO_MB} MB`
    ),
  durationSeconds: z.coerce
    .number()
    .positive("Video duration must be greater than 0")
    .max(
      MAX_STATUS_VIDEO_DURATION_SECONDS,
      `Video duration cannot exceed ${MAX_STATUS_VIDEO_DURATION_SECONDS} seconds`
    ),
  width: z.coerce.number().int().min(1).max(10000),
  height: z.coerce.number().int().min(1).max(10000),
  mimeType: z.string().trim().min(1).max(120),
  caption: z
    .string()
    .trim()
    .max(MAX_STATUS_CAPTION_LENGTH, `Caption cannot exceed ${MAX_STATUS_CAPTION_LENGTH} characters`)
    .nullable()
    .optional(),
  previewPublicId: z.string().trim().min(1).max(300).optional(),
  previewUploadToken: z.string().min(10).optional(),
  spaceId: z.string().uuid("Invalid space ID").nullable().optional(),
});

export const authorizeAudioStatusSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(120),
  byteSize: z.coerce
    .number()
    .int()
    .min(1, "Audio file cannot be empty")
    .max(
      MAX_STATUS_AUDIO_BYTES,
      `Audio file exceeds maximum size of ${MAX_STATUS_AUDIO_MB} MB`
    ),
  durationSeconds: z.coerce
    .number()
    .positive("Audio duration must be greater than 0")
    .max(
      MAX_STATUS_AUDIO_DURATION_SECONDS,
      `Audio duration cannot exceed ${MAX_STATUS_AUDIO_DURATION_MINUTES} minutes`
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
    .max(
      MAX_STATUS_AUDIO_BYTES,
      `Audio file exceeds maximum size of ${MAX_STATUS_AUDIO_MB} MB`
    ),
  durationSeconds: z.coerce
    .number()
    .positive("Audio duration must be greater than 0")
    .max(
      MAX_STATUS_AUDIO_DURATION_SECONDS,
      `Audio duration cannot exceed ${MAX_STATUS_AUDIO_DURATION_MINUTES} minutes`
    ),
  mimeType: z.string().trim().min(1).max(120),
  fileName: z.string().trim().min(1).max(255).optional(),
  caption: z
    .string()
    .trim()
    .max(MAX_STATUS_CAPTION_LENGTH, `Caption cannot exceed ${MAX_STATUS_CAPTION_LENGTH} characters`)
    .nullable()
    .optional(),
  waveform: z
    .array(z.coerce.number().min(0).max(1))
    .min(4)
    .max(64)
    .optional(),
  spaceId: z.string().uuid("Invalid space ID").nullable().optional(),
});

export const repostStatusSchema = z
  .object({
    quoteText: z
      .string()
      .trim()
      .max(500, "Quote text cannot exceed 500 characters")
      .optional(),
  })
  .default({});

export const quoteRepostStatusSchema = z.object({
  quoteText: z
    .string()
    .trim()
    .min(1, "Quote text is required")
    .max(500, "Quote text cannot exceed 500 characters"),
});
