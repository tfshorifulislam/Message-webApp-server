import { NextFunction, Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import {
  createSpace,
  deleteSpace,
  getSpaceById,
  getUserJoinedSpaces,
  joinSpace,
  leaveSpace,
  listSpacePosts,
  listSpaces,
  updateSpace,
} from "./spaces.service";

export async function listSpacesHandler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const { q, page, limit } = req.query as unknown as {
      q?: string;
      page: number;
      limit: number;
    };
    const result = await listSpaces({
      q,
      page: Number(page) || 1,
      limit: Number(limit) || 20,
      viewerUserId: authUser.id,
    });
    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  } catch (error) {
    next(error);
  }
}

export async function createSpaceHandler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const { name, description } = req.body as {
      name: string;
      description?: string;
    };
    const space = await createSpace(authUser.id, { name, description });
    res.status(201).json({
      success: true,
      data: space,
    });
  } catch (error) {
    next(error);
  }
}

export async function updateSpaceHandler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const { spaceId } = req.params as { spaceId: string };
    const { name, description } = req.body as {
      name?: string;
      description?: string;
    };
    const space = await updateSpace(spaceId, authUser.id, { name, description });
    res.status(200).json({
      success: true,
      data: space,
    });
  } catch (error) {
    next(error);
  }
}

export async function deleteSpaceHandler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const { spaceId } = req.params as { spaceId: string };
    await deleteSpace(spaceId, authUser.id);
    res.status(200).json({
      success: true,
      data: { id: spaceId },
    });
  } catch (error) {
    next(error);
  }
}

export async function getSpaceByIdHandler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const { spaceId } = req.params as { spaceId: string };
    const space = await getSpaceById(spaceId, authUser.id);
    res.status(200).json({
      success: true,
      data: space,
    });
  } catch (error) {
    next(error);
  }
}

export async function joinSpaceHandler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const { spaceId } = req.params as { spaceId: string };
    const space = await joinSpace(authUser.id, spaceId);
    res.status(200).json({
      success: true,
      data: space,
    });
  } catch (error) {
    next(error);
  }
}

export async function leaveSpaceHandler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const { spaceId } = req.params as { spaceId: string };
    const space = await leaveSpace(authUser.id, spaceId);
    res.status(200).json({
      success: true,
      data: space,
    });
  } catch (error) {
    next(error);
  }
}

export async function getUserJoinedSpacesHandler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const { userId } = req.params as { userId: string };
    const spaces = await getUserJoinedSpaces(userId, authUser.id);
    res.status(200).json({
      success: true,
      data: spaces,
    });
  } catch (error) {
    next(error);
  }
}

export async function listSpacePostsHandler(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const { spaceId } = req.params as { spaceId: string };
    const { page, limit } = req.query as unknown as {
      page: number;
      limit: number;
    };
    const result = await listSpacePosts({
      spaceId,
      viewerUserId: authUser.id,
      page: Number(page) || 1,
      limit: Number(limit) || 10,
    });
    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  } catch (error) {
    next(error);
  }
}
