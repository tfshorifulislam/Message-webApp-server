import { Router } from "express";
import { requireAdmin } from "../../middleware/admin.middleware";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  creditWalletHandler,
  getWalletHandler,
  listWalletTransactionsHandler,
  reviewWithdrawalHandler,
  submitWithdrawalHandler,
} from "./wallet.controller";
import {
  adminCreditSchema,
  reviewWithdrawalSchema,
  submitWithdrawalSchema,
  walletTransactionsQuerySchema,
  withdrawalIdParamSchema,
} from "./wallet.validation";

const router = Router();

router.use(authenticate);

router.get("/me", getWalletHandler);

router.get(
  "/transactions",
  validate({ query: walletTransactionsQuerySchema }),
  listWalletTransactionsHandler
);

router.post(
  "/withdrawals",
  validate({ body: submitWithdrawalSchema }),
  submitWithdrawalHandler
);

router.patch(
  "/withdrawals/:withdrawalId",
  requireAdmin,
  validate({
    params: withdrawalIdParamSchema,
    body: reviewWithdrawalSchema,
  }),
  reviewWithdrawalHandler
);

router.post(
  "/admin/credits",
  requireAdmin,
  validate({ body: adminCreditSchema }),
  creditWalletHandler
);

export default router;
