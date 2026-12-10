import { StatusItem } from "../statuses/statuses.types";

export type FeedSource = "mutual" | "public" | "recommended";

export interface FeedItem extends StatusItem {
  feedSource: FeedSource;
  recommendationReason?: string;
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

export interface RecordImpressionsResult {
  recordedCount: number;
}

export interface HidePostResult {
  postId: string;
  hidden: true;
}
