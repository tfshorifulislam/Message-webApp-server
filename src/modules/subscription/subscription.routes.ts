import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getSubscriptionPlanHandler,
  getSubscriptionStatusHandler,
  purchaseSubscriptionHandler,
} from "./subscription.controller";
import { subscriptionPlanQuerySchema, subscriptionPurchaseSchema } from "./subscription.validation";

const router = Router();

router.use(authenticate);

router.get(
  "/plan",
  validate({ query: subscriptionPlanQuerySchema }),
  getSubscriptionPlanHandler
);
router.get("/me", getSubscriptionStatusHandler);
router.post(
  "/purchase",
  validate({ body: subscriptionPurchaseSchema }),
  purchaseSubscriptionHandler
);

export default router;
