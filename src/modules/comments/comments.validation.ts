import { z } from "zod";

export const MAX_COMMENT_CONTENT_LENGTH = 1000;
export const MAX_COMMENT_DEPTH = 10;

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
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});
