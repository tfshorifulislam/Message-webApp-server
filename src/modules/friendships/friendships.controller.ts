import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  acceptFriendshipRequest,
  cancelFriendshipRequest,
  getFriendshipStatus,
  getUnreadIncomingFriendshipRequestsCount,
  getWeeklyMutualRequestCount,
  listIncomingFriendshipRequests,
  listMutualFriends,
  listOutgoingFriendshipRequests,
  markFriendshipRequestAsRead,
  rejectFriendshipRequest,
  sendFriendshipRequest,
  unmutualFriendship,
} from "./friendships.service";

function paginationParams(req: Request) {
  return {
    page: Number(req.query.page ?? 1),
    limit: Number(req.query.limit ?? 10),
  };
}

export const sendFriendshipRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const request = await sendFriendshipRequest(
      authUser.id,
      String(req.body.recipientId)
    );
    const weeklyUsed = await getWeeklyMutualRequestCount(authUser.id);
    const weeklyRemaining = Math.max(0, 30 - weeklyUsed);
    res.setHeader("X-Mutual-Weekly-RateLimit-Limit", "30");
    res.setHeader("X-Mutual-Weekly-RateLimit-Remaining", String(weeklyRemaining));
    res.status(201).json({ success: true, data: request });
  }
);

export const acceptFriendshipRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await acceptFriendshipRequest(
      String(req.params.requestId),
      authUser.id
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const rejectFriendshipRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await rejectFriendshipRequest(
      String(req.params.requestId),
      authUser.id
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const cancelFriendshipRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await cancelFriendshipRequest(
      String(req.params.requestId),
      authUser.id
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const unmutualFriendshipHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await unmutualFriendship(
      authUser.id,
      String(req.params.userId)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const listMutualFriendsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listMutualFriends(authUser.id, paginationParams(req));
    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  }
);

export const listIncomingFriendshipRequestsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listIncomingFriendshipRequests(
      authUser.id,
      paginationParams(req)
    );
    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  }
);

export const listOutgoingFriendshipRequestsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listOutgoingFriendshipRequests(
      authUser.id,
      paginationParams(req)
    );
    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  }
);

export const getFriendshipStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getFriendshipStatus(
      authUser.id,
      String(req.params.userId)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const getUnreadIncomingFriendshipRequestsCountHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getUnreadIncomingFriendshipRequestsCount(authUser.id);
    res.status(200).json({ success: true, data: result });
  }
);

export const markFriendshipRequestAsReadHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await markFriendshipRequestAsRead(
      String(req.params.requestId),
      authUser.id
    );
    res.status(200).json({ success: true, data: result });
  }
);
