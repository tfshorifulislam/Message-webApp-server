import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  getFeedPreferences,
  getPersonalizedFeed,
  hideFeedPost,
  updateFeedPreferences,
} from "./feed.service";

export const getFeedHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const requestedType =
      typeof req.query.type === "string" ? req.query.type : undefined;
    const requestedSeed =
      typeof req.query.seed === "string" && req.query.seed.trim().length > 0
        ? req.query.seed.trim()
        : undefined;
    const result = await getPersonalizedFeed(authUser.id, {
      cursor:
        typeof req.query.cursor === "string" && req.query.cursor.length > 0
          ? req.query.cursor
          : undefined,
      limit: Number(req.query.limit ?? 20),
      type:
        requestedType === "text" ||
        requestedType === "image" ||
        requestedType === "video" ||
        requestedType === "audio"
          ? requestedType
          : undefined,
      seed: requestedSeed,
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ success: true, data: result });
  }
);

export const getReelsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const requestedSeed =
      typeof req.query.seed === "string" && req.query.seed.trim().length > 0
        ? req.query.seed.trim()
        : undefined;
    const rawLimit = Number(req.query.limit ?? 10);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.trunc(rawLimit), 1), 10)
      : 10;
    const result = await getPersonalizedFeed(authUser.id, {
      cursor:
        typeof req.query.cursor === "string" && req.query.cursor.length > 0
          ? req.query.cursor
          : undefined,
      limit,
      type: "video",
      seed: requestedSeed,
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ success: true, data: result });
  }
);

export const hideFeedPostHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await hideFeedPost(
      authUser.id,
      String(req.params.postId)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const getFeedPreferencesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getFeedPreferences(authUser.id);
    res.status(200).json({ success: true, data: result });
  }
);

export const updateFeedPreferencesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await updateFeedPreferences(authUser.id, {
      interests: req.body?.interests as string[] | undefined,
      excludedTopics: req.body?.excludedTopics as string[] | undefined,
    });
    res.status(200).json({ success: true, data: result });
  }
);
