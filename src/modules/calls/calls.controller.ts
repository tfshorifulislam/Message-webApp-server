import { Request, Response } from "express";
import { getSocketIO } from "../../sockets/io";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import { sendCallEndedPushToUsers } from "../notifications/push.service";
import {
  finalizeCall,
  getActiveCallForUser,
  getCallRecordForParticipant,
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
    const limit = Number(req.query.limit ?? 10);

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

export const rejectCallHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const callId = String(req.params.callId);

  const finalized = await finalizeCall(callId, authUser.id, "rejected");
  if (!finalized) {
    const existing = await getCallRecordForParticipant(callId, authUser.id);
    if (!existing) {
      res.status(404).json({
        success: false,
        error: "Call not found",
      });
      return;
    }

    res.status(200).json({
      success: true,
      data: existing,
      alreadyEnded: true,
    });
    return;
  }

  const eventPayload = {
    callId,
    conversationId: finalized.session.conversationId,
    call: finalized.call,
    rejectedBy: authUser.id,
  };
  const io = getSocketIO();
  io?.to(`user:${finalized.session.callerId}`).emit("call:rejected", eventPayload);
  io?.to(`user:${finalized.session.receiverId}`).emit("call:rejected", eventPayload);

  void sendCallEndedPushToUsers([finalized.session.receiverId], {
    callId,
    conversationId: finalized.session.conversationId,
    reason: "rejected",
  });

  res.status(200).json({
    success: true,
    data: finalized.call,
    alreadyEnded: false,
  });
});
