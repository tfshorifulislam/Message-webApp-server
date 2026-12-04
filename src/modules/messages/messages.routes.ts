import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  deleteMessageHandler,
  editMessageHandler,
  getMessagesHandler,
  markConversationReadHandler,
  markMessageReadHandler,
  sendMessageHandler,
} from "./messages.controller";
import {
  conversationMessagesParamSchema,
  editMessageSchema,
  listMessagesQuerySchema,
  messageIdParamSchema,
  sendMessageSchema,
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

conversationMessagesRouter.patch(
  "/:conversationId/read",
  validate({ params: conversationMessagesParamSchema }),
  markConversationReadHandler
);

export const messagesRouter = Router();
messagesRouter.use(authenticate);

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
