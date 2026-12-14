export type MonetizationRequestStatus = "pending" | "approved" | "rejected";

export interface MonetizationCriterion {
  key: "mutuals" | "account_age" | "reels" | "verified";
  label: string;
  current: number;
  required: number;
  met: boolean;
}

export interface MonetizationEligibility {
  mutuals: number;
  requiredMutuals: number;
  accountAgeDays: number;
  requiredAccountAgeDays: number;
  reelCount: number;
  requiredReelCount: number;
  isVerified: boolean;
  eligible: boolean;
  criteria: MonetizationCriterion[];
}

export interface MonetizationRequest {
  id: string;
  userId: string;
  status: MonetizationRequestStatus;
  criteriaSnapshot: MonetizationEligibility;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}
