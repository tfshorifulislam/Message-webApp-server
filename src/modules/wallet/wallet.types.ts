export type WithdrawalMethod = "bkash" | "nagad" | "bank";
export type WithdrawalStatus = "pending" | "approved" | "rejected";
export type WalletTransactionKind = "credit" | "debit";
export type WalletTransactionCategory =
  | "withdrawal"
  | "refund"
  | "admin_credit"
  | "ad_campaign"
  | "subscription"
  | "deposit";
export type WalletTransactionStatus =
  | "pending"
  | "completed"
  | "rejected"
  | "failed";

export interface WalletSummary {
  /** Integer poisha (100 = ৳1). */
  balancePoisha: number;
  /** Balance in BDT for display. */
  balance: number;
  currency: "BDT";
}

export interface WalletTransaction {
  id: string;
  kind: WalletTransactionKind;
  category: WalletTransactionCategory;
  title: string;
  /** Amount in BDT (always positive; direction comes from `kind`). */
  amount: number;
  amountPoisha: number;
  balanceAfter: number;
  status: WalletTransactionStatus;
  method: WithdrawalMethod | null;
  accountMasked: string | null;
  note: string | null;
  createdAt: string;
}

export interface WithdrawalRequest {
  id: string;
  method: WithdrawalMethod;
  /** Amount in BDT. */
  amount: number;
  amountPoisha: number;
  status: WithdrawalStatus;
  accountMasked: string;
  reviewedAt: string | null;
  createdAt: string;
}

export interface SubmitWithdrawalInput {
  method: WithdrawalMethod;
  /** Amount in BDT. */
  amount: number;
  accountNumber: string;
}

export interface AdminCreditInput {
  userId: string;
  /** Amount in BDT. */
  amount: number;
  note?: string;
}
