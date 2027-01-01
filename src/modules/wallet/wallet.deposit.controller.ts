import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  approveDepositRequest,
  createDepositRequest,
  getDepositRequestById,
  listDepositPaymentMethods,
  listDepositRequests,
  rejectDepositRequest,
} from "./wallet.deposit.service";

export const listDepositPaymentMethodsHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    const result = await listDepositPaymentMethods();
    res.status(200).json({ success: true, data: result });
  }
);

export const createDepositRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await createDepositRequest(authUser.id, req.body);
    res.status(201).json({ success: true, data: result });
  }
);

export const listDepositRequestsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listDepositRequests(
      authUser.id,
      Number(req.query.page ?? 1),
      Number(req.query.limit ?? 10)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const getDepositRequestByIdHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getDepositRequestById(
      authUser.id,
      String(req.params.depositRequestId)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const reviewDepositRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const depositRequestId = String(req.params.depositRequestId);
    const { status, reason } = req.body as {
      status: "approved" | "rejected";
      reason?: string;
    };
    const result =
      status === "approved"
        ? await approveDepositRequest(authUser.id, depositRequestId)
        : await rejectDepositRequest(
            authUser.id,
            depositRequestId,
            reason ?? ""
          );
    res.status(200).json({ success: true, data: result });
  }
);
