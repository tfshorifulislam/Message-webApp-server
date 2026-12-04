export interface GoogleUserProfile {
  googleId: string;
  email: string;
  name: string;
  avatarUrl: string | null;
}

export interface AuthUserResponse {
  id: string;
  name: string;
  email: string;
  username: string;
  avatarUrl: string | null;
  bio: string;
  lastSeen: string;
  createdAt: string;
}
