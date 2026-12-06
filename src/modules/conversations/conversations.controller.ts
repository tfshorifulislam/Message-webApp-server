import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  acceptMessageRequest,
  addGroupParticipants,
  createGroupConversation,
  createOrGetPrivateConversation,
  deleteConversationForUser,
  deleteGroupConversation,
  getConversationById,
  getConversationParticipants,
  leaveGroupConversation,
  listUserConversations,
  rejectMessageRequest,
  removeGroupParticipant,
  setConversationArchived,
  setConversationDisappearing,
  setConversationMuted,
  setConversationPinned,
  updateGroupConversation,
  updateGroupParticipantRole,
} from "./conversations.service";

export const listConversationsHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const search = String(req.query.search ?? "");
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 20);

  const result = await listUserConversations(authUser.id, search, page, limit);

  res.status(200).json({
    success: true,
    data: result.items,
    pagination: result.pagination,
  });
});

export const createConversationHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);

  if (req.body.type === "group") {
    const conversation = await createGroupConversation(authUser.id, req.body);

    res.status(201).json({
      success: true,
      created: true,
      data: conversation,
    });
    return;
  }

  const { conversation, created } = await createOrGetPrivateConversation(
    authUser.id,
    req.body
  );

  res.status(created ? 201 : 200).json({
    success: true,
    created,
    data: conversation,
  });
});

export const getConversationHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const conversation = await getConversationById(conversationId, authUser.id);

  res.status(200).json({
    success: true,
    data: conversation,
  });
});

export const updateGroupHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const conversation = await updateGroupConversation(
    conversationId,
    authUser.id,
    req.body
  );

  res.status(200).json({
    success: true,
    data: conversation,
  });
});

export const deleteGroupHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  await deleteGroupConversation(conversationId, authUser.id);

  res.status(200).json({
    success: true,
    message: "Group deleted",
  });
});

export const getParticipantsHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const participants = await getConversationParticipants(conversationId, authUser.id);

  res.status(200).json({
    success: true,
    data: participants,
  });
});

export const addParticipantsHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const participants = await addGroupParticipants(
    conversationId,
    authUser.id,
    req.body.memberIds
  );

  res.status(201).json({
    success: true,
    data: participants,
  });
});

export const removeParticipantHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const userId = String(req.params.userId);
  await removeGroupParticipant(conversationId, authUser.id, userId);

  res.status(200).json({
    success: true,
    message: "Member removed from group",
  });
});

export const updateParticipantRoleHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);
    const userId = String(req.params.userId);
    const participants = await updateGroupParticipantRole(
      conversationId,
      authUser.id,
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
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const result = await leaveGroupConversation(conversationId, authUser.id);

  res.status(200).json({
    success: true,
    data: result,
    message: "Left group",
  });
});

export const deleteConversationForMeHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  await deleteConversationForUser(conversationId, authUser.id);

  res.status(200).json({
    success: true,
    message: "Conversation deleted",
  });
});

export const pinConversationHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  await setConversationPinned(conversationId, authUser.id, req.body.pinned);

  res.status(200).json({
    success: true,
    message: req.body.pinned ? "Conversation pinned" : "Conversation unpinned",
  });
});

export const muteConversationHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  await setConversationMuted(conversationId, authUser.id, req.body.muted);

  res.status(200).json({
    success: true,
    message: req.body.muted ? "Conversation muted" : "Conversation unmuted",
  });
});

export const acceptMessageRequestHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const conversation = await acceptMessageRequest(conversationId, authUser.id);

  res.status(200).json({
    success: true,
    data: conversation,
  });
});

export const rejectMessageRequestHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  await rejectMessageRequest(conversationId, authUser.id);

  res.status(200).json({
    success: true,
    message: "Message request declined",
  });
});


export const archiveConversationHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);
    const archived = Boolean(req.body.archived);

    await setConversationArchived(conversationId, authUser.id, archived);

    res.status(200).json({
      success: true,
      data: { conversationId, archived },
    });
  }
);

export const disappearingConversationHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);
    const ttlSeconds =
      req.body.ttlSeconds === null ? null : Number(req.body.ttlSeconds);

    const data = await setConversationDisappearing(
      conversationId,
      authUser.id,
      ttlSeconds
    );

    res.status(200).json({
      success: true,
      data,
    });
  }
);
