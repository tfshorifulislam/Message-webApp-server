import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  getFeedPreferences,
  getPersonalizedFeed,
  hideFeedPost,
  submitFeedFeedback,
  updateFeedPreferences,
} from "./feed.service";
import type { FeedFeedbackType } from "./feed.types";
import type { ReelsQuery } from "./feed.validation";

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
        requestedType === "audio" ||
        requestedType === "poll"
          ? requestedType
          : undefined,
      filter:
        req.query.filter === "following"
          ? "following"
          : req.query.filter === "discover"
            ? "discover"
            : undefined,
      seed: requestedSeed,
      surface: "feed",
    });
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ success: true, data: result });
  }
);

export const getReelsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const query = req.query as unknown as ReelsQuery;
    const result = await getPersonalizedFeed(authUser.id, {
      cursor: query.cursor,
      limit: query.limit,
      type: "video",
      seed: query.seed,
      surface: "reels",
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

export const submitFeedFeedbackHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await submitFeedFeedback(
      authUser.id,
      String(req.params.postId),
      req.body.feedbackType as FeedFeedbackType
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
