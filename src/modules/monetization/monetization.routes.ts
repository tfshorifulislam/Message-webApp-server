import { Router } from "express";
import { requireAdmin } from "../../middleware/admin.middleware";
import { authenticate } from "../../middleware/auth.middleware";
import { activityHeartbeatRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  endActivitySessionHandler,
  getMonetizationEligibilityHandler,
  getMyMonetizationRequestHandler,
  recordActivityHeartbeatHandler,
  reviewMonetizationRequestHandler,
  startActivitySessionHandler,
  submitMonetizationRequestHandler,
} from "./monetization.controller";
import {
  activityHeartbeatSchema,
  endActivitySessionSchema,
  monetizationRequestIdParamSchema,
  reviewMonetizationRequestSchema,
  startActivitySessionSchema,
} from "./monetization.validation";

const router = Router();

router.use(authenticate);

router.get("/eligibility", getMonetizationEligibilityHandler);
router.post("/requests", submitMonetizationRequestHandler);
router.get("/requests/me", getMyMonetizationRequestHandler);
router.patch(
  "/requests/:requestId",
  requireAdmin,
  validate({
    params: monetizationRequestIdParamSchema,
    body: reviewMonetizationRequestSchema,
  }),
  reviewMonetizationRequestHandler
);

// Foreground usage tracking for the Active Days criterion. Clients
// open a session on foreground, heartbeat every ~30s while foregrounded,
// and end the session on background. The server is the only clock.
router.post(
  "/activity/session/start",
  validate({ body: startActivitySessionSchema }),
  startActivitySessionHandler
);
router.post(
  "/activity/heartbeat",
  activityHeartbeatRateLimiter,
  validate({ body: activityHeartbeatSchema }),
  recordActivityHeartbeatHandler
);
router.post(
  "/activity/session/end",
  validate({ body: endActivitySessionSchema }),
  endActivitySessionHandler
);

export default router;
