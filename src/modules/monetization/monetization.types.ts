export type MonetizationRequestStatus = "pending" | "approved" | "rejected";

export interface MonetizationCriterion {
  key: "followers" | "account_age" | "verified";
  label: string;
  current: number;
  required: number;
  met: boolean;
}

export interface MonetizationEligibility {
  followers: number;
  requiredFollowers: number;
  accountAgeDays: number;
  requiredAccountAgeDays: number;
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
