import express, { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { statusViewsBatchRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  authorizeAudioStatusHandler,
  authorizeVideoStatusHandler,
  batchRecordStatusViewsHandler,
  createAudioStatusHandler,
  createImageStatusHandler,
  createTextStatusHandler,
  createVideoStatusHandler,
  deleteStatusHandler,
  editStatusCaptionHandler,
  getStatusByIdHandler,
  getStatusImageHandler,
  getStatusReactionsHandler,
  listMyStatusesHandler,
  listPublicStatusesHandler,
  shareStatusHandler,
  toggleStatusReactionHandler,
} from "./statuses.controller";
import {
  authorizeAudioStatusSchema,
  authorizeVideoStatusSchema,
  batchRecordStatusViewsSchema,
  createAudioStatusSchema,
  createTextStatusSchema,
  createVideoStatusSchema,
  editStatusCaptionSchema,
  listMyStatusesQuerySchema,
  listStatusReactionsQuerySchema,
  listStatusesQuerySchema,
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

router.post(
  "/views/batch",
  statusViewsBatchRateLimiter,
  validate({ body: batchRecordStatusViewsSchema }),
  batchRecordStatusViewsHandler
);

router.post(
  "/video/authorize",
  validate({ body: authorizeVideoStatusSchema }),
  authorizeVideoStatusHandler
);

router.post(
  "/video",
  validate({ body: createVideoStatusSchema }),
  createVideoStatusHandler
);

router.post(
  "/audio/authorize",
  validate({ body: authorizeAudioStatusSchema }),
  authorizeAudioStatusHandler
);

router.post(
  "/audio",
  validate({ body: createAudioStatusSchema }),
  createAudioStatusHandler
);

router.post(
  "/",
  validate({ body: createTextStatusSchema }),
  createTextStatusHandler
);

router.post(
  "/image",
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

// Owner-only paginated list of users who liked ("love"-reacted to) a status
router.get(
  "/:statusId/reactions",
  validate({
    params: statusIdParamSchema,
    query: listStatusReactionsQuerySchema,
  }),
  getStatusReactionsHandler
);

export default router;
