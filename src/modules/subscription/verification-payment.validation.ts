import { z } from "zod";

export const verificationPaymentMethodsQuerySchema = z.object({});

export const verificationPaymentRequestsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(10).optional().default(10),
});

export const verificationPaymentRequestIdParamSchema = z.object({
  verificationPaymentRequestId: z
    .string()
    .uuid("Invalid verification payment request ID"),
});

export const createVerificationPaymentRequestSchema = z.object({
  amount: z
    .number({ message: "Amount must be a number" })
    .positive("Amount must be greater than zero")
    .max(10000000, "Amount is too large")
    .optional(),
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

export const reviewVerificationPaymentSchema = z.object({
  status: z.enum(["approved", "rejected"]),
  reason: z.string().trim().max(500).optional(),
});
