import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { searchRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getHashtagPostsHandler,
  unifiedSearchHandler,
} from "./search.controller";
import {
  hashtagParamSchema,
  hashtagPostsQuerySchema,
  unifiedSearchQuerySchema,
} from "./search.validation";

const router = Router();
router.use(authenticate);

router.get(
  "/",
  searchRateLimiter,
  validate({ query: unifiedSearchQuerySchema }),
  unifiedSearchHandler
);

router.get(
  "/hashtags/:tag",
  searchRateLimiter,
  validate({ params: hashtagParamSchema, query: hashtagPostsQuerySchema }),
  getHashtagPostsHandler
);

export default router;
