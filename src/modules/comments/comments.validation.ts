import { z } from "zod";
import { isValidB2MediaUrl } from "../../services/b2";

export const MAX_COMMENT_CONTENT_LENGTH = 300;
export const MAX_COMMENT_DEPTH = 10;
export const MAX_VOICE_COMMENT_BYTES = 1024 * 1024; // 1 MB
export const MAX_VOICE_COMMENT_DURATION_SECONDS = 30;

const trimmedContent = z
  .string()
  .transform((val) => val.trim())
  .pipe(
    z
      .string()
      .min(1, "Comment content cannot be empty")
      .max(
        MAX_COMMENT_CONTENT_LENGTH,
        `Comment cannot exceed ${MAX_COMMENT_CONTENT_LENGTH} characters`
      )
  );

export const postIdParamSchema = z.object({
  postId: z.string().uuid("Invalid post ID"),
});

export const postCommentParamsSchema = z.object({
  postId: z.string().uuid("Invalid post ID"),
  commentId: z.string().uuid("Invalid comment ID"),
});

export const createPostCommentSchema = z.object({
  content: trimmedContent,
  parentCommentId: z.string().uuid("Invalid parent comment ID").optional(),
});

export const updatePostCommentSchema = z.object({
  content: trimmedContent,
});

export const listPostCommentsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(10).optional().default(10),
});

export const authorizeVoiceCommentSchema = z.object({
  fileName: z.string().trim().min(1, "Missing audio file name").max(255),
  mimeType: z.string().trim().min(3, "Missing audio MIME type").max(120),
  byteSize: z
    .number()
    .int()
    .min(1, "Audio file cannot be empty")
    .max(
      MAX_VOICE_COMMENT_BYTES,
      "Voice comment audio exceeds maximum size of 1 MB"
    ),
  durationSeconds: z
    .number()
    .finite()
    .positive("Voice comment duration must be greater than 0")
    .max(
      MAX_VOICE_COMMENT_DURATION_SECONDS,
      `Voice comment duration cannot exceed ${MAX_VOICE_COMMENT_DURATION_SECONDS} seconds`
    ),
  parentCommentId: z.string().uuid("Invalid parent comment ID").optional(),
});

export const createVoiceCommentSchema = z.object({
  uploadToken: z.string().min(10, "Missing voice upload authorization token"),
  publicId: z.string().trim().min(1, "Missing uploaded audio public ID").max(512),
  secureUrl: z
    .string()
    .trim()
    .url("Invalid audio URL")
    .refine(
      (url) => isValidB2MediaUrl(url),
      "Audio URL must be a valid Backblaze B2 HTTPS URL"
    ),
  bytes: z
    .number()
    .int()
    .min(1, "Audio file cannot be empty")
    .max(
      MAX_VOICE_COMMENT_BYTES,
      "Voice comment audio exceeds maximum size of 1 MB"
    ),
  durationSeconds: z
    .number()
    .finite()
    .positive("Voice comment duration must be greater than 0")
    .max(
      MAX_VOICE_COMMENT_DURATION_SECONDS,
      `Voice comment duration cannot exceed ${MAX_VOICE_COMMENT_DURATION_SECONDS} seconds`
    ),
  mimeType: z.string().trim().min(3).max(120),
  fileName: z.string().trim().max(255).optional(),
  waveform: z.array(z.number().finite().min(0).max(1)).max(64).optional(),
  parentCommentId: z.string().uuid("Invalid parent comment ID").optional(),
});

