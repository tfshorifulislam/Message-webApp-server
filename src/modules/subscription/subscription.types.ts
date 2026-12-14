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
  isActive: boolean;
  daysRemaining: number;
}

export interface PurchaseSubscriptionResult {
  status: SubscriptionStatus;
  expiresAt: string;
  balance: number;
  balancePoisha: number;
  transactionId: string;
  isRenewal: boolean;
}
