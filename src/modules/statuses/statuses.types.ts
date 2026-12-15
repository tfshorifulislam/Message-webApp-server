import { MusicTrack } from "../music/music.types";

export type StatusType = "text" | "image" | "video";

export type StatusVisibility = "public";

export interface StatusAuthor {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
  /** Effective Verified Profile status (paid subscription active). */
  isVerified?: boolean;
  verifiedUntil?: string | null;
}

export interface StatusMusicSelection {
  trackId: string;
  startSeconds: number;
  endSeconds: number;
  track: MusicTrack;
}

export interface StatusItem {
  id: string;
  userId: string;
  type: StatusType;
  textContent: string | null;
  backgroundColor: string | null;
  imageUrl: string | null;
  imageMimeType: string | null;
  imageByteSize: number | null;
  videoUrl: string | null;
  videoMimeType: string | null;
  videoByteSize: number | null;
  videoDurationSeconds: number | null;
  videoWidth: number | null;
  videoHeight: number | null;
  visibility: StatusVisibility;
  expiresAt: string | null;
  createdAt: string;
  reactionCount: number;
  repostCount: number;
  commentCount: number;
  reactedByMe: boolean;
  repostedByMe: boolean;
  music: StatusMusicSelection | null;
  author: StatusAuthor;
}

export interface StatusRepostItem extends StatusItem {
  /** The user whose repost surfaced this item (the profile owner). */
  repostedBy: StatusAuthor;
  /** When the repost happened (ISO timestamp). */
  repostedAt: string;
}

export interface PaginatedStatusReposts {
  items: StatusRepostItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface PaginatedStatuses {
  items: StatusItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface StatusLiker {
  user: {
    id: string;
    name: string;
    username: string;
    avatarUrl: string | null;
    isVerified?: boolean;
    verifiedUntil?: string | null;
  };
  reaction: string;
  reactedAt: string;
}

export interface PaginatedStatusLikers {
  items: StatusLiker[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
