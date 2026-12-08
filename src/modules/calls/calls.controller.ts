import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  getActiveCallForUser,
  getConversationCalls,
  getIceServers,
} from "./calls.service";
import { getActiveGroupCallsForUser } from "./group-calls.service";

export const getIceServersHandler = asyncHandler(async (_req: Request, res: Response) => {
    const iceServers = getIceServers();

    res.status(200).json({
      success: true,
      data: { iceServers, },
    });
  }
);

export const getActiveCallHandler = asyncHandler( async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const session = getActiveCallForUser(authUser.id);

    res.status(200).json({
      success: true,
      data: session
        ? {
            id: session.id,
            conversationId: session.conversationId,
            callerId: session.callerId,
            receiverId: session.receiverId,
            callType: session.callType,
            status: session.status,
            startedAt: session.startedAt ? session.startedAt.toISOString() : null,
            caller: session.callerProfile ?? null,
            receiver: session.receiverProfile ?? null,
          }
        : null,
    });
  }
);

export const getActiveGroupCallsHandler = asyncHandler( async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const activeGroupCalls = await getActiveGroupCallsForUser(authUser.id);

    res.status(200).json({
      success: true,
      data: activeGroupCalls,
    });
  }
);

export const listConversationCallsHandler = asyncHandler(async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 20);

    const result = await getConversationCalls(
      conversationId,
      authUser.id,
      page,
      limit
    );

    res.status(200).json({
      success: true,
      data: result.items,
      pagination: result.pagination,
    });
  }
);
