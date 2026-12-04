import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  createConversationHandler,
  getConversationHandler,
  getParticipantsHandler,
  listConversationsHandler,
  pinConversationHandler,
} from "./conversations.controller";
import {
  conversationIdParamSchema,
  createConversationSchema,
  listConversationsQuerySchema,
  pinConversationSchema,
} from "./conversations.validation";

const router = Router();

router.use(authenticate);

router.get(
  "/",
  validate({ query: listConversationsQuerySchema }),
  listConversationsHandler
);

router.post(
  "/",
  validate({ body: createConversationSchema }),
  createConversationHandler
);

router.get(
  "/:conversationId",
  validate({ params: conversationIdParamSchema }),
  getConversationHandler
);

router.get(
  "/:conversationId/participants",
  validate({ params: conversationIdParamSchema }),
  getParticipantsHandler
);

router.patch(
  "/:conversationId/pin",
  validate({ params: conversationIdParamSchema, body: pinConversationSchema }),
  pinConversationHandler
);

export default router;
