export interface PublicUser {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
  bio: string;
  online: boolean;
  lastSeen: string | null;
  isBlocked?: boolean;
  blockedByMe?: boolean;
}

export interface OwnUserProfile extends PublicUser {
  email: string;
  createdAt: string;
}

export interface UpdateProfileInput {
  name?: string;
  username?: string;
  bio?: string;
  avatarUrl?: string | null;
}
