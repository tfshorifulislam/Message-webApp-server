import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  authorizeVoiceCommentUpload,
  createPostComment,
  createVoiceComment,
  deletePostComment,
  listPostCommentReplies,
  listPostComments,
  updatePostComment,
} from "./comments.service";

export const authorizeVoiceCommentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await authorizeVoiceCommentUpload(
      authUser.id,
      String(req.params.postId),
      req.body
    );

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const createVoiceCommentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await createVoiceComment(
      authUser.id,
      String(req.params.postId),
      req.body
    );

    res.status(201).json({
      success: true,
      data: result,
      message: "Voice comment created",
    });
  }
);

export const createPostCommentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await createPostComment(
      authUser.id,
      String(req.params.postId),
      req.body
    );

    res.status(201).json({
      success: true,
      data: result,
      message: "Comment created",
    });
  }
);

export const listPostCommentsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listPostComments(
      authUser.id,
      String(req.params.postId),
      Number(req.query.page ?? 1),
      Number(req.query.limit ?? 10)
    );

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const listPostCommentRepliesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listPostCommentReplies(
      authUser.id,
      String(req.params.postId),
      String(req.params.commentId),
      Number(req.query.page ?? 1),
      Number(req.query.limit ?? 10)
    );

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const updatePostCommentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await updatePostComment(
      authUser.id,
      String(req.params.postId),
      String(req.params.commentId),
      req.body.content
    );

    res.status(200).json({
      success: true,
      data: result,
      message: "Comment updated",
    });
  }
);

export const deletePostCommentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await deletePostComment(
      authUser.id,
      String(req.params.postId),
      String(req.params.commentId)
    );

    res.status(200).json({
      success: true,
      data: result,
      message: "Comment deleted",
    });
  }
);
