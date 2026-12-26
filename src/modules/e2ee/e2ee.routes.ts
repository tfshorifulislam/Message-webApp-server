import { Router } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { authenticate } from "../../middleware/auth.middleware";
import { PostgresRateLimitStore } from "../../middleware/postgres-rate-limit.store";
import { validate } from "../../middleware/validate.middleware";
import { getAuthenticatedUser } from "../../types/auth";
import {
  getUserPreKeyBundlesHandler,
  listDevicesHandler,
  registerDeviceHandler,
  replenishPreKeysHandler,
  revokeDeviceHandler,
  setPrimaryDeviceHandler,
} from "./e2ee.controller";
import {
  deviceIdParamSchema,
  registerDeviceSchema,
  replenishPreKeysSchema,
  setPrimaryDeviceSchema,
  userIdParamSchema,
} from "./e2ee.validation";

const e2eeBundleRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new PostgresRateLimitStore("rl:e2ee_bundle:"),
  keyGenerator: (req) => {
    try {
      const requesterId = getAuthenticatedUser(req).id;
      const targetId = String(req.params.userId || "unknown");
      return `${requesterId}:${targetId}`;
    } catch {
      return ipKeyGenerator(req.ip ?? "anonymous");
    }
  },
  message: {
    success: false,
    error: {
      code: "E2EE_BUNDLE_RATE_LIMIT_EXCEEDED",
      message: "Too many prekey bundle requests, please try again later",
    },
  },
});

const router = Router();
router.use(authenticate);

router.post(
  "/devices/register",
  validate({ body: registerDeviceSchema }),
  registerDeviceHandler
);

router.get("/devices", listDevicesHandler);

router.post(
  "/devices/:deviceId/prekeys",
  validate({ params: deviceIdParamSchema, body: replenishPreKeysSchema }),
  replenishPreKeysHandler
);

router.delete(
  "/devices/:deviceId",
  validate({ params: deviceIdParamSchema }),
  revokeDeviceHandler
);

router.post(
  "/devices/:deviceId/primary",
  validate({ params: deviceIdParamSchema, body: setPrimaryDeviceSchema }),
  setPrimaryDeviceHandler
);

router.get(
  "/users/:userId/bundle",
  e2eeBundleRateLimiter,
  validate({ params: userIdParamSchema }),
  getUserPreKeyBundlesHandler
);

export default router;
