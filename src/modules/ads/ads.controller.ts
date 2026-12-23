import { Request, Response } from "express";
import { isAdminUser } from "../../middleware/admin.middleware";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import { mapAndSignStatusRow } from "../statuses/statuses.service";
import {
  cancelAdCampaign,
  createAdCampaign,
  fetchSponsoredCandidates,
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

/**
 * Standalone sponsored candidates for a viewer. The personalized feed
 * endpoint integrates this same service inline; this route exists for
 * direct/internal reuse and testing.
 */
export const getSponsoredFeedHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const limit = Math.min(10, Math.max(1, Number(req.query.limit ?? 10)));
    const type = req.query.type;
    const candidates = await fetchSponsoredCandidates(authUser.id, {
      limit,
      type:
        type === "text" ||
        type === "image" ||
        type === "video" ||
        type === "audio"
          ? type
          : undefined,
    });
    const items = await Promise.all(
      candidates.map(async (candidate) => ({
        ...(await mapAndSignStatusRow(candidate.row)),
        feedSource: "sponsored" as const,
        sponsoredCampaignId: candidate.campaignId,
      }))
    );
    res.status(200).json({ success: true, data: { items } });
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
