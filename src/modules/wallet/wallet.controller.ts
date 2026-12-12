import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  creditWallet,
  getWalletSummary,
  listWalletTransactions,
  reviewWithdrawal,
  submitWithdrawal,
} from "./wallet.service";

export const getWalletHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await getWalletSummary(authUser.id);
    res.status(200).json({ success: true, data: result });
  }
);

export const listWalletTransactionsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await listWalletTransactions(
      authUser.id,
      Number(req.query.page ?? 1),
      Number(req.query.limit ?? 20)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const submitWithdrawalHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await submitWithdrawal(authUser.id, req.body);
    res.status(201).json({ success: true, data: result });
  }
);

export const reviewWithdrawalHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await reviewWithdrawal(
      authUser.id,
      String(req.params.withdrawalId),
      req.body.status
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const creditWalletHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const result = await creditWallet(authUser.id, req.body);
    res.status(200).json({ success: true, data: result });
  }
);
