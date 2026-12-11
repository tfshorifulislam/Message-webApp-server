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
  isBlocked?: boolean;
  blockedByMe?: boolean;
}

export interface OwnUserProfile extends PublicUser {
  email: string;
  createdAt: string;
  settings?: UserPrivacySettings;
}

export interface UpdateProfileInput {
  name?: string;
  username?: string;
  bio?: string;
  avatarUrl?: string | null;
}
