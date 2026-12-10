import express, { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  authorizeVideoStatusHandler,
  createImageStatusHandler,
  createTextStatusHandler,
  createVideoStatusHandler,
  deleteStatusHandler,
  getStatusByIdHandler,
  getStatusImageHandler,
  getStatusReactionsHandler,
  getVideoStatusQuotaHandler,
  listMyStatusesHandler,
  listPublicStatusesHandler,
  shareStatusHandler,
  toggleStatusReactionHandler,
} from "./statuses.controller";
import {
  authorizeVideoStatusSchema,
  createTextStatusSchema,
  createVideoStatusSchema,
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

router.get("/me", listMyStatusesHandler);

router.get("/video/quota", getVideoStatusQuotaHandler);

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
  "/",
  validate({ body: createTextStatusSchema }),
  createTextStatusHandler
);

router.post(
  "/image",
  express.raw({
    type: ["image/*"],
    limit: "11mb",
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
