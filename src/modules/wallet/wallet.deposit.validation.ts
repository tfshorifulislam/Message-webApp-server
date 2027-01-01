import { z } from "zod";

export const depositPaymentMethodsQuerySchema = z.object({});

export const depositRequestsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(10).optional().default(10),
});

export const depositRequestIdParamSchema = z.object({
  depositRequestId: z.string().uuid("Invalid deposit request ID"),
});

export const createDepositRequestSchema = z.object({
  amount: z
    .number({ message: "Amount is required" })
    .positive("Amount must be greater than zero")
    .max(10000000, "Amount is too large"),
  paymentMethod: z.enum(["bkash", "nagad"], {
    message: "Select a payment method",
  }),
  transactionId: z
    .string({ message: "Transaction ID is required" })
    .trim()
    .min(6, "Transaction ID is too short")
    .max(80, "Transaction ID is too long")
    .regex(
      /^[A-Za-z0-9\s-]+$/,
      "Transaction ID contains invalid characters"
    ),
});

export const reviewDepositRequestSchema = z.object({
  status: z.enum(["approved", "rejected"]),
  reason: z.string().trim().max(500).optional(),
});
