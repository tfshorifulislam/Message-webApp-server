import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { feedReadRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import { feedAdmissionGate } from "../feed/feed-admission.middleware";
import { getReelsHandler } from "../feed/feed.controller";
import { reelsQuerySchema } from "../feed/feed.validation";

const router = Router();

router.get(
  "/",
  feedAdmissionGate,
  authenticate,
  feedReadRateLimiter,
  validate({ query: reelsQuerySchema }),
  getReelsHandler
);

export default router;
