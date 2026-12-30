export type NotificationType =
  | "status_like"
  | "post_comment"
  | "comment_reply"
  | "comment_mention"
  | "post_mention"
  | "post_repost"
  | "post_quote_repost"
  | "follow"
  | "follow_back";

export interface NotificationActor {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
}

export interface NotificationStatusSummary {
  id: string;
  type: string;
  text: string | null;
  mediaUrl: string | null;
  thumbnailUrl: string | null;
}

export interface NotificationItem {
  id: string;
  type: NotificationType;
  readAt: string | null;
  createdAt: string;
  actor: NotificationActor | null;
  status: NotificationStatusSummary | null;
  /** Post (status) id for deep-linking; mirrors status.id when present. */
  postId: string | null;
  /** Comment id for comment notifications; null for status_like. */
  commentId: string | null;
  /** Whether the recipient currently follows the actor (populated for follow/follow_back). */
  isFollowingActor?: boolean;
}

export interface PaginatedNotifications {
  items: NotificationItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface ListNotificationsParams {
  page: number;
  limit: number;
}
