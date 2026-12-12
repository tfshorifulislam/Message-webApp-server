export type MonetizationRequestStatus = "pending" | "approved" | "rejected";

export type ActivitySessionStatus = "open" | "ended" | "superseded";

export interface MonetizationCriterion {
  key: "mutuals" | "account_age" | "videos" | "active_days";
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
  /** Qualifying active days inside the trailing window (display as `Active Days: X/10`). */
  activeDays: number;
  requiredActiveDays: number;
  /** Trailing window length in UTC calendar days, today included. */
  activeDaysWindowDays: number;
  /** Server-credited foreground seconds needed for one day to qualify. */
  activeDayRequiredSeconds: number;
  /** 0..1 progress toward the required active-day count. */
  activeDaysProgress: number;
  /** Server-credited foreground seconds accumulated today (UTC). */
  todayActiveSeconds: number;
  /** Whether today has already reached the daily threshold. */
  todayQualified: boolean;
  eligible: boolean;
  criteria: MonetizationCriterion[];
}

export interface ActivitySession {
  sessionId: string;
  status: ActivitySessionStatus;
  startedAt: string;
  lastHeartbeatAt: string;
  creditedSeconds: number;
}

export interface ActivityHeartbeatResult {
  sessionId: string;
  status: ActivitySessionStatus;
  /** Seconds credited by this heartbeat/end (server-measured, capped). */
  creditedSeconds: number;
  /** Seconds credited to this session across all its heartbeats. */
  sessionCreditedSeconds: number;
  todayActiveSeconds: number;
  todayQualified: boolean;
  activeDays: number;
  requiredActiveDays: number;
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
