import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  endActivitySession,
  getMonetizationEligibility,
  getMyMonetizationRequest,
  recordActivityHeartbeat,
  reviewMonetizationRequest,
  startActivitySession,
  submitMonetizationRequest,
} from "./monetization.service";

export const getMonetizationEligibilityHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getMonetizationEligibility(authUser.id);
    res.status(200).json({ success: true, data: result });
  }
);

export const submitMonetizationRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await submitMonetizationRequest(authUser.id);
    res.status(201).json({ success: true, data: result });
  }
);

export const getMyMonetizationRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getMyMonetizationRequest(authUser.id);
    res.status(200).json({ success: true, data: result });
  }
);

export const reviewMonetizationRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await reviewMonetizationRequest(
      authUser.id,
      String(req.params.requestId),
      req.body.status
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const startActivitySessionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await startActivitySession(authUser.id);
    res.status(201).json({ success: true, data: result });
  }
);

export const recordActivityHeartbeatHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await recordActivityHeartbeat(authUser.id, {
      sessionId: req.body.sessionId,
      sequence: req.body.sequence,
      interactive: req.body.interactive,
    });
    res.status(200).json({ success: true, data: result });
  }
);

export const endActivitySessionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await endActivitySession(authUser.id, {
      sessionId: req.body.sessionId,
      sequence: req.body.sequence,
      interactive: req.body.interactive,
    });
    res.status(200).json({ success: true, data: result });
  }
);
