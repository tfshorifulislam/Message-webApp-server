import type { PublicUser } from "../users/users.types";

export type FriendshipRequestStatus =
  | "pending"
  | "accepted"
  | "rejected"
  | "cancelled";

export type FriendshipRelationshipStatus =
  | "none"
  | "self"
  | "outgoing_pending"
  | "incoming_pending"
  | "mutual";

export interface FriendshipRequestRecord {
  id: string;
  senderId: string;
  recipientId: string;
  status: FriendshipRequestStatus;
  createdAt: string;
  updatedAt: string;
  respondedAt: string | null;
  /** When the recipient viewed this request; null while unread (migration 022). */
  recipientReadAt: string | null;
}

export interface FriendshipRequestWithUser extends FriendshipRequestRecord {
  /** The other party (sender for incoming lists, recipient for outgoing). */
  user: PublicUser;
  direction: "incoming" | "outgoing";
}

export interface MutualFriendRecord {
  id: string;
  user: PublicUser;
  createdAt: string;
}

export interface FriendshipRelationshipStatusResult {
  userId: string;
  targetUserId: string;
  status: FriendshipRelationshipStatus;
  isMutual: boolean;
  requestId: string | null;
  friendshipId: string | null;
  friendsSince: string | null;
}

export interface PaginatedFriendships<T> {
  items: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface ListFriendshipsParams {
  page: number;
  limit: number;
}
