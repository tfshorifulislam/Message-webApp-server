import { z } from "zod";

export const withdrawalIdParamSchema = z.object({
  withdrawalId: z.string().uuid("Invalid withdrawal ID"),
});

export const walletTransactionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

export const submitWithdrawalSchema = z.object({
  method: z.enum(["bkash", "nagad", "bank"]),
  amount: z
    .number({ message: "Amount is required" })
    .positive("Amount must be greater than zero")
    .max(1000000, "Amount is too large"),
  accountNumber: z
    .string()
    .trim()
    .min(1, "Account number is required")
    .max(40, "Account number is too long"),
});

export const reviewWithdrawalSchema = z.object({
  status: z.enum(["approved", "rejected"]),
});

export const adminCreditSchema = z.object({
  userId: z.string().uuid("Invalid user ID"),
  amount: z
    .number({ message: "Amount is required" })
    .positive("Amount must be greater than zero")
    .max(10000000, "Amount is too large"),
  note: z.string().trim().max(200).optional(),
});
