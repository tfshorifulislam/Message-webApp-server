import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  blockUser,
  listBlockedUsers,
  unblockUser,
} from "../relationships/relationships.service";
import { createSignedAvatarUploadAuth } from "../messages/cloudinary.service";
import {
  removeDevicePushToken,
  upsertDevicePushToken,
} from "../notifications/push.service";
import {
  getOwnProfile,
  getRecentContacts,
  getUserByUsername,
  reportUser,
  searchUsers,
  updateOwnProfile,
  updateOwnSettings,
} from "./users.service";

export const getMe = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const user = await getOwnProfile(authUser.id);
  res.status(200).json({
    success: true,
    data: user,
  });
});

export const updateMe = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const updated = await updateOwnProfile(authUser.id, req.body);
  res.status(200).json({
    success: true,
    data: updated,
  });
});

export const authorizeAvatarUploadHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const auth = createSignedAvatarUploadAuth(authUser.id);
    res.status(200).json({
      success: true,
      data: auth,
    });
  }
);

export const searchUsersHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const q = String(req.query.q ?? "");
  const limit = Math.min(Math.max(Number(req.query.limit ?? 10) || 10, 1), 10);
  const users = await searchUsers(authUser.id, q, limit);

  res.status(200).json({
    success: true,
    data: users,
  });
});

export const getContactsHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const contacts = await getRecentContacts(authUser.id);
  res.status(200).json({
    success: true,
    data: contacts,
  });
});

export const getUserByUsernameHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const username = String(req.params.username);
  const user = await getUserByUsername(username, authUser.id);

  res.status(200).json({
    success: true,
    data: user,
  });
});

export const getBlockedUsersHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const users = await listBlockedUsers(authUser.id);
  res.status(200).json({
    success: true,
    data: users,
  });
});

export const blockUserHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const targetUserId = String(req.params.userId);
  const result = await blockUser(authUser.id, targetUserId);
  res.status(200).json({
    success: true,
    data: result,
  });
});

export const unblockUserHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const targetUserId = String(req.params.userId);
  const result = await unblockUser(authUser.id, targetUserId);
  res.status(200).json({
    success: true,
    data: result,
  });
});

export const registerPushTokenHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  await upsertDevicePushToken(authUser.id, req.body.token, req.body.platform);
  res.status(200).json({
    success: true,
    message: "Push token registered",
  });
});

export const unregisterPushTokenHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  await removeDevicePushToken(authUser.id, req.body.token);
  res.status(200).json({
    success: true,
    message: "Push token removed",
  });
});


export const updateMySettingsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const settings = await updateOwnSettings(authUser.id, req.body);
    res.status(200).json({
      success: true,
      data: settings,
    });
  }
);

export const reportUserHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const targetUserId = String(req.params.userId);
    const report = await reportUser(authUser.id, targetUserId, req.body);
    res.status(201).json({
      success: true,
      data: report,
    });
  }
);
