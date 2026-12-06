export type ConversationRole = "admin" | "member";
export type MessageRequestStatus = "pending" | "accepted" | "rejected";
export type RelationshipStatus = "pending" | "accepted" | "blocked";

export interface ConversationParticipantInfo {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
  role: ConversationRole;
  online: boolean;
  lastSeen: string | null;
  joinedAt: string;
  lastReadAt: string | null;
}

export interface ConversationSummary {
  id: string;
  type: "private" | "group";
  name: string;
  username: string;
  avatar: string | null;
  description: string;
  createdBy: string | null;
  memberCount: number;
  currentUserRole: ConversationRole | null;
  relationshipStatus: RelationshipStatus;
  blockedBy: string | null;
  requestStatus: MessageRequestStatus;
  requestInitiatorId: string | null;
  requestMessageCount: number;
  requestCharCount: number;
  lastMessage: string;
  lastMessageAt: string | null;
  unreadCount: number;
  online: boolean;
  pinned: boolean;
  muted: boolean;
  archived: boolean;
  disappearingTtlSeconds: number | null;
  participant: {
    id: string;
    name: string;
    username: string;
    avatarUrl: string | null;
    online: boolean;
    lastSeen: string | null;
  } | null;
  createdAt: string;
  updatedAt: string;
}

export interface PaginatedConversations {
  items: ConversationSummary[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
