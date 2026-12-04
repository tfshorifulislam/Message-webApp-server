import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getActiveCallHandler,
  getActiveGroupCallsHandler,
  getIceServersHandler,
  listConversationCallsHandler,
} from "./calls.controller";
import {
  conversationCallsParamSchema,
  listCallsQuerySchema,
} from "./calls.validation";

export const callsRouter = Router();
callsRouter.use(authenticate);
callsRouter.get("/ice-servers", getIceServersHandler);
callsRouter.get("/active", getActiveCallHandler);
callsRouter.get("/group/active", getActiveGroupCallsHandler);

export const conversationCallsRouter = Router();
conversationCallsRouter.use(authenticate);
conversationCallsRouter.get(
  "/:conversationId/calls",
  validate({
    params: conversationCallsParamSchema,
    query: listCallsQuerySchema,
  }),
  listConversationCallsHandler
);
