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
  listDaySummaryHandler,
  listMyStatusesHandler,
  listPublicStatusesHandler,
  listUserRepostsHandler,
  markStatusViewedHandler,
  shareStatusHandler,
  toggleStatusReactionHandler,
  toggleStatusRepostHandler,
  undoStatusRepostHandler,
} from "./statuses.controller";
import {
  authorizeVideoStatusSchema,
  createTextStatusSchema,
  createVideoStatusSchema,
  listRepostsQuerySchema,
  listStatusReactionsQuerySchema,
  listStatusesQuerySchema,
  shareStatusSchema,
  statusIdParamSchema,
  toggleStatusReactionSchema,
  toggleStatusRepostSchema,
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

// Active-Day summary for the Home story strip. Registered before
// "/:statusId" so "days" is never parsed as a status id.
router.get("/days/summary", listDaySummaryHandler);

// Profile Reposts: paginated posts reposted by `userId` (defaults to the
// viewer). Registered before "/:statusId" so "reposts" is never parsed
// as a status id.
router.get(
  "/reposts",
  validate({ query: listRepostsQuerySchema }),
  listUserRepostsHandler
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

// Repost toggle for both Status and Reels (video) posts. POST toggles
// (or sets state via `{ reposted }`); DELETE explicitly undoes a repost.
router.post(
  "/:statusId/repost",
  validate({ params: statusIdParamSchema, body: toggleStatusRepostSchema }),
  toggleStatusRepostHandler
);

router.delete(
  "/:statusId/repost",
  validate({ params: statusIdParamSchema }),
  undoStatusRepostHandler
);

// Record a Day view (per-user viewed state for the story strip rings).
router.post(
  "/:statusId/view",
  validate({ params: statusIdParamSchema }),
  markStatusViewedHandler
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
