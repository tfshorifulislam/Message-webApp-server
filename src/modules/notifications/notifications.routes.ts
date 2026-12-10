import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getUnreadNotificationCountHandler,
  listNotificationsHandler,
  markAllNotificationsAsReadHandler,
  markNotificationAsReadHandler,
} from "./notifications.controller";
import {
  listNotificationsQuerySchema,
  notificationIdParamSchema,
} from "./notifications.validation";

const router = Router();

router.use(authenticate);

router.get(
  "/",
  validate({ query: listNotificationsQuerySchema }),
  listNotificationsHandler
);

router.get("/unread-count", getUnreadNotificationCountHandler);

router.post(
  "/mark-all-read",
  markAllNotificationsAsReadHandler
);

router.post(
  "/:notificationId/read",
  validate({ params: notificationIdParamSchema }),
  markNotificationAsReadHandler
);

export default router;
