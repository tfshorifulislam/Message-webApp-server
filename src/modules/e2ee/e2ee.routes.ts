import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getUserPreKeyBundlesHandler,
  listDevicesHandler,
  registerDeviceHandler,
  replenishPreKeysHandler,
  revokeDeviceHandler,
} from "./e2ee.controller";
import {
  deviceIdParamSchema,
  registerDeviceSchema,
  replenishPreKeysSchema,
  userIdParamSchema,
} from "./e2ee.validation";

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

router.get(
  "/users/:userId/bundle",
  validate({ params: userIdParamSchema }),
  getUserPreKeyBundlesHandler
);

export default router;
