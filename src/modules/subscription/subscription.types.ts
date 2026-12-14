export type SubscriptionPlan = "verified_creator";

export type SubscriptionStatus = "active" | "expired";

export interface SubscriptionPlanInfo {
  plan: SubscriptionPlan;
  label: string;
  amount: number; // BDT
  amountPoisha: number;
  days: number;
  currency: "BDT";
}

export interface SubscriptionStatusResult {
  plan: SubscriptionPlan | null;
  status: SubscriptionStatus;
  expiresAt: string | null;
  /** `users.verified_until` — the badge expiry timestamp. Kept in sync
   * with `expiresAt` by every activation path; expired values are
   * returned as-is so clients can show the expired state. */
  verifiedUntil: string | null;
  isActive: boolean;
  daysRemaining: number;
}

export interface PurchaseSubscriptionResult {
  status: SubscriptionStatus;
  expiresAt: string;
  verifiedUntil: string;
  balance: number;
  balancePoisha: number;
  transactionId: string;
  isRenewal: boolean;
}
