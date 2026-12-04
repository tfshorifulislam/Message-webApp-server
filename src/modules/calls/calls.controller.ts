import { Request, Response } from "express";
import { asyncHandler } from "../../utils/async-handler";
import {
  getActiveCallForUser,
  getConversationCalls,
  getIceServers,
} from "./calls.service";

export const getIceServersHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    const iceServers = getIceServers();

    res.status(200).json({
      success: true,
      data: {
        iceServers,
      },
    });
  }
);

export const getActiveCallHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const session = getActiveCallForUser(req.user!.id);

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
          }
        : null,
    });
  }
);

export const listConversationCallsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const conversationId = String(req.params.conversationId);
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 20);

    const result = await getConversationCalls(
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
  }
);
