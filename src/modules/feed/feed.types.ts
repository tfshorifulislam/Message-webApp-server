import { StatusItem } from "../statuses/statuses.types";

export type FeedSource = "mutual" | "public" | "recommended" | "sponsored";

export interface FeedItem extends StatusItem {
  feedSource: FeedSource;
  recommendationReason?: string;
  /** Set only for sponsored items: the delivering ad campaign. */
  sponsoredCampaignId?: string;
}

export interface FeedPage {
  items: FeedItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface FeedPreferences {
  interests: string[];
  excludedTopics: string[];
}

export interface UpdateFeedPreferencesInput {
  interests?: string[];
  excludedTopics?: string[];
}

export interface HidePostResult {
  postId: string;
  hidden: true;
}

export type FeedFeedbackType = "not_interested" | "show_more" | "show_less";

export interface FeedFeedbackResult {
  postId: string;
  feedbackType: FeedFeedbackType;
  hidden: boolean;
}
