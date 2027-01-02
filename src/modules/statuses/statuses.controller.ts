import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  createRepost,
  listUserReposts,
  undoRepost,
} from "./reposts.helper";
import {
  listSavedStatuses,
  saveStatus,
  unsaveStatus,
} from "./saved-posts.helper";
import {
  authorizeAudioStatusUpload,
  authorizeVideoStatusUpload,
  createAudioStatus,
  createImageStatus,
  createTextStatus,
  createVideoStatus,
  deleteOwnStatus,
  editOwnStatusCaption,
  getStatusById,
  getStatusImageData,
  listMyStatuses,
  listPublicStatuses,
  sharePublicStatus,
  toggleStatusLoveReaction,
} from "./statuses.service";

export const createTextStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const status = await createTextStatus(authUser.id, req.body);

    res.status(201).json({
      success: true,
      data: status,
    });
  }
);

export const createImageStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const fileBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const fileName = String(req.query.fileName || "status");
    const caption =
      typeof req.query.caption === "string" ? req.query.caption : undefined;
    const spaceId =
      typeof req.query.spaceId === "string" && req.query.spaceId.length > 0
        ? req.query.spaceId
        : null;

    const status = await createImageStatus(authUser.id, {
      fileBuffer,
      fileName,
      mimeType: String(req.headers["content-type"] || ""),
      caption,
      spaceId,
    });

    res.status(201).json({
      success: true,
      data: status,
    });
  }
);

export const listPublicStatusesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const page = Number(req.query.page || 1);
  const limit = Number(req.query.limit || 10);
  const userId =
      typeof req.query.userId === "string" && req.query.userId.length > 0
        ? req.query.userId
        : undefined;
    const excludeMine = String(req.query.excludeMine) === "true";
    const type =
      req.query.type === "text" ||
      req.query.type === "image" ||
      req.query.type === "video" ||
      req.query.type === "audio"
        ? req.query.type
        : undefined;

    const result = await listPublicStatuses({
      page,
      limit,
      userId,
      type,
      excludeUserId: !userId && excludeMine ? authUser.id : undefined,
      viewerUserId: authUser.id,
    });

    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  }
);

export const listMyStatusesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 20));
    const result = await listMyStatuses(authUser.id, { page, limit });

    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  }
);

export const getStatusByIdHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = String(req.params.statusId);
    const status = await getStatusById(statusId, authUser.id);

    res.status(200).json({
      success: true,
      data: status,
    });
  }
);

export const getStatusImageHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = String(req.params.statusId);
    const image = await getStatusImageData(statusId, authUser.id);

    if (image.redirectUrl) {
      res.redirect(302, image.redirectUrl);
      return;
    }

    res.setHeader("Content-Type", image.mimeType);
    res.setHeader("Content-Length", String(image.data.length));
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).send(image.data);
  }
);

export const deleteStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = String(req.params.statusId);
    const result = await deleteOwnStatus(statusId, authUser.id);

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const editStatusCaptionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = String(req.params.statusId);
    const result = await editOwnStatusCaption(statusId, authUser.id, req.body);

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const shareStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = String(req.params.statusId);
    const result = await sharePublicStatus(
      statusId,
      authUser.id,
      req.body.conversationIds
    );

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const toggleStatusReactionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = String(req.params.statusId);
    const desiredReacted =
      typeof req.body?.reacted === "boolean" ? req.body.reacted : undefined;
    const result = await toggleStatusLoveReaction(
      statusId,
      authUser.id,
      desiredReacted
    );

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const authorizeVideoStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await authorizeVideoStatusUpload(authUser.id, req.body);
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const createVideoStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const status = await createVideoStatus(authUser.id, req.body);
    res.status(201).json({
      success: true,
      data: status,
    });
  }
);

export const authorizeAudioStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await authorizeAudioStatusUpload(authUser.id, req.body);
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const createAudioStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const status = await createAudioStatus(authUser.id, req.body);
    res.status(201).json({
      success: true,
      data: status,
    });
  }
);

export const saveStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = req.params.statusId as string;
    const result = await saveStatus(statusId, authUser.id);
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const unsaveStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = req.params.statusId as string;
    const result = await unsaveStatus(statusId, authUser.id);
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const listSavedStatusesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const page = Number(req.query.page ?? 1) || 1;
    const limit = Number(req.query.limit ?? 20) || 20;
    const result = await listSavedStatuses(authUser.id, { page, limit });
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const repostStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = req.params.statusId as string;
    const quoteText =
      typeof req.body?.quoteText === "string" ? req.body.quoteText : undefined;
    const result = await createRepost(statusId, authUser.id, { quoteText });
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const quoteRepostStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = req.params.statusId as string;
    const quoteText = String(req.body?.quoteText ?? "");
    const result = await createRepost(statusId, authUser.id, {
      quoteText,
      requireQuote: true,
    });
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const undoRepostStatusHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const statusId = req.params.statusId as string;
    const result = await undoRepost(statusId, authUser.id);
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const listRepostsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const page = Number(req.query.page ?? 1) || 1;
    const limit = Number(req.query.limit ?? 20) || 20;
    const targetUserId =
      typeof req.query.userId === "string" && req.query.userId.trim()
        ? req.query.userId.trim()
        : authUser.id;
    const result = await listUserReposts(authUser.id, targetUserId, {
      page,
      limit,
    });
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);
