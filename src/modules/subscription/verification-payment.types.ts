import type { DepositPaymentMethod } from "../wallet/wallet.deposit.types";

export type VerificationPaymentStatus = "pending" | "approved" | "rejected";

export interface VerificationPaymentRequest {
  id: string;
  /** Amount in BDT (always the fixed ৳150 verification price). */
  amount: number;
  amountPoisha: number;
  paymentMethod: DepositPaymentMethod;
  transactionId: string;
  status: VerificationPaymentStatus;
  rejectionReason: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateVerificationPaymentInput {
  paymentMethod: DepositPaymentMethod;
  transactionId: string;
  /** Optional client-sent amount in BDT. When present it must equal the
   * fixed ৳150 price; the stored/activated amount is always server-set. */
  amount?: number;
}

export interface PaginatedVerificationPaymentRequests {
  items: VerificationPaymentRequest[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
