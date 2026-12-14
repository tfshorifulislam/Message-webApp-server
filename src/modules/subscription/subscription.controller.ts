import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  getSubscriptionPlan,
  getSubscriptionStatus,
  purchaseSubscription,
} from "./subscription.service";

export const getSubscriptionPlanHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    const result = getSubscriptionPlan();
    res.status(200).json({ success: true, data: result });
  }
);

export const getSubscriptionStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getSubscriptionStatus(authUser.id);
    res.status(200).json({ success: true, data: result });
  }
);

export const purchaseSubscriptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await purchaseSubscription(authUser.id);
    res.status(200).json({ success: true, data: result });
  }
);
