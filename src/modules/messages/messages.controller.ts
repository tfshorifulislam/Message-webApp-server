import { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import {
  deleteMessage,
  editMessage,
  getConversationMessages,
  markConversationAsRead,
  markMessageAsRead,
  sendMessage,
} from "./messages.service";

export const getMessagesHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 30);

  const result = await getConversationMessages(
    conversationId,
    req.user!.id,
    page,
    limit
  );

  res.status(200).json({
    success: true,
    data: result.items,
    pagination: result.pagination,
  });
});

export const sendMessageHandler = asyncHandler(async (req: Request, res: Response) => {
  const conversationId = String(req.params.conversationId);
  const message = await sendMessage(conversationId, req.user!.id, req.body);

  res.status(201).json({
    success: true,
    data: message,
  });
});

export const editMessageHandler = asyncHandler(async (req: Request, res: Response) => {
  const messageId = String(req.params.messageId);
  const updated = await editMessage(messageId, req.user!.id, req.body.content);

  res.status(200).json({
    success: true,
    data: updated,
  });
});

export const deleteMessageHandler = asyncHandler(async (req: Request, res: Response) => {
  const messageId = String(req.params.messageId);
  const deleted = await deleteMessage(messageId, req.user!.id);

  res.status(200).json({
    success: true,
    data: deleted,
  });
});

export const markMessageReadHandler = asyncHandler(async (req: Request, res: Response) => {
  const messageId = String(req.params.messageId);
  const result = await markMessageAsRead(messageId, req.user!.id);

  res.status(200).json({
    success: true,
    data: result,
  });
});

export const markConversationReadHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const conversationId = String(req.params.conversationId);
    const result = await markConversationAsRead(conversationId, req.user!.id);

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);
