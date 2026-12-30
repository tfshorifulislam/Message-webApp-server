import express, { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { authenticate } from "../../middleware/auth.middleware";
import { PostgresRateLimitStore } from "../../middleware/postgres-rate-limit.store";
import { validate } from "../../middleware/validate.middleware";
import { getAuthenticatedUser } from "../../types/auth";
import {
  authorizeVoiceCommentHandler,
  createPostCommentHandler,
  createVoiceCommentHandler,
  deletePostCommentHandler,
  listPostCommentRepliesHandler,
  listPostCommentsHandler,
  updatePostCommentHandler,
} from "./comments.controller";
import {
  authorizeVoiceCommentSchema,
  createPostCommentSchema,
  createVoiceCommentSchema,
  listPostCommentsQuerySchema,
  postCommentParamsSchema,
  postIdParamSchema,
  updatePostCommentSchema,
} from "./comments.validation";

// Per-user write budget for comment creation (abuse guard). Reads and
// edits/deletes rely on the global apiRateLimiter.
const commentCreateRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new PostgresRateLimitStore("rl:comment_create:"),
  keyGenerator: (req) => {
    try {
      return getAuthenticatedUser(req).id;
    } catch {
      return ipKeyGenerator(req.ip ?? "anonymous");
    }
  },
  message: {
    success: false,
    error: {
      code: "RATE_LIMIT_EXCEEDED",
      message: "Too many comments, please try again later",
    },
  },
});

const router = Router();
router.use(authenticate);

router.post(
  "/:postId/comments",
  commentCreateRateLimiter,
  validate({ params: postIdParamSchema, body: createPostCommentSchema }),
  createPostCommentHandler
);

router.post(
  "/:postId/comments/voice/authorize",
  commentCreateRateLimiter,
  validate({ params: postIdParamSchema, body: authorizeVoiceCommentSchema }),
  authorizeVoiceCommentHandler
);

router.post(
  "/:postId/comments/voice",
  commentCreateRateLimiter,
  validate({ params: postIdParamSchema, body: createVoiceCommentSchema }),
  createVoiceCommentHandler
);

router.get(
  "/:postId/comments",
  validate({ params: postIdParamSchema, query: listPostCommentsQuerySchema }),
  listPostCommentsHandler
);

router.get(
  "/:postId/comments/:commentId/replies",
  validate({
    params: postCommentParamsSchema,
    query: listPostCommentsQuerySchema,
  }),
  listPostCommentRepliesHandler
);

router.patch(
  "/:postId/comments/:commentId",
  validate({ params: postCommentParamsSchema, body: updatePostCommentSchema }),
  updatePostCommentHandler
);

router.delete(
  "/:postId/comments/:commentId",
  validate({ params: postCommentParamsSchema }),
  deletePostCommentHandler
);

export default router;
