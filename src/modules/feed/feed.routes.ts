import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getFeedHandler,
  getFeedPreferencesHandler,
  hideFeedPostHandler,
  recordFeedImpressionsHandler,
  updateFeedPreferencesHandler,
} from "./feed.controller";
import {
  feedPostIdParamSchema,
  feedQuerySchema,
  recordImpressionsSchema,
  updateFeedPreferencesSchema,
} from "./feed.validation";

const router = Router();
router.use(authenticate);

router.get("/", validate({ query: feedQuerySchema }), getFeedHandler);

router.post(
  "/impressions",
  validate({ body: recordImpressionsSchema }),
  recordFeedImpressionsHandler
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
