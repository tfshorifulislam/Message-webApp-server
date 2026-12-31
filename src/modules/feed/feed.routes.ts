import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { feedReadRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import { feedAdmissionGate } from "./feed-admission.middleware";
import {
  getFeedHandler,
  getFeedPreferencesHandler,
  hideFeedPostHandler,
  submitFeedFeedbackHandler,
  updateFeedPreferencesHandler,
} from "./feed.controller";
import {
  feedFeedbackBodySchema,
  feedPostIdParamSchema,
  feedQuerySchema,
  updateFeedPreferencesSchema,
} from "./feed.validation";

const router = Router();

router.get(
  "/",
  feedAdmissionGate,
  authenticate,
  feedReadRateLimiter,
  validate({ query: feedQuerySchema }),
  getFeedHandler
);

router.get("/preferences", authenticate, getFeedPreferencesHandler);

router.put(
  "/preferences",
  authenticate,
  validate({ body: updateFeedPreferencesSchema }),
  updateFeedPreferencesHandler
);

router.post(
  "/:postId/hide",
  authenticate,
  validate({ params: feedPostIdParamSchema }),
  hideFeedPostHandler
);

router.post(
  "/:postId/feedback",
  authenticate,
  validate({ params: feedPostIdParamSchema, body: feedFeedbackBodySchema }),
  submitFeedFeedbackHandler
);

export default router;
