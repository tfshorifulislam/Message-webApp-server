import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import { getDashboardInsightsHandler } from "./dashboard.controller";
import { dashboardInsightsQuerySchema } from "./dashboard.validation";

const router = Router();

router.use(authenticate);

router.get(
  "/insights",
  validate({ query: dashboardInsightsQuerySchema }),
  getDashboardInsightsHandler
);

export default router;
