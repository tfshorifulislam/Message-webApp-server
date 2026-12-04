import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  getOwnProfile,
  getRecentContacts,
  getUserByUsername,
  searchUsers,
  updateOwnProfile,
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

export const searchUsersHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const q = String(req.query.q ?? "");
  const limit = Number(req.query.limit ?? 20);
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
  const username = String(req.params.username);
  const user = await getUserByUsername(username);

  res.status(200).json({
    success: true,
    data: user,
  });
});
