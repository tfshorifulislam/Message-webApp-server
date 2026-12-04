import { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import {
  addGroupParticipants,
  createGroupConversation,
  createOrGetPrivateConversation,
  deleteGroupConversation,
  getConversationById,
  getConversationParticipants,
  leaveGroupConversation,
  listUserConversations,
  removeGroupParticipant,
  setConversationPinned,
  updateGroupConversation,
  updateGroupParticipantRole,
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
  if (req.body.type === "group") {
    const conversation = await createGroupConversation(req.user!.id, req.body);

    res.status(201).json({
      success: true,
      created: true,
      data: conversation,
    });
    return;
  }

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

export const updateGroupHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  const conversation = await updateGroupConversation(
    conversationId,
    req.user!.id,
    req.body
  );

  res.status(200).json({
    success: true,
    data: conversation,
  });
});

export const deleteGroupHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  await deleteGroupConversation(conversationId, req.user!.id);

  res.status(200).json({
    success: true,
    message: "Group deleted",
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

export const addParticipantsHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  const participants = await addGroupParticipants(
    conversationId,
    req.user!.id,
    req.body.memberIds
  );

  res.status(201).json({
    success: true,
    data: participants,
  });
});

export const removeParticipantHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  const userId = String(req.params.userId);
  await removeGroupParticipant(conversationId, req.user!.id, userId);

  res.status(200).json({
    success: true,
    message: "Member removed from group",
  });
});

export const updateParticipantRoleHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const conversationId = String(req.params.conversationId);
    const userId = String(req.params.userId);
    const participants = await updateGroupParticipantRole(
      conversationId,
      req.user!.id,
      userId,
      req.body.role
    );

    res.status(200).json({
      success: true,
      data: participants,
    });
  }
);

export const leaveGroupHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  const result = await leaveGroupConversation(conversationId, req.user!.id);

  res.status(200).json({
    success: true,
    data: result,
    message: "Left group",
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
