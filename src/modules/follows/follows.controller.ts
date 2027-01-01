import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  followUser,
  getFollowStatus,
  listFollowers,
  listFollowing,
  unfollowUser,
} from "./follows.service";

export const followUserHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await followUser(authUser.id, String(req.params.userId));
    res.status(200).json({
      success: true,
      data: result,
      message: "Followed user",
    });
  }
);

export const unfollowUserHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await unfollowUser(authUser.id, String(req.params.userId));
    res.status(200).json({
      success: true,
      data: result,
      message: "Unfollowed user",
    });
  }
);

export const getFollowStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getFollowStatus(authUser.id, String(req.params.userId));
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const listFollowersHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const targetUserId = req.params.userId
      ? String(req.params.userId)
      : authUser.id;
    const result = await listFollowers(
      authUser.id,
      targetUserId,
      Number(req.query.page ?? 1),
      Number(req.query.limit ?? 20)
    );
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const listFollowingHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const targetUserId = req.params.userId
      ? String(req.params.userId)
      : authUser.id;
    const result = await listFollowing(
      authUser.id,
      targetUserId,
      Number(req.query.page ?? 1),
      Number(req.query.limit ?? 20)
    );
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

import { getSuggestedFollows } from './suggestions.service';

export const getSuggestedFollowsHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const limit = Math.min(12, Number(req.query.limit ?? 12));
  const result = await getSuggestedFollows(authUser.id, limit);
  res.status(200).json({ success: true, data: result });
});
