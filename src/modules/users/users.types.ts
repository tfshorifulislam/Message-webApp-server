import type { PostEditQuota } from "../statuses/statuses.types";

export interface UserPrivacySettings {
  showLastSeen: boolean;
  showOnlineStatus: boolean;
  showReadReceipts: boolean;
  soundsEnabled: boolean;
  desktopNotifications: boolean;
  previewText: boolean;
}

export interface PublicUser {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
  bio: string;
  online: boolean;
  lastSeen: string | null;
  /** Profile owner's accepted-Mutual total. Populated on profile
   * endpoints only (`GET /users/me`, `PATCH /users/me`,
   * `GET /users/:username`); absent on search/contacts/list payloads. */
  mutualCount?: number;
  /** Effective Verified Profile status: true only while the paid monthly
   * subscription is active (`users.verified_until` in the future,
   * backend time). Expired subscriptions always read false. */
  isVerified?: boolean;
  /** Subscription expiry timestamp, or null when never verified. */
  verifiedUntil?: string | null;
  isBlocked?: boolean;
  blockedByMe?: boolean;
}

export interface OwnUserProfile extends PublicUser {
  email: string;
  createdAt: string;
  settings?: UserPrivacySettings;
  postEditQuota?: PostEditQuota;
  nameUpdatedAt?: string | null;
  usernameUpdatedAt?: string | null;
  nextNameUpdateAt?: string | null;
  nextUsernameUpdateAt?: string | null;
}

export interface UpdateProfileInput {
  name?: string;
  username?: string;
  bio?: string;
  avatarUrl?: string | null;
}
