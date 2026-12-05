import express, { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  deleteMessageHandler,
  editMessageHandler,
  getMessagesHandler,
  markConversationReadHandler,
  markMessageReadHandler,
  sendMessageHandler,
  sendVoiceMessageHandler,
  streamVoiceMessageHandler,
} from "./messages.controller";
import {
  conversationMessagesParamSchema,
  editMessageSchema,
  listMessagesQuerySchema,
  messageIdParamSchema,
  sendMessageSchema,
  uploadVoiceQuerySchema,
  voiceIdParamSchema,
} from "./messages.validation";

export const conversationMessagesRouter = Router();
conversationMessagesRouter.use(authenticate);

conversationMessagesRouter.get(
  "/:conversationId/messages",
  validate({ params: conversationMessagesParamSchema, query: listMessagesQuerySchema }),
  getMessagesHandler
);

conversationMessagesRouter.post(
  "/:conversationId/messages",
  validate({ params: conversationMessagesParamSchema, body: sendMessageSchema }),
  sendMessageHandler
);

conversationMessagesRouter.post(
  "/:conversationId/voice",
  express.raw({
    type: ["audio/*", "video/webm", "application/octet-stream"],
    limit: "6mb",
  }),
  validate({ params: conversationMessagesParamSchema, query: uploadVoiceQuerySchema }),
  sendVoiceMessageHandler
);

conversationMessagesRouter.patch(
  "/:conversationId/read",
  validate({ params: conversationMessagesParamSchema }),
  markConversationReadHandler
);

export const messagesRouter = Router();
messagesRouter.use(authenticate);

messagesRouter.get(
  "/voice/:voiceId",
  validate({ params: voiceIdParamSchema }),
  streamVoiceMessageHandler
);

messagesRouter.patch(
  "/:messageId",
  validate({ params: messageIdParamSchema, body: editMessageSchema }),
  editMessageHandler
);

messagesRouter.delete(
  "/:messageId",
  validate({ params: messageIdParamSchema }),
  deleteMessageHandler
);

messagesRouter.patch(
  "/:messageId/read",
  validate({ params: messageIdParamSchema }),
  markMessageReadHandler
);
