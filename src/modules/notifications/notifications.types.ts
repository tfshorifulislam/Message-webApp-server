export type NotificationType = "status_like";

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
