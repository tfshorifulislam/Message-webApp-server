import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  getUnreadNotificationCount,
  listNotifications,
  markAllNotificationsAsRead,
  markNotificationAsRead,
} from "./notifications.service";

export const listNotificationsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listNotifications(authUser.id, {
      page: Number(req.query.page ?? 1),
      limit: Number(req.query.limit ?? 20),
    });
    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  }
);

export const getUnreadNotificationCountHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getUnreadNotificationCount(authUser.id);
    res.status(200).json({ success: true, data: result });
  }
);

export const markNotificationAsReadHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await markNotificationAsRead(
      String(req.params.notificationId),
      authUser.id
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const markAllNotificationsAsReadHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await markAllNotificationsAsRead(authUser.id);
    res.status(200).json({ success: true, data: result });
  }
);
