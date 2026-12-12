import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  getDashboardInsights,
  resolveDashboardPeriod,
} from "./dashboard.service";

export const getDashboardInsightsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const period = await resolveDashboardPeriod({
      from:
        typeof req.query.from === "string" && req.query.from.length > 0
          ? req.query.from
          : undefined,
      to:
        typeof req.query.to === "string" && req.query.to.length > 0
          ? req.query.to
          : undefined,
    });
    const result = await getDashboardInsights(authUser.id, period);
    res.status(200).json({ success: true, data: result });
  }
);
