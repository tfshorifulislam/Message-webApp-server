import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  acceptMessageRequestHandler,
  addParticipantsHandler,
  createConversationHandler,
  deleteConversationForMeHandler,
  deleteGroupHandler,
  getConversationHandler,
  getParticipantsHandler,
  leaveGroupHandler,
  listConversationsHandler,
  muteConversationHandler,
  pinConversationHandler,
  rejectMessageRequestHandler,
  removeParticipantHandler,
  updateGroupHandler,
  updateParticipantRoleHandler,
} from "./conversations.controller";
import {
  addParticipantsSchema,
  conversationIdParamSchema,
  createConversationSchema,
  listConversationsQuerySchema,
  muteConversationSchema,
  participantUserIdParamSchema,
  pinConversationSchema,
  updateGroupSchema,
  updateParticipantRoleSchema,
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

router.patch(
  "/:conversationId",
  validate({ params: conversationIdParamSchema, body: updateGroupSchema }),
  updateGroupHandler
);

router.delete(
  "/:conversationId",
  validate({ params: conversationIdParamSchema }),
  deleteGroupHandler
);

router.get(
  "/:conversationId/participants",
  validate({ params: conversationIdParamSchema }),
  getParticipantsHandler
);

router.post(
  "/:conversationId/participants",
  validate({ params: conversationIdParamSchema, body: addParticipantsSchema }),
  addParticipantsHandler
);

router.delete(
  "/:conversationId/participants/:userId",
  validate({ params: participantUserIdParamSchema }),
  removeParticipantHandler
);

router.patch(
  "/:conversationId/participants/:userId/role",
  validate({
    params: participantUserIdParamSchema,
    body: updateParticipantRoleSchema,
  }),
  updateParticipantRoleHandler
);

router.post(
  "/:conversationId/leave",
  validate({ params: conversationIdParamSchema }),
  leaveGroupHandler
);

router.delete(
  "/:conversationId/for-me",
  validate({ params: conversationIdParamSchema }),
  deleteConversationForMeHandler
);

router.patch(
  "/:conversationId/pin",
  validate({ params: conversationIdParamSchema, body: pinConversationSchema }),
  pinConversationHandler
);

router.patch(
  "/:conversationId/mute",
  validate({ params: conversationIdParamSchema, body: muteConversationSchema }),
  muteConversationHandler
);

router.post(
  "/:conversationId/request/accept",
  validate({ params: conversationIdParamSchema }),
  acceptMessageRequestHandler
);

router.post(
  "/:conversationId/request/reject",
  validate({ params: conversationIdParamSchema }),
  rejectMessageRequestHandler
);

export default router;
