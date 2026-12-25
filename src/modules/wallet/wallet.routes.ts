import { Router } from "express";
import { requireAdmin } from "../../middleware/admin.middleware";
import { authenticate } from "../../middleware/auth.middleware";
import {
  walletDepositRateLimiter,
  walletWithdrawalRateLimiter,
} from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  creditWalletHandler,
  getWalletHandler,
  listWalletTransactionsHandler,
  reviewWithdrawalHandler,
  submitWithdrawalHandler,
} from "./wallet.controller";
import {
  createDepositRequestHandler,
  getDepositRequestByIdHandler,
  listDepositPaymentMethodsHandler,
  listDepositRequestsHandler,
} from "./wallet.deposit.controller";
import {
  createDepositRequestSchema,
  depositPaymentMethodsQuerySchema,
  depositRequestIdParamSchema,
  depositRequestsQuerySchema,
} from "./wallet.deposit.validation";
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
  walletWithdrawalRateLimiter,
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

router.get(
  "/deposit/payment-methods",
  validate({ query: depositPaymentMethodsQuerySchema }),
  listDepositPaymentMethodsHandler
);

router.post(
  "/deposit/requests",
  walletDepositRateLimiter,
  validate({ body: createDepositRequestSchema }),
  createDepositRequestHandler
);

router.get(
  "/deposit/requests",
  validate({ query: depositRequestsQuerySchema }),
  listDepositRequestsHandler
);

router.get(
  "/deposit/requests/:depositRequestId",
  validate({ params: depositRequestIdParamSchema }),
  getDepositRequestByIdHandler
);

export default router;
