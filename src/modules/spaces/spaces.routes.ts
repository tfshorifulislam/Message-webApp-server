import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { spaceCreateRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  createSpaceHandler,
  deleteSpaceHandler,
  getSpaceByIdHandler,
  getUserJoinedSpacesHandler,
  joinSpaceHandler,
  leaveSpaceHandler,
  listSpacePostsHandler,
  listSpacesHandler,
  updateSpaceHandler,
} from "./spaces.controller";
import {
  createSpaceSchema,
  listSpacePostsQuerySchema,
  listSpacesQuerySchema,
  spaceIdParamSchema,
  updateSpaceSchema,
  userIdParamSchema,
} from "./spaces.validation";

const router = Router();
router.use(authenticate);

router.get(
  "/",
  validate({ query: listSpacesQuerySchema }),
  listSpacesHandler
);

router.post(
  "/",
  spaceCreateRateLimiter,
  validate({ body: createSpaceSchema }),
  createSpaceHandler
);

router.patch(
  "/:spaceId",
  validate({ params: spaceIdParamSchema, body: updateSpaceSchema }),
  updateSpaceHandler
);

router.delete(
  "/:spaceId",
  validate({ params: spaceIdParamSchema }),
  deleteSpaceHandler
);

router.get(
  "/user/:userId",
  validate({ params: userIdParamSchema }),
  getUserJoinedSpacesHandler
);

router.get(
  "/:spaceId",
  validate({ params: spaceIdParamSchema }),
  getSpaceByIdHandler
);

router.post(
  "/:spaceId/join",
  validate({ params: spaceIdParamSchema }),
  joinSpaceHandler
);

router.delete(
  "/:spaceId/join",
  validate({ params: spaceIdParamSchema }),
  leaveSpaceHandler
);

router.get(
  "/:spaceId/posts",
  validate({ params: spaceIdParamSchema, query: listSpacePostsQuerySchema }),
  listSpacePostsHandler
);

export default router;
