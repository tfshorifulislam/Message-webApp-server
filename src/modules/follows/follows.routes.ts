import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { followRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  followUserHandler,
  getFollowStatusHandler,
  getSuggestedFollowsHandler,
  listFollowersHandler,
  listFollowingHandler,
  unfollowUserHandler,
} from "./follows.controller";
import {
  followUserIdParamSchema,
  listFollowsQuerySchema,
} from "./follows.validation";

const router = Router();
router.use(authenticate);

router.get(
  "/followers",
  validate({ query: listFollowsQuerySchema }),
  listFollowersHandler
);

router.get(
  "/following",
  validate({ query: listFollowsQuerySchema }),
  listFollowingHandler
);

router.get(
  "/:userId/followers",
  validate({ params: followUserIdParamSchema, query: listFollowsQuerySchema }),
  listFollowersHandler
);

router.get(
  "/:userId/following",
  validate({ params: followUserIdParamSchema, query: listFollowsQuerySchema }),
  listFollowingHandler
);

router.get(
  "/status/:userId",
  validate({ params: followUserIdParamSchema }),
  getFollowStatusHandler
);

router.post(
  "/:userId",
  followRateLimiter,
  validate({ params: followUserIdParamSchema }),
  followUserHandler
);

router.delete(
  "/:userId",
  validate({ params: followUserIdParamSchema }),
  unfollowUserHandler
);

router.get(
  "/suggestions",
  getSuggestedFollowsHandler
);

export default router;
