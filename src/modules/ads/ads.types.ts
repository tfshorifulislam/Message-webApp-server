import type { StatusRow } from "../statuses/statuses.service";
import type { StatusItem } from "../statuses/statuses.types";

export type AdCampaignStatus =
  | "pending"
  | "active"
  | "paused"
  | "completed"
  | "rejected"
  | "cancelled";

export interface AdCampaign {
  id: string;
  advertiserId: string;
  postId: string;
  /**
   * Budget in BDT units (minimum ৳100), charged to the advertiser's
   * wallet at creation. Also the maximum sponsored impressions this
   * campaign may be served (1 unit = ৳1 = 100 poisha).
   */
  budget: number;
  startAt: string;
  endAt: string;
  status: AdCampaignStatus;
  /** Stored status with schedule/budget exhaustion applied. */
  effectiveStatus: AdCampaignStatus;
  impressions: number;
  clicks: number;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAdCampaignInput {
  postId: string;
  budget: number;
  startAt: string;
  endAt: string;
}

export interface UpdateAdCampaignInput {
  status?: "active" | "paused" | "rejected";
  budget?: number;
  endAt?: string;
}

export interface AdPostImpressionInput {
  campaignId: string;
  postId: string;
}

export interface AdEventResult {
  recorded: boolean;
  counted: boolean;
}

/** A post offered on the Run Ad screen, flagged if already promoted. */
export interface EligibleAdPost extends StatusItem {
  hasLiveCampaign: boolean;
}

/** Internal candidate row returned to the feed ranking integration. */
export interface SponsoredCandidate {
  campaignId: string;
  advertiserId: string;
  row: StatusRow;
}
