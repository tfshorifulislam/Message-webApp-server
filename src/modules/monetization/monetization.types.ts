export type MonetizationRequestStatus = "pending" | "approved" | "rejected";

export interface MonetizationCriterion {
  key: "mutuals" | "account_age" | "videos" | "active_user";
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
  videoCount: number;
  requiredVideoCount: number;
  isActiveUser: boolean;
  /** 0..1 progress toward the activity threshold. */
  activeUserProgress: number;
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
