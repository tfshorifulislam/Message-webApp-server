import { Request, Response } from "express";
import { isAdminUser } from "../../middleware/admin.middleware";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  cancelAdCampaign,
  createAdCampaign,
  getAdCampaign,
  listMyAdCampaigns,
  listMyEligiblePosts,
  recordAdClick,
  recordAdImpression,
  updateAdCampaign,
} from "./ads.service";

export const createAdCampaignHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await createAdCampaign(authUser.id, req.body);
    res.status(201).json({ success: true, data: result });
  }
);

export const listMyAdCampaignsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listMyAdCampaigns(
      authUser.id,
      Number(req.query.page ?? 1),
      Math.min(10, Math.max(1, Number(req.query.limit ?? 10)))
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const getAdCampaignHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const isAdmin = await isAdminUser(authUser.id);
    const result = await getAdCampaign(
      authUser.id,
      isAdmin,
      String(req.params.campaignId)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const updateAdCampaignHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const isAdmin = await isAdminUser(authUser.id);
    const result = await updateAdCampaign(
      authUser.id,
      isAdmin,
      String(req.params.campaignId),
      req.body
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const cancelAdCampaignHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const isAdmin = await isAdminUser(authUser.id);
    const result = await cancelAdCampaign(
      authUser.id,
      isAdmin,
      String(req.params.campaignId)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const listMyAdPostsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listMyEligiblePosts(
      authUser.id,
      Number(req.query.page ?? 1),
      Math.min(10, Math.max(1, Number(req.query.limit ?? 10)))
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const recordAdImpressionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await recordAdImpression(authUser.id, req.body);
    res.status(200).json({ success: true, data: result });
  }
);

export const recordAdClickHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await recordAdClick(authUser.id, req.body);
    res.status(200).json({ success: true, data: result });
  }
);
