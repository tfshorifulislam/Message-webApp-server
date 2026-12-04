import { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import {
  createOrGetPrivateConversation,
  getConversationById,
  getConversationParticipants,
  listUserConversations,
  setConversationPinned,
} from "./conversations.service";

export const listConversationsHandler = asyncHandler(async (req: Request, res: Response) => {
  const search = String(req.query.search ?? "");
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 20);

  const result = await listUserConversations(req.user!.id, search, page, limit);

  res.status(200).json({
    success: true,
    data: result.items,
    pagination: result.pagination,
  });
});

export const createConversationHandler = asyncHandler(async (req: Request, res: Response) => {
  const { conversation, created } = await createOrGetPrivateConversation(
    req.user!.id,
    req.body
  );

  res.status(created ? 201 : 200).json({
    success: true,
    created,
    data: conversation,
  });
});

export const getConversationHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  const conversation = await getConversationById(conversationId, req.user!.id);

  res.status(200).json({
    success: true,
    data: conversation,
  });
});

export const getParticipantsHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  const participants = await getConversationParticipants(conversationId, req.user!.id);

  res.status(200).json({
    success: true,
    data: participants,
  });
});

export const pinConversationHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  await setConversationPinned(conversationId, req.user!.id, req.body.pinned);

  res.status(200).json({
    success: true,
    message: req.body.pinned ? "Conversation pinned" : "Conversation unpinned",
  });
});
