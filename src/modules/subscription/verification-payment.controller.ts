import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  approveVerificationPayment,
  createVerificationPaymentRequest,
  getVerificationPaymentRequestById,
  listVerificationPaymentMethods,
  listVerificationPaymentRequests,
  rejectVerificationPayment,
} from "./verification-payment.service";

export const getVerificationPaymentMethodsHandler = asyncHandler(
  async (_req: Request, res: Response) => {
    const result = await listVerificationPaymentMethods();
    res.status(200).json({ success: true, data: result });
  }
);

export const createVerificationPaymentRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await createVerificationPaymentRequest(authUser.id, req.body);
    res.status(201).json({ success: true, data: result });
  }
);

export const listVerificationPaymentRequestsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listVerificationPaymentRequests(
      authUser.id,
      Number(req.query.page ?? 1),
      Number(req.query.limit ?? 10)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const getVerificationPaymentRequestHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getVerificationPaymentRequestById(
      authUser.id,
      String(req.params.verificationPaymentRequestId)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const reviewVerificationPaymentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const verificationPaymentRequestId = String(
      req.params.verificationPaymentRequestId
    );
    const { status, reason } = req.body as {
      status: "approved" | "rejected";
      reason?: string;
    };
    const result =
      status === "approved"
        ? await approveVerificationPayment(
            authUser.id,
            verificationPaymentRequestId
          )
        : await rejectVerificationPayment(
            authUser.id,
            verificationPaymentRequestId,
            reason ?? ""
          );
    res.status(200).json({ success: true, data: result });
  }
);
