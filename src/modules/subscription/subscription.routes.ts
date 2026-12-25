import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import {
  subscriptionPurchaseRateLimiter,
  verificationPaymentRateLimiter,
} from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getSubscriptionPlanHandler,
  getSubscriptionStatusHandler,
  purchaseSubscriptionHandler,
} from "./subscription.controller";
import { subscriptionPlanQuerySchema, subscriptionPurchaseSchema } from "./subscription.validation";
import {
  createVerificationPaymentRequestHandler,
  getVerificationPaymentMethodsHandler,
  getVerificationPaymentRequestHandler,
  listVerificationPaymentRequestsHandler,
} from "./verification-payment.controller";
import {
  createVerificationPaymentRequestSchema,
  verificationPaymentMethodsQuerySchema,
  verificationPaymentRequestIdParamSchema,
  verificationPaymentRequestsQuerySchema,
} from "./verification-payment.validation";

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
  subscriptionPurchaseRateLimiter,
  validate({ body: subscriptionPurchaseSchema }),
  purchaseSubscriptionHandler
);
router.get(
  "/verification-payments/methods",
  validate({ query: verificationPaymentMethodsQuerySchema }),
  getVerificationPaymentMethodsHandler
);
router.post(
  "/verification-payments/requests",
  verificationPaymentRateLimiter,
  validate({ body: createVerificationPaymentRequestSchema }),
  createVerificationPaymentRequestHandler
);
router.get(
  "/verification-payments/requests",
  validate({ query: verificationPaymentRequestsQuerySchema }),
  listVerificationPaymentRequestsHandler
);
router.get(
  "/verification-payments/requests/:verificationPaymentRequestId",
  validate({ params: verificationPaymentRequestIdParamSchema }),
  getVerificationPaymentRequestHandler
);

export default router;
