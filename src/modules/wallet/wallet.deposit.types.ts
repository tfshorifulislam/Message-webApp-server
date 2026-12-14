export type DepositPaymentMethod = "bkash" | "nagad";

export type DepositRequestStatus = "pending" | "approved" | "rejected";

export interface DepositPaymentMethodInfo {
  paymentMethod: DepositPaymentMethod;
  label: string;
  receiverNumber: string;
  accountType: string;
  instructions: string | null;
  /** Minimum deposit in BDT, or null when unconfigured. */
  minAmount: number | null;
  /** Maximum deposit in BDT, or null when unconfigured. */
  maxAmount: number | null;
}

export interface DepositRequest {
  id: string;
  /** Amount in BDT. */
  amount: number;
  amountPoisha: number;
  paymentMethod: DepositPaymentMethod;
  transactionId: string;
  status: DepositRequestStatus;
  rejectionReason: string | null;
  verifiedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateDepositInput {
  /** Amount in BDT. */
  amount: number;
  paymentMethod: DepositPaymentMethod;
  transactionId: string;
}

export interface PaginatedDepositRequests {
  items: DepositRequest[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
