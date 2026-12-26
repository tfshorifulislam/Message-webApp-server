import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  getPreKeyBundlesForUser,
  listOwnDevices,
  registerDevice,
  replenishDevicePreKeys,
  revokeDevice,
  setPrimaryDevice,
} from "./e2ee.service";

export const registerDeviceHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const device = await registerDevice(authUser.id, req.body);
    res.status(201).json({ success: true, data: device });
  }
);

export const listDevicesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const devices = await listOwnDevices(authUser.id);
    res.status(200).json({ success: true, data: devices });
  }
);

export const replenishPreKeysHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const deviceId = Number(req.params.deviceId);
    const data = await replenishDevicePreKeys(authUser.id, deviceId, req.body);
    res.status(200).json({ success: true, data });
  }
);

export const revokeDeviceHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const deviceId = Number(req.params.deviceId);
    const data = await revokeDevice(authUser.id, deviceId);
    res.status(200).json({ success: true, data });
  }
);

export const setPrimaryDeviceHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const deviceId = Number(req.params.deviceId);
    const confirmTransfer = Boolean(req.body?.confirmTransfer);
    const data = await setPrimaryDevice(authUser.id, deviceId, confirmTransfer);
    res.status(200).json({ success: true, data });
  }
);

export const getUserPreKeyBundlesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const userId = String(req.params.userId);
    const specificDeviceId = req.query.deviceId
      ? Number(req.query.deviceId)
      : undefined;
    const consumePreKey = req.query.consume !== "false";
    const bundles = await getPreKeyBundlesForUser(
      userId,
      specificDeviceId,
      consumePreKey,
      authUser.id
    );
    res.status(200).json({ success: true, data: bundles });
  }
);
