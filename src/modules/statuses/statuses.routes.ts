import express, { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import {
  mediaUploadRateLimiter,
  postCreateRateLimiter,
  postRepostRateLimiter,
  postSaveRateLimiter,
} from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  authorizeAudioStatusHandler,
  authorizeVideoStatusHandler,
  createAudioStatusHandler,
  createImageStatusHandler,
  createTextStatusHandler,
  createVideoStatusHandler,
  deleteStatusHandler,
  editStatusCaptionHandler,
  getStatusByIdHandler,
  getStatusImageHandler,
  listMyStatusesHandler,
  listPublicStatusesHandler,
  listRepostsHandler,
  listSavedStatusesHandler,
  quoteRepostStatusHandler,
  repostStatusHandler,
  saveStatusHandler,
  shareStatusHandler,
  toggleStatusReactionHandler,
  undoRepostStatusHandler,
  unsaveStatusHandler,
} from "./statuses.controller";
import {
  authorizeAudioStatusSchema,
  authorizeVideoStatusSchema,
  createAudioStatusSchema,
  createTextStatusSchema,
  createVideoStatusSchema,
  editStatusCaptionSchema,
  listMyStatusesQuerySchema,
  listRepostsQuerySchema,
  listStatusesQuerySchema,
  quoteRepostStatusSchema,
  repostStatusSchema,
  shareStatusSchema,
  statusIdParamSchema,
  toggleStatusReactionSchema,
  uploadImageStatusQuerySchema,
} from "./statuses.validation";

const router = Router();
router.use(authenticate);

router.get(
  "/",
  validate({ query: listStatusesQuerySchema }),
  listPublicStatusesHandler
);

router.get(
  "/me",
  validate({ query: listMyStatusesQuerySchema }),
  listMyStatusesHandler
);

router.get(
  "/saved",
  validate({ query: listMyStatusesQuerySchema }),
  listSavedStatusesHandler
);

router.get(
  "/reposts",
  validate({ query: listRepostsQuerySchema }),
  listRepostsHandler
);

router.post(
  "/video/authorize",
  mediaUploadRateLimiter,
  validate({ body: authorizeVideoStatusSchema }),
  authorizeVideoStatusHandler
);

router.post(
  "/video",
  postCreateRateLimiter,
  validate({ body: createVideoStatusSchema }),
  createVideoStatusHandler
);

router.post(
  "/audio/authorize",
  mediaUploadRateLimiter,
  validate({ body: authorizeAudioStatusSchema }),
  authorizeAudioStatusHandler
);

router.post(
  "/audio",
  postCreateRateLimiter,
  validate({ body: createAudioStatusSchema }),
  createAudioStatusHandler
);

router.post(
  "/",
  postCreateRateLimiter,
  validate({ body: createTextStatusSchema }),
  createTextStatusHandler
);

router.post(
  "/image",
  postCreateRateLimiter,
  express.raw({
    type: ["image/*"],
    limit: "4mb",
  }),
  validate({ query: uploadImageStatusQuerySchema }),
  createImageStatusHandler
);

router.get(
  "/:statusId",
  validate({ params: statusIdParamSchema }),
  getStatusByIdHandler
);

router.get(
  "/:statusId/image",
  validate({ params: statusIdParamSchema }),
  getStatusImageHandler
);

router.patch(
  "/:statusId",
  validate({ params: statusIdParamSchema, body: editStatusCaptionSchema }),
  editStatusCaptionHandler
);

router.delete(
  "/:statusId",
  validate({ params: statusIdParamSchema }),
  deleteStatusHandler
);

router.post(
  "/:statusId/share",
  validate({ params: statusIdParamSchema, body: shareStatusSchema }),
  shareStatusHandler
);

router.post(
  "/:statusId/reaction",
  validate({ params: statusIdParamSchema, body: toggleStatusReactionSchema }),
  toggleStatusReactionHandler
);

router.post(
  "/:statusId/save",
  postSaveRateLimiter,
  validate({ params: statusIdParamSchema }),
  saveStatusHandler
);

router.delete(
  "/:statusId/save",
  postSaveRateLimiter,
  validate({ params: statusIdParamSchema }),
  unsaveStatusHandler
);

router.post(
  "/:statusId/repost",
  postRepostRateLimiter,
  validate({ params: statusIdParamSchema, body: repostStatusSchema }),
  repostStatusHandler
);

router.post(
  "/:statusId/quote",
  postRepostRateLimiter,
  validate({ params: statusIdParamSchema, body: quoteRepostStatusSchema }),
  quoteRepostStatusHandler
);

router.delete(
  "/:statusId/repost",
  postRepostRateLimiter,
  validate({ params: statusIdParamSchema }),
  undoRepostStatusHandler
);

export default router;
