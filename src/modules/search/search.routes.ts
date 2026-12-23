import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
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
  validate({ query: unifiedSearchQuerySchema }),
  unifiedSearchHandler
);

router.get(
  "/hashtags/:tag",
  validate({ params: hashtagParamSchema, query: hashtagPostsQuerySchema }),
  getHashtagPostsHandler
);

export default router;
