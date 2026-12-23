import { MusicTrack } from "../music/music.types";

export type StatusType = "text" | "image" | "video" | "audio";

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
  audioUrl: string | null;
  audioMimeType: string | null;
  audioByteSize: number | null;
  audioDurationSeconds: number | null;
  audioWaveform: number[] | null;
  visibility: StatusVisibility;
  expiresAt: string | null;
  createdAt: string;
  reactionCount: number;
  commentCount: number;
  viewCount: number;
  reactedByMe: boolean;
  music: StatusMusicSelection | null;
  author: StatusAuthor;
}

export const MAX_DAILY_POST_EDITS = 5;

export interface PostEditQuota {
  limit: number;
  used: number;
  remaining: number;
}

export function computePostEditQuota(
  postEditDate: string | null | undefined,
  postEditCount: number | null | undefined,
  todayDhaka: string
): PostEditQuota {
  const used =
    postEditDate === todayDhaka
      ? Math.max(0, Number(postEditCount ?? 0))
      : 0;
  return {
    limit: MAX_DAILY_POST_EDITS,
    used,
    remaining: Math.max(0, MAX_DAILY_POST_EDITS - used),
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

export interface B2StatusUploadAuth {
  uploadUrl: string;
  folder: string;
  publicId: string;
  uploadToken: string;
  publicUrl: string;
}

export type B2VideoStatusUploadAuth = B2StatusUploadAuth;
export type B2AudioStatusUploadAuth = B2StatusUploadAuth;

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
