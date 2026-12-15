import { StatusItem } from "../statuses/statuses.types";

export type FeedSource = "mutual" | "public" | "recommended" | "sponsored";

export interface FeedReposter {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
}

export interface FeedItem extends StatusItem {
  feedSource: FeedSource;
  recommendationReason?: string;
  /** Set only for sponsored items: the delivering ad campaign. */
  sponsoredCampaignId?: string;
  /**
   * Present when this item surfaces because someone reposted the original
   * post. `author`/`userId` still identify the original author; the item
   * carries the original content and media (no duplicate post is created).
   */
  repostedBy?: FeedReposter;
  repostedAt?: string;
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
