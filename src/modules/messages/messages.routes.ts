import express, { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  authorizeDirectAttachmentHandler,
  deleteMessageHandler,
  downloadAttachmentHandler,
  editMessageHandler,
  finalizeDirectAttachmentHandler,
  forwardMessageHandler,
  getMessagesHandler,
  listStarredMessagesHandler,
  markConversationReadHandler,
  markMessageReadHandler,
  pinMessageHandler,
  removeReactionHandler,
  sendAttachmentMessageHandler,
  sendMessageHandler,
  sendVoiceMessageHandler,
  starMessageHandler,
  streamVoiceMessageHandler,
  toggleReactionHandler,
  unstarMessageHandler,
  uploadAttachmentHandler,
} from "./messages.controller";
import {
  attachmentIdParamSchema,
  authorizeDirectAttachmentSchema,
  conversationMessagesParamSchema,
  editMessageSchema,
  finalizeDirectAttachmentSchema,
  forwardMessageBodySchema,
  listMessagesQuerySchema,
  messageIdParamSchema,
  pinMessageBodySchema,
  reactionBodySchema,
  sendMessageSchema,
  uploadAttachmentQuerySchema,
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
    limit: "11mb",
  }),
  validate({ params: conversationMessagesParamSchema, query: uploadVoiceQuerySchema }),
  sendVoiceMessageHandler
);

conversationMessagesRouter.post(
  "/:conversationId/attachments/authorize",
  validate({
    params: conversationMessagesParamSchema,
    body: authorizeDirectAttachmentSchema,
  }),
  authorizeDirectAttachmentHandler
);

conversationMessagesRouter.post(
  "/:conversationId/attachments/finalize",
  validate({
    params: conversationMessagesParamSchema,
    body: finalizeDirectAttachmentSchema,
  }),
  finalizeDirectAttachmentHandler
);

conversationMessagesRouter.post(
  "/:conversationId/attachments/upload",
  express.raw({
    type: ["image/*", "application/*", "text/*", "video/*", "audio/*"],
    limit: "26mb",
  }),
  validate({
    params: conversationMessagesParamSchema,
    query: uploadAttachmentQuerySchema,
  }),
  uploadAttachmentHandler
);

conversationMessagesRouter.post(
  "/:conversationId/attachments",
  express.raw({
    type: ["image/*", "application/*", "text/*", "video/*", "audio/*"],
    limit: "26mb",
  }),
  validate({
    params: conversationMessagesParamSchema,
    query: uploadAttachmentQuerySchema,
  }),
  sendAttachmentMessageHandler
);

conversationMessagesRouter.patch(
  "/:conversationId/read",
  validate({ params: conversationMessagesParamSchema }),
  markConversationReadHandler
);

export const messagesRouter = Router();
messagesRouter.use(authenticate);

messagesRouter.get("/starred", listStarredMessagesHandler);

messagesRouter.get(
  "/voice/:voiceId",
  validate({ params: voiceIdParamSchema }),
  streamVoiceMessageHandler
);

messagesRouter.get(
  "/attachments/:attachmentId",
  validate({ params: attachmentIdParamSchema }),
  downloadAttachmentHandler
);

messagesRouter.post(
  "/:messageId/reactions",
  validate({ params: messageIdParamSchema, body: reactionBodySchema }),
  toggleReactionHandler
);

messagesRouter.delete(
  "/:messageId/reactions",
  validate({ params: messageIdParamSchema, body: reactionBodySchema }),
  removeReactionHandler
);

messagesRouter.patch(
  "/:messageId/pin",
  validate({ params: messageIdParamSchema, body: pinMessageBodySchema }),
  pinMessageHandler
);

messagesRouter.post(
  "/:messageId/star",
  validate({ params: messageIdParamSchema }),
  starMessageHandler
);

messagesRouter.delete(
  "/:messageId/star",
  validate({ params: messageIdParamSchema }),
  unstarMessageHandler
);

messagesRouter.post(
  "/:messageId/forward",
  validate({ params: messageIdParamSchema, body: forwardMessageBodySchema }),
  forwardMessageHandler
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
