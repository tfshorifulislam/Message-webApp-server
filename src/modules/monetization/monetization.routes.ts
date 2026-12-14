import { Router } from "express";
import { requireAdmin } from "../../middleware/admin.middleware";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getMonetizationEligibilityHandler,
  getMyMonetizationRequestHandler,
  reviewMonetizationRequestHandler,
  submitMonetizationRequestHandler,
} from "./monetization.controller";
import {
  monetizationRequestIdParamSchema,
  reviewMonetizationRequestSchema,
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

export default router;
