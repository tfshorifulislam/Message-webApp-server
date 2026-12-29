import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { feedReadRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getFeedHandler,
  getFeedPreferencesHandler,
  hideFeedPostHandler,
  updateFeedPreferencesHandler,
} from "./feed.controller";
import {
  feedPostIdParamSchema,
  feedQuerySchema,
  updateFeedPreferencesSchema,
} from "./feed.validation";

const router = Router();
router.use(authenticate);

router.get(
  "/",
  feedReadRateLimiter,
  validate({ query: feedQuerySchema }),
  getFeedHandler
);

router.get("/preferences", getFeedPreferencesHandler);

router.put(
  "/preferences",
  validate({ body: updateFeedPreferencesSchema }),
  updateFeedPreferencesHandler
);

router.post(
  "/:postId/hide",
  validate({ params: feedPostIdParamSchema }),
  hideFeedPostHandler
);

export default router;
