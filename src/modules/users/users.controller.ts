import { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import {
  getOwnProfile,
  getRecentContacts,
  getUserByUsername,
  searchUsers,
  updateOwnProfile,
} from "./users.service";

export const getMe = asyncHandler(async (req: Request, res: Response) => {
  const user = await getOwnProfile(req.user!.id);
  res.status(200).json({
    success: true,
    data: user,
  });
});

export const updateMe = asyncHandler(async (req: Request, res: Response) => {
  const updated = await updateOwnProfile(req.user!.id, req.body);
  res.status(200).json({
    success: true,
    data: updated,
  });
});

export const searchUsersHandler = asyncHandler(async (req: Request, res: Response) => {
  const q = String(req.query.q ?? "");
  const limit = Number(req.query.limit ?? 20);
  const users = await searchUsers(req.user!.id, q, limit);

  res.status(200).json({
    success: true,
    data: users,
  });
});

export const getContactsHandler = asyncHandler(async (req: Request, res: Response) => {
  const contacts = await getRecentContacts(req.user!.id);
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
