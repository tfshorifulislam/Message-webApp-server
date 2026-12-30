import type { PublicUser } from "../users/users.types";

export type FollowButtonState = "self" | "follow" | "following" | "follow_back";

export interface FollowWeeklyQuota {
  limit: number;
  used: number;
  remaining: number;
  resetsAt: string;
}

export interface FollowRelationshipStatus {
  userId: string;
  targetUserId: string;
  isFollowing: boolean;
  followsMe: boolean;
  status: FollowButtonState;
  followersCount: number;
  followingCount: number;
  weeklyQuota: FollowWeeklyQuota;
}

export interface FollowUserItem {
  id: string;
  user: PublicUser;
  isFollowing: boolean;
  followsMe: boolean;
  followStatus: FollowButtonState;
  createdAt: string;
}

export interface PaginatedFollowUsers {
  items: FollowUserItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
